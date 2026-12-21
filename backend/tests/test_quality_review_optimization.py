import unittest
from unittest.mock import patch

from app import quality_review as review
from app.triangulation import project_raw_point


def camera(index, tx):
    return {'index': index, 'projection': {
        'intrinsic': [1000., 1000., 320., 240., 0., 0., 0., 0., 0.],
        'extrinsic': [[1., 0., 0., tx], [0., 1., 0., 0.], [0., 0., 1., 0.]],
        'coordinateMode': 'raw', 'imageWidth': 640, 'imageHeight': 480,
    }}


class ReviewOptimizationTests(unittest.TestCase):
    def setUp(self):
        self.cameras = {i: camera(i, tx) for i, tx in enumerate((0., -1., 0.5, -0.6, 0.8, -0.4))}
        self.point = {'x': 0.1, 'y': 0.2, 'z': 5.}
        self.projected = {i: project_raw_point(self.point, cam) for i, cam in self.cameras.items()}

    def obs(self, idx, dx=0., dy=0., **extra):
        xy = self.projected[idx]
        return {'camera_index': idx, 'x': xy['x'] + dx, 'y': xy['y'] + dy, **extra}

    def evaluate(self, observations, frames=(100,), hits=()):
        grid = [{'frame': f, 'cameras': [{'camera_index': i} for i in self.cameras]} for f in frames]
        rows = review.attach_review_quality(grid, self.cameras, observations, {100: self.point}, hits)
        return next(c for r in rows if r['frame'] == 100 for c in r['cameras'] if c['camera_index'] == 2)

    def test_two_independent_supporters_still_allow_red(self):
        cell = self.evaluate({100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]})
        self.assertEqual(cell['review_status'], 'auto_fix')
        self.assertEqual(cell['review_temporal_evidence']['status'], 'insufficient')

    def test_majority_conflict_preserves_original(self):
        cell = self.evaluate({100: [self.obs(0), self.obs(1), self.obs(2, dy=80),
                                    self.obs(3, dy=80), self.obs(4, dy=80), self.obs(5, dy=80)]})
        self.assertEqual(cell['review_issue_kind'], 'independent_label_support')
        self.assertEqual(cell['review_other_conflict_count'], 3)
        self.assertFalse(cell['review_auto_allowed'])

    def test_smooth_wrong_track_cannot_override_verified_3d(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}
        for offset in (-2, -1, 1, 2):
            data[100 + offset] = [self.obs(2, dx=offset * 4, dy=80)]
        cell = self.evaluate(data, range(98, 103))
        self.assertEqual(cell['review_temporal_evidence']['status'], 'conflict')
        self.assertEqual(cell['review_cross_check']['status'], 'supports_projection')
        self.assertTrue(cell['review_auto_allowed'])
        self.assertEqual(cell['review_candidate_2d'], cell['review_projected_2d'])

    def test_temporal_support_allows_fix_of_isolated_jump(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}
        for offset in (-2, -1, 1, 2):
            data[100 + offset] = [self.obs(2, dx=offset * 4)]
        cell = self.evaluate(data, range(98, 103))
        self.assertEqual(cell['review_temporal_evidence']['status'], 'pass')
        self.assertTrue(cell['review_auto_allowed'])

    def test_no_temporal_guard_across_missing_frame(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}
        for offset in (-2, -1, 2):
            data[100 + offset] = [self.obs(2, dy=80)]
        cell = self.evaluate(data, range(98, 103))
        self.assertEqual(cell['review_temporal_evidence']['status'], 'insufficient')
        self.assertTrue(cell['review_auto_allowed'])

    def test_irregular_neighbor_motion_does_not_veto_candidate(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}
        for offset in (-2, -1, 1, 2):
            data[100 + offset] = [self.obs(2, dy=80 if abs(offset)==1 else 0)]
        cell = self.evaluate(data, range(98, 103))
        self.assertEqual(cell['review_temporal_evidence']['status'], 'insufficient')
        self.assertTrue(cell['review_auto_allowed'])

    def test_hit_protection_preserved(self):
        cell = self.evaluate({100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}, hits=(100,))
        self.assertFalse(cell['review_auto_allowed'])

    def test_geometry_cache_does_not_reuse_target_as_support(self):
        supporters = {i: self.obs(i) for i in range(6)}
        calls = []
        def stable(cameras, pair):
            ids = tuple(x['camera_index'] for x in pair)
            calls.append(ids)
            return ids == (0, 1)
        with patch.object(review, '_stable_support_geometry', side_effect=stable):
            result = review._independent_support(self.cameras, supporters, self.cameras)
        self.assertFalse(result[0])
        self.assertFalse(result[1])
        self.assertTrue(all(result[i] for i in (2, 3, 4, 5)))
        self.assertEqual(len(calls), len(set(calls)))

    def test_outside_pixels_not_counted_as_support(self):
        cameras = {0: camera(0, 0), 1: camera(1, -1.7), 2: camera(2, .5)}
        point = {'x': .1, 'y': .2, 'z': 5.}
        obs = []
        for i in cameras:
            xy = project_raw_point(point, cameras[i])
            obs.append({'camera_index': i, 'x': xy['x'] - (10 if i == 1 else 0),
                        'y': xy['y'] + (80 if i == 2 else 0)})
        grid = [{'frame': 100, 'cameras': [{'camera_index': i} for i in cameras]}]
        row = review.attach_review_quality(grid, cameras, {100: obs}, {100: point})[0]
        cell = row['cameras'][2]
        self.assertEqual(cell['review_other_support_count'], 1)
        self.assertFalse(cell['review_auto_allowed'])


    def test_corrected_points_cannot_certify_projection(self):
        data = {100: [self.obs(0, corrected=True), self.obs(1), self.obs(2, dy=80)]}
        cell = self.evaluate(data)
        self.assertFalse(cell['review_auto_allowed'])
        self.assertEqual(cell['review_other_support_count'], 1)

    def test_tied_views_hold_for_review(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80),
                      self.obs(3, dy=90), self.obs(4, dy=95)]}
        cell = self.evaluate(data)
        self.assertFalse(cell['review_auto_allowed'])
        self.assertEqual(cell['review_issue_kind'], 'multiview_conflict')

    def test_single_frame_and_full_range_agree(self):
        data = {100: [self.obs(0), self.obs(1), self.obs(2, dy=80)]}
        for offset in (-2, -1, 1, 2):
            data[100 + offset] = [self.obs(2, dx=offset * 4, dy=80)]
        grid = [{'frame': 100, 'cameras': [{'camera_index': 2}]}]
        membership = dict.fromkeys(data, 0)
        def run():
            return review.attach_review_quality(grid, self.cameras, {100: data[100]},
                {100: self.point}, context=(data, membership))[0]['cameras'][0]
        self.assertEqual(run()['review_temporal_evidence']['status'], 'conflict')
        self.assertEqual(run()['review_status'], self.evaluate(data, range(98,103))['review_status'])
        membership[102] = 1
        self.assertEqual(run()['review_temporal_evidence']['status'], 'insufficient')
        membership[102] = None
        self.assertEqual(run()['review_temporal_evidence']['status'], 'insufficient')

    def test_context_only_loads_halo(self):
        from unittest.mock import MagicMock
        import sys
        models = MagicMock()
        labels = MagicMock()
        db = MagicMock()
        db.query.return_value.filter.return_value.all.return_value = [(98,101),(101,104)]
        labels.load_ball_2d_rows.side_effect = [[dict(self.obs(2), frame=98)], [dict(self.obs(2), frame=102)]]
        source = {100:[self.obs(2)]}
        with patch.dict(sys.modules, {'app.models':models, 'app.ball2d_corrections':labels}):
            models.Rally.start_frame.__le__.return_value = True
            models.Rally.end_frame.__ge__.return_value = True
            data, membership = review.review_context(db, 9, 100, 100, source, 'corrected')
        self.assertEqual(set(source), {100})
        self.assertEqual(set(data), {98,100,102})
        self.assertIsNone(membership[101])
        self.assertEqual([call.args[2:] for call in labels.load_ball_2d_rows.call_args_list],
                         [(98,99), (101,102)])


    def test_depth_error_amplified_at_target(self):
        cams = {i: camera(i, tx) for i, tx in enumerate((0., .2, 1.))}
        point = {'x':0., 'y':0., 'z':5.}
        data = [dict(camera_index=i, x=x, y=240.) for i,x in enumerate((310.,370.,610.))]
        grid = [{'frame':1, 'cameras':[{'camera_index':2}]}]
        cell = review.attach_review_quality(grid, cams, {1:data}, {1:point})[0]['cameras'][0]
        self.assertEqual(cell['review_cross_check']['inlier_views'], [0,1])
        self.assertEqual(cell['review_cross_check']['projection_error_px'],90.)
        self.assertEqual(cell['review_issue_kind'],'independent_label_support')
        self.assertFalse(cell['review_auto_allowed'])
        self.assertIsNone(cell['review_candidate_2d'])
        self.assertEqual(point, {'x':0., 'y':0., 'z':5.})

    def test_reconstruction_never_replaces_original_projection(self):
        cell = self.evaluate({100:[self.obs(0,dy=5), self.obs(1,dy=5), self.obs(2,dy=90)]})
        self.assertEqual(cell['review_cross_check']['projection_error_px'],5.)
        self.assertEqual(cell['review_candidate_2d'],cell['review_projected_2d'])

    def test_reconstruction_failure_keeps_existing_3d_rule(self):
        with patch.object(review,'pairwise_consensus_point',return_value=None):
            cell = self.evaluate({100:[self.obs(0), self.obs(1), self.obs(2,dy=90)]})
        self.assertEqual(cell['review_cross_check']['status'],'insufficient')
        self.assertTrue(cell['review_auto_allowed'])

    def test_no_3d_never_creates_a_replacement(self):
        data = [self.obs(i) for i in range(6)]
        grid = [{'frame':1, 'cameras':[{'camera_index':2}]}]
        cell = review.attach_review_quality(grid,self.cameras,{1:data},{})[0]['cameras'][0]
        self.assertFalse(cell['review_auto_allowed'])
        self.assertIsNone(cell['review_candidate_2d'])

    def test_hidden_and_undo(self):
        for hidden, status in [(set(), 'manual_review'), ({(100,2)}, 'normal'), (set(), 'manual_review')]:
            grid = [{'frame':100,'cameras':[{'camera_index':2}]}]
            review.attach_review_quality(grid,self.cameras,{100:[self.obs(0),self.obs(1)]},
                                         {100:self.point},hidden=hidden)
            self.assertEqual(grid[0]['cameras'][0]['review_status'],status)
            self.assertEqual(grid[0]['review_counts']['manual_review'],int(not hidden))

    def test_original_does_not_read_hidden(self):
        self.assertEqual(review.hidden_corrections(None,1,1,3,'original'),set())

if __name__ == '__main__':
    unittest.main()

