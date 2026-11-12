import csv
import io
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path

import numpy as np
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app.annotated_export import AnnotatedExportPayload, export_annotated
from app.dataset_upload import trajectory_rows
from app.models import BallPosition2D, Base, Match, Rally, RallyReview


@compiles(BigInteger, "sqlite")
def compile_big_integer_for_sqlite(_type, _compiler, **_kwargs):
    return "INTEGER"


SETTINGS = {
    "trajectory_source": "ball_traj",
    "smoothing_level": 2,
    "extra_view_level": 1,
    "physics_model": True,
    "ball_2d_source": "corrected",
}


class AnnotatedExportTest(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite+pysqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()

        match = Match(title="export", fps=50.0, duration_frame=1000, cameras=[])
        other = Match(title="other", fps=50.0, duration_frame=1000, cameras=[])
        self.db.add_all([match, other])
        self.db.flush()
        self.match_id = match.id

        self.r1 = Rally(match_id=self.match_id, rally_index=1, start_frame=100, end_frame=104, score_label="1_01_00")
        self.r2 = Rally(match_id=self.match_id, rally_index=2, start_frame=200, end_frame=203, score_label="1_01_01")
        self.r3 = Rally(match_id=self.match_id, rally_index=3, start_frame=300, end_frame=302, score_label="")
        self.foreign = Rally(match_id=other.id, rally_index=1, start_frame=0, end_frame=5, score_label="9_09_09")
        self.db.add_all([self.r1, self.r2, self.r3, self.foreign])
        self.db.flush()

        self.db.add_all([
            BallPosition2D(match_id=self.match_id, camera_index=0, frame=frame, visibility=1, x=1.0 + frame, y=2.0)
            for frame in (100, 101, 200, 201, 300, 301)
        ])
        self.db.add(RallyReview(
            rally_id=self.r1.id,
            match_id=self.match_id,
            remaining_frames=3,
            threshold_px=12.0,
            completed_at=datetime(2026, 1, 2, 3, 4, 5),
        ))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def export(self, rallies=None, number=17):
        response = export_annotated(
            self.match_id,
            AnnotatedExportPayload(
                match_number=number,
                settings=SETTINGS,
                rallies=rallies or [],
            ),
            db=self.db,
        )
        return zipfile.ZipFile(io.BytesIO(response.body)), response

    def load(self, zipped, name):
        return np.load(io.BytesIO(zipped.read(name)), allow_pickle=False)

    def info_rows(self, zipped):
        text = zipped.read("export_info.csv").decode("utf-8")
        return {row["Rally"]: row for row in csv.DictReader(io.StringIO(text))}

    def test_zip_layout(self):
        zipped, response = self.export()
        names = zipped.namelist()

        self.assertEqual(response.media_type, "application/zip")
        self.assertIn("match17_annotated.zip", response.headers["content-disposition"])
        self.assertIn("ball-2d/rally1/view0/v3/match17_1_100_104_view0_ball.csv", names)
        self.assertIn("ball/1_01_00.npy", names)
        self.assertIn("ball-mask/1_01_00.npy", names)
        self.assertIn("export_info.csv", names)
        self.assertNotIn("ball/.npy", names)

    def test_npy_shape_dtype_and_frames(self):
        zipped, _ = self.export([
            {"rally_id": self.r1.id, "points": [[100, 1, 2, 3], [102, 4, 5, 6]]},
        ])
        ball = self.load(zipped, "ball/1_01_00.npy")
        mask = self.load(zipped, "ball-mask/1_01_00.npy")

        self.assertEqual(ball.shape, (5, 3))
        self.assertEqual(ball.dtype, np.float64)
        self.assertEqual(list(ball[2]), [4, 5, 6])
        self.assertEqual(list(mask), [1, 0, 1, 0, 0])
        self.assertEqual(mask.dtype, np.int64)

    def test_rally_without_points_has_empty_mask(self):
        zipped, _ = self.export([
            {"rally_id": self.r1.id, "points": [[100, 1, 2, 3]]},
        ])
        mask = self.load(zipped, "ball-mask/1_01_01.npy")
        ball = self.load(zipped, "ball/1_01_01.npy")

        self.assertEqual(list(mask), [0, 0, 0, 0])
        self.assertEqual(ball.shape, (4, 3))

    def test_rally_without_score_is_noted(self):
        zipped, _ = self.export()
        rows = self.info_rows(zipped)

        self.assertNotEqual(rows["3"]["Note"], "")
        self.assertEqual(rows["1"]["Note"], "")
        self.assertIn("ball-2d/rally3/view0/v3/match17_3_300_302_view0_ball.csv", zipped.namelist())

    def test_export_info_rows(self):
        zipped, _ = self.export([
            {"rally_id": self.r1.id, "points": [[100, 1, 2, 3], [102, 4, 5, 6]]},
        ])
        text = zipped.read("export_info.csv").decode("utf-8")
        header = text.splitlines()[0].split(",")
        self.assertEqual(header, [
            "Rally", "Score", "Start", "End", "Completed", "CompletedAt",
            "RemainingFrames", "ThresholdPx", "Points3D", "TrajectorySource",
            "SmoothingLevel", "ExtraViewLevel", "PhysicsModel", "Ball2DSource",
            "MatchNumber", "ExportedAt", "Note",
        ])

        rows = self.info_rows(zipped)
        first, second = rows["1"], rows["2"]

        self.assertEqual(first["Score"], "1_01_00")
        self.assertEqual(first["Start"], "100")
        self.assertEqual(first["End"], "104")
        self.assertEqual(first["Completed"], "1")
        self.assertEqual(first["RemainingFrames"], "3")
        self.assertEqual(float(first["ThresholdPx"]), 12.0)
        self.assertEqual(first["CompletedAt"], "2026-01-02T03:04:05")
        self.assertEqual(first["Points3D"], "2")
        self.assertEqual(second["Completed"], "0")
        self.assertEqual(second["RemainingFrames"], "")
        self.assertEqual(second["ThresholdPx"], "")
        self.assertEqual(second["Points3D"], "0")

        for row in (first, second):
            self.assertEqual(row["TrajectorySource"], "ball_traj")
            self.assertEqual(row["SmoothingLevel"], "2")
            self.assertEqual(row["ExtraViewLevel"], "1")
            self.assertEqual(row["PhysicsModel"], "1")
            self.assertEqual(row["Ball2DSource"], "corrected")
            self.assertEqual(row["MatchNumber"], "17")
            self.assertNotEqual(row["ExportedAt"], "")

    def test_rejects_invalid_payload(self):
        cases = {
            "frame out of range": [{"rally_id": self.r1.id, "points": [[99, 1, 2, 3]]}],
            "rally of another match": [{"rally_id": self.foreign.id, "points": []}],
            "duplicate rally": [
                {"rally_id": self.r1.id, "points": []},
                {"rally_id": self.r1.id, "points": []},
            ],
            "duplicate frame": [
                {"rally_id": self.r1.id, "points": [[100, 1, 2, 3], [100, 4, 5, 6]]},
            ],
        }
        for name, rallies in cases.items():
            with self.subTest(name):
                with self.assertRaises(HTTPException) as caught:
                    self.export(rallies)
                self.assertEqual(caught.exception.status_code, 422)

    def test_duplicate_score_writes_3d_once(self):
        self.db.add(Rally(
            match_id=self.match_id, rally_index=4, start_frame=400, end_frame=402,
            score_label="1_01_00".upper(),
        ))
        self.db.commit()

        zipped, _ = self.export()
        names = [name.lower() for name in zipped.namelist()]

        self.assertEqual(names.count("ball/1_01_00.npy"), 1)
        self.assertEqual(names.count("ball-mask/1_01_00.npy"), 1)
        rows = self.info_rows(zipped)
        self.assertEqual(rows["1"]["Note"], "")
        self.assertEqual(rows["4"]["Note"], "Score 重複，無法產生 3D 檔，只匯出 2D")

    def test_payload_rejects_nan_and_negative_match_number(self):
        with self.assertRaises(ValidationError):
            AnnotatedExportPayload(
                match_number=17,
                settings=SETTINGS,
                rallies=[{"rally_id": self.r1.id, "points": [[100, float("nan"), 2, 3]]}],
            )
        with self.assertRaises(ValidationError):
            AnnotatedExportPayload(match_number=-1, settings=SETTINGS, rallies=[])

    def test_round_trip_through_import(self):
        points = [[100, 1.5, 2.5, 3.5], [102, 4.0, 5.0, 6.0], [104, 7.0, 8.0, 9.0]]
        zipped, _ = self.export([{"rally_id": self.r1.id, "points": points}])

        with tempfile.TemporaryDirectory() as folder:
            ball_path = Path(folder) / "ball.npy"
            mask_path = Path(folder) / "mask.npy"
            ball_path.write_bytes(zipped.read("ball/1_01_00.npy"))
            mask_path.write_bytes(zipped.read("ball-mask/1_01_00.npy"))

            warnings = []
            rows = trajectory_rows(
                self.match_id,
                "1_01_00",
                100,
                50.0,
                {"1_01_00": {"path": ball_path}},
                {"1_01_00": {"path": mask_path}},
                warnings,
            )

        self.assertEqual(warnings, [])
        self.assertEqual(
            [[row["frame"], row["x"], row["y"], row["z"]] for row in rows],
            points,
        )


if __name__ == "__main__":
    unittest.main()
