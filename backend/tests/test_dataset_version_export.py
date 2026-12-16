"""匯出時 2D、3D 各自選「原始」或「標註後」。"""

import csv
import io
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path

import numpy as np
from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app import reconstruction_assets
from app.dataset_export import export_dataset_categories
from app.dataset_originals import MANIFEST, replace_saved_sources, rows_fingerprint, source_dir
from app.dataset_upload import trajectory_rows
from app.models import (
    Base, BallPosition2D, BallPosition2DCorrection, BallTraj, Match, Rally,
    TrajectoryRepairHistory,
)


@compiles(BigInteger, 'sqlite')
def sqlite_bigint(_type, _compiler, **kw):
    return 'INTEGER'


def npy(array):
    buf = io.BytesIO()
    np.save(buf, array)
    return buf.getvalue()


CSV_NAME = 'rally1/view3/v3/match11_1_100_105_view3_ball.csv'
CSV_2D = b'Frame,Visibility,X,Y\n0,1,10,20\n1,1,11,21\n2,0,0,0\n'
BALL = np.asarray([[1, 2, 3], [4, 5, 6], [0, 0, 0], [7, 8, 9]], dtype=np.float32)
MASK = np.asarray([1, 1, 0, 1], dtype=np.int64)


class VersionExportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original_root = reconstruction_assets.DATASET_ASSET_ROOT
        reconstruction_assets.DATASET_ASSET_ROOT = Path(self.temp.name) / 'assets'
        engine = create_engine('sqlite+pysqlite:///:memory:')
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        match = Match(title='test', fps=50, duration_frame=500, cameras=[])
        self.db.add(match)
        self.db.flush()
        self.mid = match.id
        self.add_rally(1, 100, 105, '1_01_00')
        for frame, vis, x, y in ((100, 1, 10, 20), (101, 1, 11, 21), (102, 0, 0, 0)):
            self.db.add(BallPosition2D(match_id=self.mid, camera_index=3, frame=frame,
                                       visibility=vis, x=x, y=y))
        for index in np.flatnonzero(MASK == 1):
            self.add_point(100 + int(index), *BALL[index])
        self.db.commit()
        replace_saved_sources(self.mid, [
            ('ball-2d', CSV_NAME, CSV_2D),
            ('ball', '1_01_00.npy', npy(BALL)),
            ('ball-mask', '1_01_00.npy', npy(MASK)),
            ('cameras', 'Cam_3_intrinsic.npy', npy(np.eye(3))),
        ])

    def tearDown(self):
        self.db.close()
        reconstruction_assets.DATASET_ASSET_ROOT = self.original_root
        self.temp.cleanup()

    def add_rally(self, index, start, end, score):
        self.db.add(Rally(match_id=self.mid, rally_index=index, start_frame=start,
                          end_frame=end, game_index=1, score_label=score))

    def add_point(self, frame, x, y, z):
        self.db.add(BallTraj(match_id=self.mid, frame=frame, t_sec=frame / 50,
                             x=float(x), y=float(y), z=float(z)))

    def move_point(self, frame, x, y, z):
        row = self.db.query(BallTraj).filter_by(match_id=self.mid, frame=frame).one()
        row.x, row.y, row.z = x, y, z
        self.db.commit()

    def correct_2d(self, frame, x, y, visibility=1, camera=3):
        self.db.add(BallPosition2DCorrection(match_id=self.mid, camera_index=camera, frame=frame,
                                             visibility=visibility, x=x, y=y))
        self.db.commit()

    def repair_2d(self, frame, x, y, camera=3, reverted=False):
        """模擬「2D 修復」：直接改 ball_positions_2d，舊值記在歷史紀錄。"""
        row = self.db.query(BallPosition2D).filter_by(
            match_id=self.mid, camera_index=camera, frame=frame).first()
        original = {'camera_index': camera, 'existed': row is not None,
                    'visibility': row.visibility if row else None,
                    'x': row.x if row else None, 'y': row.y if row else None}
        if not reverted:
            if row is None:
                row = BallPosition2D(match_id=self.mid, camera_index=camera, frame=frame)
                self.db.add(row)
            row.visibility, row.x, row.y = 1, x, y
        self.db.add(TrajectoryRepairHistory(
            match_id=self.mid, frame=frame, source='manual_2d', repaired_point={},
            original_2d=[original],
            repaired_2d=[{'camera_index': camera, 'frame': frame, 'visibility': 1, 'x': x, 'y': y}],
            reverted_at=datetime.utcnow() if reverted else None))
        self.db.commit()

    def export(self, categories):
        response = export_dataset_categories(self.mid, BackgroundTasks(),
                                             categories=categories, db=self.db)
        try:
            with zipfile.ZipFile(response.path) as archive:
                return {name: archive.read(name) for name in archive.namelist()}
        finally:
            Path(response.path).unlink(missing_ok=True)

    def changes(self, files):
        text = files['changed_frames.csv'].decode('utf-8-sig')
        return list(csv.DictReader(io.StringIO(text)))

    def array(self, files, name):
        return np.load(io.BytesIO(files[name]), allow_pickle=False)

    def assert_http_error(self, status, categories):
        with self.assertRaises(HTTPException) as context:
            self.export(categories)
        self.assertEqual(context.exception.status_code, status)
        return context.exception.detail

    # ---- 選擇版本 ----

    def test_original_2d_ignores_corrections(self):
        self.correct_2d(101, 555, 666)
        files = self.export('ball-2d:original')
        self.assertEqual(files, {f'original/ball-2d/{CSV_NAME}': CSV_2D})

    def test_annotated_2d_applies_corrections(self):
        self.correct_2d(101, 555, 666)
        files = self.export('ball-2d:annotated')
        self.assertEqual(set(files), {f'annotated/ball-2d/{CSV_NAME}', 'changed_frames.csv'})
        self.assertIn(b'\n1,1,555,666\n', files[f'annotated/ball-2d/{CSV_NAME}'])

    def test_original_3d_ignores_edits_and_includes_mask(self):
        self.move_point(101, 40, 50, 60)
        files = self.export('ball-3d:original')
        self.assertEqual(files, {'original/ball/1_01_00.npy': npy(BALL),
                                 'original/ball-mask/1_01_00.npy': npy(MASK)})

    def test_both_versions_of_2d_and_3d_in_one_zip(self):
        self.correct_2d(101, 555, 666)
        self.move_point(101, 40, 50, 60)
        files = self.export('ball-2d:original,ball-2d:annotated,ball-3d:original,ball-3d:annotated')
        for folder in ('original', 'annotated'):
            for name in (f'ball-2d/{CSV_NAME}', 'ball/1_01_00.npy', 'ball-mask/1_01_00.npy'):
                self.assertIn(f'{folder}/{name}', files)
        self.assertEqual({row['Type'] for row in self.changes(files)}, {'2D', '3D'})

    def test_other_files_go_into_each_chosen_version_folder(self):
        files = self.export('ball-2d:original,ball-3d:annotated,cameras')
        self.assertIn('original/cameras/Cam_3_intrinsic.npy', files)
        self.assertIn('annotated/cameras/Cam_3_intrinsic.npy', files)

    def test_only_other_files_go_into_original_folder(self):
        self.assertEqual(set(self.export('cameras')), {'original/cameras/Cam_3_intrinsic.npy'})

    def test_invalid_or_duplicate_choices_are_rejected(self):
        for value in ('ball-2d', 'ball', 'ball-2d:latest', 'cameras:original',
                      'cameras,cameras', 'cameras,'):
            with self.subTest(value):
                self.assert_http_error(400, value)

    # ---- 2D 修復 ----

    def test_annotated_2d_includes_2d_repair(self):
        self.repair_2d(101, 77, 88)
        files = self.export('ball-2d:annotated')
        self.assertIn(b'\n1,1,77,88\n', files[f'annotated/ball-2d/{CSV_NAME}'])

    def test_reverted_2d_repair_is_not_exported(self):
        self.repair_2d(101, 77, 88, reverted=True)
        files = self.export('ball-2d:annotated')
        self.assertEqual(files[f'annotated/ball-2d/{CSV_NAME}'], CSV_2D)
        self.assertEqual(self.changes(files), [])

    def test_correction_wins_over_2d_repair_and_old_value_is_the_upload(self):
        self.repair_2d(101, 77, 88)
        self.correct_2d(101, 555, 666)
        files = self.export('ball-2d:annotated')
        self.assertIn(b'\n1,1,555,666\n', files[f'annotated/ball-2d/{CSV_NAME}'])
        row, = self.changes(files)
        self.assertEqual((row['OldX'], row['OldY'], row['NewX'], row['NewY']), ('11', '21', '555', '666'))

    def test_2d_repair_on_camera_without_csv_creates_the_csv(self):
        self.repair_2d(103, 500, 400, camera=4)
        files = self.export('ball-2d:annotated')
        self.assertEqual(files['annotated/ball-2d/rally1/view4/v3/match11_1_100_105_view4_ball.csv'],
                         b'Frame,Visibility,X,Y\n3,1,500,400\n')

    def test_2d_repair_does_not_trip_the_reupload_version_check(self):
        # 重傳過的 CSV 會記錄資料庫指紋；2D 修復是使用者自己改的，不能被當成版本不一致。
        import json
        path = source_dir(self.mid) / MANIFEST
        manifest = json.loads(path.read_text(encoding='utf-8'))
        rows = self.db.query(BallPosition2D).filter_by(match_id=self.mid).all()
        for entry in manifest['files']:
            if entry['category'] == 'ball-2d':
                entry['db_rows_sha256'] = rows_fingerprint([
                    {'frame': r.frame, 'visibility': r.visibility, 'x': r.x, 'y': r.y} for r in rows])
        path.write_text(json.dumps(manifest), encoding='utf-8')
        self.repair_2d(101, 77, 88)
        files = self.export('ball-2d:annotated')
        self.assertIn(b'\n1,1,77,88\n', files[f'annotated/ball-2d/{CSV_NAME}'])

    # ---- 3D 標註後 ----

    def test_annotated_3d_without_edits_is_byte_identical(self):
        files = self.export('ball-3d:annotated')
        self.assertEqual(files['annotated/ball/1_01_00.npy'], npy(BALL))
        self.assertEqual(files['annotated/ball-mask/1_01_00.npy'], npy(MASK))
        self.assertEqual(self.changes(files), [])

    def test_annotated_3d_contains_moved_point_and_keeps_dtype(self):
        self.move_point(101, 40, 50, 60)
        files = self.export('ball-3d:annotated')
        ball = self.array(files, 'annotated/ball/1_01_00.npy')
        self.assertEqual(ball.dtype, np.float32)
        np.testing.assert_array_equal(ball[1], [40, 50, 60])
        np.testing.assert_array_equal(ball[[0, 2, 3]], BALL[[0, 2, 3]])
        np.testing.assert_array_equal(self.array(files, 'annotated/ball-mask/1_01_00.npy'), MASK)

    def test_filled_point_turns_mask_on(self):
        self.add_point(102, 70, 80, 90)
        self.db.commit()
        files = self.export('ball-3d:annotated')
        np.testing.assert_array_equal(self.array(files, 'annotated/ball/1_01_00.npy')[2], [70, 80, 90])
        mask = self.array(files, 'annotated/ball-mask/1_01_00.npy')
        self.assertEqual(mask.tolist(), [1, 1, 1, 1])
        self.assertEqual(mask.dtype, np.int64)

    def test_point_after_the_end_of_the_file_extends_both_files(self):
        self.add_point(105, 70, 80, 90)
        self.db.commit()
        files = self.export('ball-3d:annotated')
        ball = self.array(files, 'annotated/ball/1_01_00.npy')
        np.testing.assert_array_equal(ball[5], [70, 80, 90])
        self.assertEqual(self.array(files, 'annotated/ball-mask/1_01_00.npy').tolist(), [1, 1, 0, 1, 0, 1])

    def test_rally_without_3d_file_gets_new_files(self):
        self.add_rally(2, 200, 203, '1_02_00')
        self.add_point(201, 1.5, 2.5, 3.5)
        self.db.commit()
        files = self.export('ball-3d:annotated')
        ball = self.array(files, 'annotated/ball/1_02_00.npy')
        self.assertEqual(ball.shape, (4, 3))
        np.testing.assert_array_equal(ball[1], [1.5, 2.5, 3.5])
        self.assertEqual(self.array(files, 'annotated/ball-mask/1_02_00.npy').tolist(), [0, 1, 0, 0])

    def test_tail_of_one_file_is_not_mixed_with_the_next_rally(self):
        # 第一個檔案比 rally 長，尾端的 frame 已經屬於下一個 rally。
        long_ball = np.vstack([BALL, np.zeros((4, 3), dtype=np.float32)])
        long_mask = np.concatenate([MASK, np.zeros(4, dtype=np.int64)])
        replace_saved_sources(self.mid, [('ball', '1_01_00.npy', npy(long_ball)),
                                         ('ball-mask', '1_01_00.npy', npy(long_mask))])
        self.add_rally(2, 106, 110, '1_02_00')
        self.add_point(106, 1, 1, 1)
        self.db.commit()
        files = self.export('ball-3d:annotated')
        self.assertEqual(files['annotated/ball-mask/1_01_00.npy'], npy(long_mask))
        self.assertEqual(self.array(files, 'annotated/ball-mask/1_02_00.npy').tolist(), [1, 0, 0, 0, 0])

    def test_annotated_3d_round_trips_through_the_importer(self):
        self.move_point(101, 40.25, 50.5, 60.75)
        self.add_point(102, 70, 80, 90)
        self.db.commit()
        files = self.export('ball-3d:annotated')
        paths = {}
        for kind in ('ball', 'ball-mask'):
            paths[kind] = Path(self.temp.name) / f'{kind}.npy'
            paths[kind].write_bytes(files[f'annotated/{kind}/1_01_00.npy'])
        warnings = []
        rows = trajectory_rows(self.mid, '1_01_00', 100, 50.0, {'1_01_00': {'path': paths['ball']}},
                               {'1_01_00': {'path': paths['ball-mask']}}, warnings)
        expected = {(p.frame, p.x, p.y, p.z) for p in self.db.query(BallTraj).all()}
        self.assertEqual({(r['frame'], r['x'], r['y'], r['z']) for r in rows}, expected)
        self.assertEqual(warnings, [])

    def test_edited_rallies_sharing_a_score_are_rejected(self):
        self.add_rally(2, 200, 203, '1_01_00')
        self.db.commit()
        self.move_point(101, 40, 50, 60)
        self.assertIn('1_01_00', self.assert_http_error(409, 'ball-3d:annotated'))

    def test_annotated_3d_needs_some_3d_data(self):
        replace_saved_sources(self.mid, [])
        import json
        path = source_dir(self.mid) / MANIFEST
        manifest = json.loads(path.read_text(encoding='utf-8'))
        manifest['files'] = [e for e in manifest['files'] if e['category'] not in ('ball', 'ball-mask')]
        path.write_text(json.dumps(manifest), encoding='utf-8')
        self.db.query(BallTraj).delete()
        self.db.commit()
        self.assert_http_error(409, 'ball-3d:annotated')

    # ---- changed_frames.csv ----

    def test_changed_frames_lists_2d_and_3d_old_and_new_values(self):
        self.correct_2d(101, 555.5, 666)
        self.move_point(101, 40, 50, 60)
        self.add_point(102, 70, 80, 90)
        self.db.commit()
        rows = self.changes(self.export('ball-2d:annotated,ball-3d:annotated'))
        self.assertTrue(all(row['Modified'] == '1' for row in rows))
        self.assertEqual([(r['Type'], r['Rally'], r['Score'], r['Camera'], r['Frame'], r['Source']) for r in rows], [
            ('2D', '1', '1_01_00', '3', '101', '2D 修正'),
            ('3D', '1', '1_01_00', '', '101', '3D 修改'),
            ('3D', '1', '1_01_00', '', '102', '3D 補點'),
        ])
        self.assertEqual((rows[0]['OldVisible'], rows[0]['OldX'], rows[0]['NewVisible'], rows[0]['NewX']),
                         ('1', '11', '1', '555.5'))
        self.assertEqual((rows[1]['OldX'], rows[1]['OldZ'], rows[1]['NewX'], rows[1]['NewZ']),
                         ('4', '6', '40', '60'))
        self.assertEqual((rows[2]['OldVisible'], rows[2]['OldX'], rows[2]['NewVisible'], rows[2]['NewX']),
                         ('0', '', '1', '70'))

    def test_changed_frames_marks_2d_repair(self):
        self.repair_2d(101, 77, 88)
        row, = self.changes(self.export('ball-2d:annotated'))
        self.assertEqual((row['Source'], row['OldX'], row['NewX']), ('2D 修復', '11', '77'))

    def test_changed_frames_only_covers_the_chosen_data(self):
        self.correct_2d(101, 555, 666)
        self.move_point(101, 40, 50, 60)
        rows = self.changes(self.export('ball-3d:annotated,ball-2d:original'))
        self.assertEqual({row['Type'] for row in rows}, {'3D'})

    def test_correction_equal_to_the_original_is_not_a_change(self):
        self.correct_2d(101, 11, 21)
        files = self.export('ball-2d:annotated')
        self.assertEqual(files[f'annotated/ball-2d/{CSV_NAME}'], CSV_2D)
        self.assertEqual(self.changes(files), [])

    def test_3d_point_outside_every_rally_is_reported_instead_of_lost(self):
        self.add_point(400, 1, 2, 3)
        self.db.commit()
        row, = self.changes(self.export('ball-3d:annotated'))
        self.assertEqual((row['Frame'], row['Rally']), ('400', ''))
        self.assertIn('未寫入', row['Note'])


if __name__ == '__main__':
    unittest.main()
