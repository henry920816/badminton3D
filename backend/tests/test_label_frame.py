"""2D 標註座標 ↔ 系統畫面座標：匯入換過去、匯出換回來，原始檔不動。"""

import asyncio
import csv
import io
import tempfile
import unittest
import zipfile
from pathlib import Path

import numpy as np
from fastapi import BackgroundTasks, UploadFile
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app import reconstruction_assets
from app.dataset_2d_files import replace_dataset_2d_files
from app.dataset_cameras import load_cameras
from app.dataset_export import export_dataset_categories
from app.dataset_originals import replace_saved_sources
from app.dataset_upload import default_manifest
from app.apply_label_frame import apply, pending_cameras, default_label_cameras
from app.label_frame import LabelFrameError, convert_rows, to_display, to_label
from app.models import Base, BallPosition2D, BallPosition2DCorrection, Match, Rally


@compiles(BigInteger, 'sqlite')
def sqlite_bigint(_type, _compiler, **kw):
    return 'INTEGER'


def default_camera(index):
    base = Path(tempfile.mkdtemp(prefix='label-frame-'))
    return next(camera for camera in load_cameras(base, default_manifest('0' * 32), {}, 50.0)
                if camera['index'] == index)


class LabelFrameMathTest(unittest.TestCase):
    def test_round_trip_is_exact_inside_the_labelled_area(self):
        grid = np.stack(np.meshgrid(np.arange(300, 1700, 50.), np.arange(100, 1150, 50.)), -1).reshape(-1, 2)
        for index in (3, 4):
            camera = default_camera(index)
            display = to_display(camera, grid)
            self.assertTrue(np.isfinite(display).all(), index)
            # 兩種畫面確實不同，不是原封不動
            self.assertGreater(np.abs(display - grid).max(), 20, index)
            self.assertLess(np.abs(to_label(camera, display) - grid).max(), 1e-6, index)

    def test_cameras_without_label_frame_are_unchanged(self):
        camera = default_camera(0)
        rows = [{'frame': 1, 'visibility': 1, 'x': 12.5, 'y': 34.25}]
        self.assertEqual(convert_rows(camera, rows, to='display'), rows)
        self.assertEqual(convert_rows(None, rows, to='label'), rows)

    def test_invisible_points_keep_their_values(self):
        rows = [{'frame': 1, 'visibility': 0, 'x': 0.0, 'y': 0.0},
                {'frame': 2, 'visibility': 1, 'x': 900.0, 'y': 500.0}]
        converted = convert_rows(default_camera(3), rows, to='display')
        self.assertEqual(converted[0], rows[0])
        self.assertNotEqual(converted[1]['x'], 900.0)
        self.assertEqual(rows[1]['x'], 900.0)  # 不改動輸入

    def test_point_outside_the_labelled_image_is_reported(self):
        # 4 號拉直畫面的角落在標註畫面裡沒有對應的位置
        with self.assertRaises(LabelFrameError):
            convert_rows(default_camera(4), [{'frame': 7, 'visibility': 1, 'x': 80.0, 'y': 0.0}], to='label')


class LabelFrameImportExportTest(unittest.TestCase):
    NAME = 'match11_1_100_105_view3_calib_ball.csv'
    SOURCE = b'Frame,Visibility,X,Y,Color\r\n1,1,900.5,400.25,white\r\n2,1,1000,450,white\r\n3,0,0,0,white\r\n'

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original_root = reconstruction_assets.DATASET_ASSET_ROOT
        reconstruction_assets.DATASET_ASSET_ROOT = Path(self.temp.name) / 'assets'
        engine = create_engine('sqlite+pysqlite:///:memory:')
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.camera = default_camera(3)
        match = Match(title='label-frame', fps=50, duration_frame=200, cameras=[self.camera])
        self.db.add(match)
        self.db.flush()
        self.mid = match.id
        self.db.add(Rally(match_id=self.mid, rally_index=1, start_frame=100, end_frame=105,
                          game_index=1, score_label='1_01_00'))
        self.db.commit()
        # 透過「更新 2D」匯入，跟使用者操作相同
        result = asyncio.run(replace_dataset_2d_files(
            self.mid, [UploadFile(filename=self.NAME, file=io.BytesIO(self.SOURCE))], self.db,
            relative_paths=[f'rally1/view3/v3/{self.NAME}']))
        self.assertEqual(result['imported_rows'], 3)

    def tearDown(self):
        self.db.close()
        reconstruction_assets.DATASET_ASSET_ROOT = self.original_root
        self.temp.cleanup()

    def stored(self, frame):
        return self.db.query(BallPosition2D).filter_by(match_id=self.mid, frame=frame).one()

    def test_import_stores_display_coordinates(self):
        expected = to_display(self.camera, [[900.5, 400.25]])[0]
        row = self.stored(101)
        self.assertAlmostEqual(row.x, expected[0], places=9)
        self.assertAlmostEqual(row.y, expected[1], places=9)
        self.assertEqual((self.stored(103).x, self.stored(103).y), (0.0, 0.0))

    def export(self):
        response = export_dataset_categories(self.mid, BackgroundTasks(),
                                             categories='ball-2d:original,ball-2d:annotated', db=self.db)
        try:
            with zipfile.ZipFile(response.path) as archive:
                return {name: archive.read(name) for name in archive.namelist()}
        finally:
            Path(response.path).unlink(missing_ok=True)

    def test_export_converts_back_to_label_coordinates(self):
        # 在系統畫面上把 Frame 102 的球拖到新位置
        moved = to_display(self.camera, [[1010.0, 470.0]])[0]
        self.db.add(BallPosition2DCorrection(match_id=self.mid, camera_index=3, frame=102,
                                             visibility=1, x=float(moved[0]), y=float(moved[1])))
        self.db.commit()
        files = self.export()
        self.assertEqual(files[f'original/ball-2d/rally1/view3/v3/{self.NAME}'], self.SOURCE)
        rows = list(csv.DictReader(io.StringIO(
            files[f'annotated/ball-2d/rally1/view3/v3/{self.NAME}'].decode())))
        # 沒改過的列一字不差，改過的列換回標註座標
        self.assertEqual((rows[0]['X'], rows[0]['Y'], rows[0]['Color']), ('900.5', '400.25', 'white'))
        self.assertAlmostEqual(float(rows[1]['X']), 1010.0, places=6)
        self.assertAlmostEqual(float(rows[1]['Y']), 470.0, places=6)
        changed = list(csv.DictReader(io.StringIO(files['changed_frames.csv'].decode('utf-8-sig'))))
        self.assertEqual(len(changed), 1)
        self.assertAlmostEqual(float(changed[0]['OldX']), 1000.0, places=6)
        self.assertAlmostEqual(float(changed[0]['NewY']), 470.0, places=6)

    def test_unedited_export_matches_the_source(self):
        files = self.export()
        self.assertEqual(files[f'annotated/ball-2d/rally1/view3/v3/{self.NAME}'], self.SOURCE)
        self.assertNotIn('changed_frames', ''.join(
            row for row in files['changed_frames.csv'].decode('utf-8-sig').splitlines()[1:]))


class ApplyLabelFrameTest(unittest.TestCase):
    """舊資料集：3 號沒有 labelFrame、2D 是原始座標。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original_root = reconstruction_assets.DATASET_ASSET_ROOT
        reconstruction_assets.DATASET_ASSET_ROOT = Path(self.temp.name) / 'assets'
        engine = create_engine('sqlite+pysqlite:///:memory:')
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        old = default_camera(3)
        old['projection'].pop('labelFrame')
        old['projection']['intrinsic'] = [942.9, 977.6, 960.0, 600.0, -0.24, 0.08, 0.0, -0.04, 0.005]
        self.match = Match(title='old', fps=50, duration_frame=200, cameras=[default_camera(0), old])
        self.db.add(self.match)
        self.db.flush()
        for camera, frame, x in ((0, 101, 500.0), (3, 101, 900.0), (3, 102, 0.0)):
            self.db.add(BallPosition2D(match_id=self.match.id, camera_index=camera, frame=frame,
                                       visibility=int(x > 0), x=x, y=x / 2))
        self.db.add(BallPosition2DCorrection(match_id=self.match.id, camera_index=3, frame=101,
                                             visibility=1, x=910.0, y=455.0))
        self.db.commit()

    def tearDown(self):
        self.db.close()
        reconstruction_assets.DATASET_ASSET_ROOT = self.original_root
        self.temp.cleanup()

    def point(self, model, camera, frame):
        return self.db.query(model).filter_by(match_id=self.match.id, camera_index=camera, frame=frame).one()

    def test_converts_once_and_only_fisheye_cameras(self):
        self.assertEqual(pending_cameras(self.match, default_label_cameras(50)), [3])
        apply(self.db, self.match)
        camera = next(c for c in self.match.cameras if c['index'] == 3)
        self.assertEqual(camera['projection'], {**camera['projection'], **default_camera(3)['projection'],
                                                'useLensDistortion': True})
        expected = to_display(camera, [[900.0, 450.0], [910.0, 455.0]])
        self.assertAlmostEqual(self.point(BallPosition2D, 3, 101).x, expected[0][0], places=9)
        self.assertAlmostEqual(self.point(BallPosition2DCorrection, 3, 101).y, expected[1][1], places=9)
        self.assertEqual(self.point(BallPosition2D, 3, 102).x, 0.0)    # 看不見的點不動
        self.assertEqual(self.point(BallPosition2D, 0, 101).x, 500.0)  # 沒有 labelFrame 的鏡頭不動
        # 第二次不會重複換算
        self.assertIn('跳過', apply(self.db, self.match))
        self.assertAlmostEqual(self.point(BallPosition2D, 3, 101).x, expected[0][0], places=9)


if __name__ == '__main__':
    unittest.main()
