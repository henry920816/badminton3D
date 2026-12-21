import unittest
from test_quality_review_optimization import camera
from app.quality_review import attach_review_quality
from app.triangulation import project_raw_point

class DistractorTest(unittest.TestCase):
    def run_case(self, offsets, peers=2, hit=False, corrected=False, split=False, gap=False, spike=False):
        cams = {i:camera(i,tx) for i,tx in enumerate((0.,-1.,.5))}
        points, obs, rid = {}, {}, {}
        for i in range(5):
            f=100+i
            point={'x': 0.1+.05*(i-2), 'y': .2, 'z': 5.}
            if spike and i==2: point['y']+=.2
            points[f]=point
            rid[f]=int(split and i==4)
            obs[f]=[dict(camera_index=k,**project_raw_point(point,cams[k])) for k in range(peers)]
            x=project_raw_point(point,cams[2])['x']
            obs[f].append(dict(camera_index=2,x=x+offsets[i],y=280.,corrected=corrected and i==2))
        if gap: del points[101]
        grid=[dict(frame=102,cameras=[dict(camera_index=2)])]
        return attach_review_quality(grid,cams,obs,points,[102] if hit else [],context=(obs,rid))[0]['cameras'][0]

    def test_static(self):
        c=self.run_case([55,45,35,25,15])
        self.assertEqual(c['review_distractor']['kind'],'stationary')
        self.assertEqual(c['review_status'],'manual_review')
        self.assertFalse(c['review_auto_allowed'])

    def test_isolated(self):
        self.assertEqual(self.run_case([0,1,30,0,1])['review_distractor']['kind'],'isolated_jump')

    def test_drift(self):
        self.assertEqual(self.run_case([22,30,38,46,54])['review_distractor']['kind'],'drifting')

    def test_constant_bias(self):
        c=self.run_case([35]*5)
        self.assertIsNone(c['review_distractor'])
        self.assertEqual(c['review_status'],'minor')

    def test_no_support(self):
        self.assertEqual(self.run_case([95,85,75,65,55],peers=0)['review_status'],'manual_review')

    def test_strong_support(self):
        c=self.run_case([95,85,75,65,55])
        self.assertEqual(c['review_status'],'auto_fix')
        self.assertEqual(c['review_candidate_2d'],c['review_projected_2d'])

    def test_guards(self):
        for k in ['hit','corrected','split','gap']:
            with self.subTest(k=k):
                self.assertIsNone(self.run_case([55,45,35,25,15],**{k:True})['review_distractor'])

    def test_3d_spike(self):
        self.assertIsNone(self.run_case([0]*5,spike=True)['review_distractor'])

    def test_small_error(self):
        self.assertEqual(self.run_case([0,0,20,0,0])['review_status'],'normal')
