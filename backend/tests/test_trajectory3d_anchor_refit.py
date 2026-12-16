import math
import unittest
from unittest import mock

import numpy as np
from fastapi import HTTPException
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from app import trajectory3d_refit as refit
from app.main import app
from app.models import BallTraj, Base, Match, Rally
from app.trajectory3d_refit import (
    AnchorRefitPayload,
    anchor_refit_traj3d,
    redo_anchor_refit,
    simulate_flight,
    solve_flight,
    undo_anchor_refit,
)

FPS = 50.0


@compiles(BigInteger, "sqlite")
def _bigint_sqlite(type_, compiler, **kw):
    return "INTEGER"


def _memory_db():
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine)()


def _obs(frame, xyz, pair_count=4):
    return {"frame": frame, "x": float(xyz[0]), "y": float(xyz[1]), "z": float(xyz[2]), "pair_count": pair_count}


def _flight(start=100, end=150):
    """A clear: fast off the racket, slowing down under drag."""
    positions, _ = simulate_flight(np.array([-1.0, -1.2, -5.0]), np.array([0.8, -9.0, 18.0]), start, end, FPS, 0.25)
    return positions


def _dist(point, xyz):
    return math.dist((point["x"], point["y"], point["z"]), tuple(xyz))


class TestSolveFlight(unittest.TestCase):
    def test_routes_are_registered(self):
        registered = {
            (method, route.path)
            for route in app.routes
            for method in (getattr(route, "methods", None) or set())
        }
        self.assertIn(("POST", "/matches/{match_id}/traj3d/anchor-refit"), registered)
        self.assertIn(("POST", "/matches/{match_id}/traj3d/anchor-refit/{version_id}/undo"), registered)
        self.assertIn(("POST", "/matches/{match_id}/traj3d/anchor-refit/{version_id}/redo"), registered)

    def test_noisy_flight_with_a_bad_point(self):
        positions = _flight()
        rng = np.random.default_rng(1)
        obs = [_obs(f, positions[f - 100] + rng.normal(0, 0.02, 3)) for f in range(100, 151, 2)]
        obs[8] = _obs(obs[8]["frame"], positions[obs[8]["frame"] - 100] + np.array([0.0, 0.8, 0.0]))

        result = solve_flight(obs, 100, 150, FPS)

        self.assertEqual([p["frame"] for p in result["points"]], list(range(100, 151)))
        self.assertEqual(result["metrics"]["method"], "physics")
        self.assertEqual(result["metrics"]["outlier_count"], 1)
        bad = next(o for o in result["observations"] if o["frame"] == obs[8]["frame"])
        self.assertEqual(bad["status"], "outlier")
        for p in result["points"]:
            self.assertLess(_dist(p, positions[p["frame"] - 100]), 0.04, p["frame"])
        self.assertEqual(result["warnings"], [])

    def test_hit_frames_at_both_ends_belong_to_the_neighbouring_flights(self):
        positions = _flight()
        obs = [_obs(f, positions[f - 100]) for f in range(101, 150)]
        # The samples on the hit frames are still on the previous / next flight.
        obs.insert(0, _obs(100, positions[0] + np.array([0.0, 0.1, -0.5])))
        obs.append(_obs(150, positions[50] + np.array([0.0, -0.4, 0.4])))

        result = solve_flight(obs, 100, 150, FPS)

        statuses = {o["frame"]: o["status"] for o in result["observations"]}
        self.assertEqual(statuses[100], "outlier")
        self.assertEqual(statuses[150], "outlier")
        mid = result["points"][25]
        self.assertLess(_dist(mid, positions[25]), 0.01)

    def test_gap_and_range_ends_are_filled_by_physics(self):
        positions = _flight()
        frames = list(range(106, 116)) + list(range(140, 146))
        obs = [_obs(f, positions[f - 100]) for f in frames]

        result = solve_flight(obs, 100, 150, FPS)

        self.assertEqual(len(result["points"]), 51)
        self.assertEqual(result["metrics"]["filled_frames"], 51 - len(frames))
        for frame in (100, 125, 150):  # extrapolated, interpolated, extrapolated
            self.assertLess(_dist(result["points"][frame - 100], positions[frame - 100]), 0.03, frame)
        # Filling frames without 2D points is the normal case, not a warning.
        self.assertEqual(result["warnings"], [])

    def test_two_2d_points_are_enough(self):
        positions = _flight()
        obs = [_obs(110, positions[10]), _obs(140, positions[40])]
        result = solve_flight(obs, 100, 150, FPS)
        self.assertEqual(result["metrics"]["method"], "physics")
        self.assertLess(_dist(result["points"][25], positions[25]), 0.05)

    def test_existing_3d_fills_in_when_2d_points_are_too_few(self):
        positions = _flight()
        traj = [_obs(f, positions[f - 100]) for f in range(100, 151)]

        result = solve_flight([_obs(120, positions[20])], 100, 150, FPS, fallback_points=traj)

        self.assertEqual(result["metrics"]["method"], "physics_with_traj")
        self.assertIn("原本的 3D 軌跡", result["warnings"][0])
        self.assertLess(_dist(result["points"][40], positions[40]), 0.02)

    def test_interpolation_when_physics_fails(self):
        positions = _flight()
        obs = [_obs(f, positions[f - 100]) for f in range(100, 151, 5)]
        with mock.patch.object(refit, "_fit_flight", side_effect=ValueError("boom")):
            result = solve_flight(obs, 100, 150, FPS)
        self.assertEqual(result["metrics"]["method"], "interpolation")
        self.assertTrue(any("內插" in w for w in result["warnings"]))
        self.assertLess(_dist(result["points"][25], positions[25]), 0.15)

    def test_a_range_across_a_hit_is_reported(self):
        incoming = _flight(100, 130)
        outgoing, _ = simulate_flight(incoming[-1], np.array([0.0, 4.0, -25.0]), 130, 160, FPS, 0.25)
        obs = [_obs(f, incoming[f - 100]) for f in range(100, 131)] + [_obs(f, outgoing[f - 130]) for f in range(131, 161)]

        result = solve_flight(obs, 100, 160, FPS)

        self.assertTrue(any("跨過了擊球" in w for w in result["warnings"]), result["warnings"])

    def test_pinned_ends_are_passed_through_exactly(self):
        positions = _flight()
        obs = [_obs(f, positions[f - 100]) for f in range(102, 149, 2)]
        pins = {
            "start": {"x": positions[0][0], "y": positions[0][1], "z": positions[0][2], "source": "pairwise"},
            "end": {"x": positions[50][0], "y": positions[50][1], "z": positions[50][2], "source": "traj"},
        }

        result = solve_flight(obs, 100, 150, FPS, pins=pins)

        self.assertLess(_dist(result["points"][0], positions[0]), 1e-9)
        self.assertLess(_dist(result["points"][-1], positions[50]), 1e-9)
        self.assertEqual(result["metrics"]["pinned"], ["end", "start"])
        self.assertEqual(result["warnings"], [])

    def test_multiple_interior_pins_are_exact_and_replace_observations(self):
        positions = _flight()
        obs = [_obs(frame, positions[frame - 100]) for frame in range(100, 151, 2)]
        pins = {
            str(frame): {**_obs(frame, positions[frame - 100] + [0, offset, 0]), "source": "traj"}
            for frame, offset in [(114, -0.08), (132, 0.06)]
        }
        result = solve_flight(obs, 100, 150, FPS, pins=pins)
        for frame, pin in ((int(frame), pin) for frame, pin in pins.items()):
            self.assertLess(_dist(result["points"][frame - 100], [pin[axis] for axis in "xyz"]), 1e-9)
            self.assertEqual([row["status"] for row in result["observations"] if row["frame"] == frame], ["pinned"])

    def test_pin_off_the_arc_is_still_passed_through_and_reported(self):
        positions = _flight()
        obs = [_obs(f, positions[f - 100]) for f in range(100, 151, 2)]
        pinned = positions[0] + np.array([0.0, -0.4, 0.0])
        pins = {"start": {"x": pinned[0], "y": pinned[1], "z": pinned[2], "source": "traj"}}

        result = solve_flight(obs, 100, 150, FPS, pins=pins)

        self.assertLess(_dist(result["points"][0], pinned), 1e-9)
        self.assertEqual(next(o for o in result["observations"] if o["frame"] == 100)["status"], "pinned")
        self.assertTrue(any("固定的起點" in w and "40 cm" in w for w in result["warnings"]), result["warnings"])

    def test_a_pin_rejects_the_neighbour_that_contradicts_it(self):
        # Two samples next to each other disagree; pinning one makes the other an outlier.
        positions = _flight()
        obs = [_obs(f, positions[f - 100]) for f in range(100, 151)]
        obs[1] = _obs(101, positions[1] + np.array([0.0, 0.0, 0.9]))

        result = solve_flight(obs, 100, 150, FPS, pins={"start": {**obs[0], "source": "pairwise"}})

        status = {o["frame"]: o["status"] for o in result["observations"]}
        self.assertEqual(status[100], "pinned")
        self.assertEqual(status[101], "outlier")
        self.assertLess(_dist(result["points"][1], positions[1]), 0.02)

    def test_errors(self):
        with self.assertRaisesRegex(ValueError, "至少要"):
            solve_flight([], 100, 102, FPS)
        with self.assertRaisesRegex(ValueError, "不到 2 點"):
            solve_flight([_obs(110, (0, -1, 0))], 100, 150, FPS, fallback_points=[])


class TestRoutes(unittest.TestCase):
    def setUp(self):
        self.db = _memory_db()
        self.match = Match(title="refit", fps=FPS, duration_frame=300, cameras=[])
        self.db.add(self.match)
        self.db.flush()
        self.db.add(Rally(match_id=self.match.id, rally_index=1, start_frame=0, end_frame=200))
        self.positions = _flight()
        # Existing (wrong) ball_traj inside the range and next to it.
        for frame in range(110, 141):
            self.db.add(BallTraj(match_id=self.match.id, frame=frame, t_sec=frame / FPS, x=9.9, y=9.9, z=9.9, confidence=1.0))
        self.db.add(BallTraj(match_id=self.match.id, frame=99, t_sec=99 / FPS, x=7.7, y=7.7, z=7.7, confidence=1.0))
        self.db.commit()
        observations = [_obs(f, self.positions[f - 100]) for f in range(100, 151, 2)]
        patcher = mock.patch.object(refit, "load_pairwise_observations", return_value=observations)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.db.close)

    def _payload(self, **kw):
        base = dict(start_frame=100, end_frame=150, excluded_frames=[], mode="preview")
        base.update(kw)
        return AnchorRefitPayload(**base)

    def _count(self, **filters):
        return self.db.query(BallTraj).filter_by(match_id=self.match.id, **filters).count()

    def test_preview_does_not_write(self):
        preview = anchor_refit_traj3d(self.match.id, self._payload(), self.db)
        self.assertFalse(preview["confirmed"])
        self.assertEqual(preview["metrics"]["updated_frames"], 31)
        self.assertEqual(preview["metrics"]["created_frames"], 20)
        self.assertEqual(self._count(), 32)

    def test_excluded_frames_are_not_used(self):
        preview = anchor_refit_traj3d(self.match.id, self._payload(excluded_frames=[120, 122]), self.db)
        frames = {o["frame"] for o in preview["observations"]}
        self.assertNotIn(120, frames)
        self.assertNotIn(122, frames)

    def test_apply_only_touches_range_then_undo_and_redo(self):
        applied = anchor_refit_traj3d(self.match.id, self._payload(mode="apply"), self.db)
        self.assertTrue(applied["confirmed"])
        self.assertEqual(self._count(), 52)
        self.assertAlmostEqual(self.db.query(BallTraj).filter_by(match_id=self.match.id, frame=99).one().x, 7.7)
        self.assertEqual(self._count(frame=151), 0)
        row = self.db.query(BallTraj).filter_by(match_id=self.match.id, frame=125).one()
        self.assertLess(math.dist((row.x, row.y, row.z), tuple(self.positions[25])), 0.02)

        undone = undo_anchor_refit(self.match.id, applied["version_id"], self.db)
        self.assertEqual(len(undone["deleted_frames"]), 20)
        self.assertEqual(self._count(), 32)
        self.assertAlmostEqual(self.db.query(BallTraj).filter_by(match_id=self.match.id, frame=125).one().x, 9.9)

        with self.assertRaises(HTTPException) as ctx:
            undo_anchor_refit(self.match.id, applied["version_id"], self.db)
        self.assertEqual(ctx.exception.status_code, 409)

        redo_anchor_refit(self.match.id, applied["version_id"], self.db)
        self.assertEqual(self._count(), 52)

    def test_pins_are_looked_up_from_2d_and_existing_3d(self):
        # 2D points exist on even frames; frame 110 also has an existing 3D row (9.9, 9.9, 9.9).
        preview = anchor_refit_traj3d(
            self.match.id,
            self._payload(start_frame=100, end_frame=110, pin_start="pairwise", pin_end="traj", excluded_frames=[100]),
            self.db,
        )
        first, last = preview["points"][0], preview["points"][-1]
        self.assertLess(_dist(first, self.positions[0]), 1e-9)  # excluded, but pinned wins
        self.assertAlmostEqual(last["x"], 9.9)

        with self.assertRaises(HTTPException) as ctx:
            anchor_refit_traj3d(self.match.id, self._payload(start_frame=101, pin_start="pairwise"), self.db)
        self.assertEqual(ctx.exception.status_code, 422)
        with self.assertRaises(HTTPException) as ctx:
            anchor_refit_traj3d(self.match.id, self._payload(pin_end="traj"), self.db)
        self.assertEqual(ctx.exception.status_code, 422)

    def test_no_2d_points_falls_back_to_existing_3d(self):
        with mock.patch.object(refit, "load_pairwise_observations", return_value=[]):
            preview = anchor_refit_traj3d(self.match.id, self._payload(start_frame=110, end_frame=140), self.db)
        self.assertEqual(preview["metrics"]["method"], "physics_with_traj")
        self.assertEqual(len(preview["points"]), 31)

    def test_range_across_two_rallies_is_rejected(self):
        self.db.add(Rally(match_id=self.match.id, rally_index=2, start_frame=140, end_frame=250))
        self.db.commit()
        with self.assertRaises(HTTPException) as ctx:
            anchor_refit_traj3d(self.match.id, self._payload(), self.db)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_solver_error_becomes_422(self):
        with mock.patch.object(refit, "load_pairwise_observations", return_value=[]):
            with self.assertRaises(HTTPException) as ctx:
                anchor_refit_traj3d(self.match.id, self._payload(start_frame=160, end_frame=170), self.db)
        self.assertEqual(ctx.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
