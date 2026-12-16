"""Refit the 3D shuttle trajectory of one flight over a selected frame range.

Annotator workflow (frontend AnchorRefitPanel):

1. pick a frame range between two hits (the hit frames themselves may be
   included) -- only frames inside it are rewritten; the start and/or end
   position can be pinned (2D reconstruction or existing 3D at that frame) so
   the result passes exactly through it;
2. every 2D pairwise-reconstructed point in the range is used automatically
   (weighted by how many camera pairs agree on it); bad points can be excluded;
3. apply.

Because the range is one free flight, the whole range is fitted with a single
free-flight model (gravity + quadratic drag, RK4). Points far from the arc are
rejected as outliers -- this also drops a sample on an included hit frame that
already belongs to the neighbouring flight. Frames without 2D points are filled
from the same arc: physics interpolates across gaps and extrapolates to the
range ends. When the 2D points are too few, the existing ball_traj inside the
range is added with a low weight; if the physics fit itself breaks down the
range is filled by polynomial interpolation / extrapolation instead.
"""
from __future__ import annotations

import math
from datetime import datetime
from typing import Literal

import numpy as np
from scipy.interpolate import CubicSpline
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from scipy.optimize import least_squares
from sqlalchemy.orm import Session

from .db import get_db
from .models import BallTraj, Hit, Match, Rally, TrajectoryRepairHistory

router = APIRouter()

GRAVITY_MPS2 = 9.81  # +y points down in raw court coordinates
DEFAULT_DRAG_CD = 0.25
MIN_DRAG_CD = 0.02
MAX_DRAG_CD = 0.90
# A drag prior keeps short or noisy flights from inventing extreme drag.
DRAG_PRIOR_WEIGHT = 0.25
MAX_PLAUSIBLE_SPEED_MPS = 170.0
MAX_REFIT_FRAMES = 3000
# Shortest range that still describes a flight.
MIN_RANGE_FRAMES = 4
# One RK4 step per frame: even an 80 m/s smash drifts only ~2 mm over 40 frames
# compared with 16 substeps, and fitting runs this integration thousands of times.
RK4_SUBSTEPS = 1
REFIT_CONFIDENCE = 0.6
HISTORY_SOURCE = "traj3d_anchor_refit"

# Two points pin down an arc (with a fixed drag); below that the existing
# ball_traj in the range is used as well.
MIN_POINTS_PER_FLIGHT = 2
# Below this many points drag is fixed instead of fitted.
MIN_POINTS_FOR_DRAG = 4
# ball_traj is not reliable (it is what is being repaired), so when it has to
# fill in for missing 2D points it counts far less than a 2D point.
TRAJ_FALLBACK_WEIGHT = 0.15
# soft_l1 scale: residuals well above a few cm are treated as suspicious.
ROBUST_SCALE_M = 0.05
# A 2D point this far from the arc is rejected as a bad reconstruction.
OUTLIER_DISTANCE_M = 0.30
# A whole flight fitted this badly is almost certainly not one flight.
FIT_RMS_WARN_M = 0.15
# A pinned start / end point is a hard constraint. One pin becomes the arc's
# reference state (the flight is integrated forward / backward from it). With
# both ends pinned the start is the reference and the end counts this much in
# the fit (a good 2D point is ~1); it is never rejected, and the tiny remaining
# miss is bent away so the result passes through it exactly. Points that
# disagree with a pin are rejected as outliers instead of dragging the arc.
PIN_WEIGHT = 20.0
# A pin this far from the arc the other points describe on their own is
# reported: forcing the flight through it changed the result noticeably.
PIN_BEND_WARN_M = 0.20

# Same filter the 3D view uses for the red 2D-reconstruction points
# (frontend/src/utils/useRallyBallData.js): one camera pair alone is unreliable
# and points outside the court are wrong reconstructions.
MIN_PAIRWISE_PAIRS = 2
COURT_HALF_WIDTH = 3.05
COURT_HALF_LENGTH = 6.7
COURT_FLOOR_Y = 0.5
COURT_MARGIN = 0.5
COURT_FLOOR_TOLERANCE = 0.2
COURT_MAX_HEIGHT = 12.0


class InteriorPin(BaseModel):
    frame: int = Field(ge=0)
    source: Literal["pairwise", "traj"]


class AnchorRefitPayload(BaseModel):
    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    excluded_frames: list[int] = Field(default_factory=list)
    source: Literal["original", "corrected"] = "original"
    # The flight must pass exactly through the start / end frame position taken
    # from the 2D reconstruction ("pairwise") or the existing 3D ("traj").
    pin_start: Literal["pairwise", "traj"] | None = None
    pin_end: Literal["pairwise", "traj"] | None = None
    interior_pins: list[InteriorPin] = Field(default_factory=list, max_length=100)
    mode: str = "preview"


# ---------------------------------------------------------------------------
# Free-flight physics
# ---------------------------------------------------------------------------

def _accel(vx: float, vy: float, vz: float, cd: float) -> tuple[float, float, float]:
    s = math.sqrt(vx * vx + vy * vy + vz * vz)
    k = cd * s
    return -k * vx, GRAVITY_MPS2 - k * vy, -k * vz


def _step(p: tuple, v: tuple, dt: float, cd: float, substeps: int = RK4_SUBSTEPS) -> tuple[tuple, tuple]:
    """Advance one state by dt seconds (dt may be negative) with RK4."""
    px, py, pz = p
    vx, vy, vz = v
    h = dt / substeps
    for _ in range(substeps):
        a1 = _accel(vx, vy, vz, cd)
        v2 = (vx + 0.5 * h * a1[0], vy + 0.5 * h * a1[1], vz + 0.5 * h * a1[2])
        a2 = _accel(*v2, cd)
        v3 = (vx + 0.5 * h * a2[0], vy + 0.5 * h * a2[1], vz + 0.5 * h * a2[2])
        a3 = _accel(*v3, cd)
        v4 = (vx + h * a3[0], vy + h * a3[1], vz + h * a3[2])
        a4 = _accel(*v4, cd)
        px += (h / 6.0) * (vx + 2.0 * v2[0] + 2.0 * v3[0] + v4[0])
        py += (h / 6.0) * (vy + 2.0 * v2[1] + 2.0 * v3[1] + v4[1])
        pz += (h / 6.0) * (vz + 2.0 * v2[2] + 2.0 * v3[2] + v4[2])
        vx += (h / 6.0) * (a1[0] + 2.0 * a2[0] + 2.0 * a3[0] + a4[0])
        vy += (h / 6.0) * (a1[1] + 2.0 * a2[1] + 2.0 * a3[1] + a4[1])
        vz += (h / 6.0) * (a1[2] + 2.0 * a2[2] + 2.0 * a3[2] + a4[2])
    return (px, py, pz), (vx, vy, vz)


def simulate_flight(
    p0: np.ndarray,
    v0: np.ndarray,
    start_frame: int,
    end_frame: int,
    fps: float,
    cd: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Integrate free flight from start_frame to end_frame inclusive."""
    count = end_frame - start_frame + 1
    positions = np.empty((count, 3), dtype=float)
    velocities = np.empty((count, 3), dtype=float)
    p = tuple(float(c) for c in p0)
    v = tuple(float(c) for c in v0)
    positions[0] = p
    velocities[0] = v
    dt = 1.0 / fps
    for idx in range(1, count):
        p, v = _step(p, v, dt, cd)
        positions[idx] = p
        velocities[idx] = v
    return positions, velocities


class _Arc:
    """One fitted free flight, evaluated lazily at any (fractional) frame."""

    def __init__(self, p0, v0, cd: float, f0: int, fps: float):
        self.cd = float(cd)
        self.f0 = int(f0)
        self.fps = float(fps)
        p = tuple(float(c) for c in p0)
        v = tuple(float(c) for c in v0)
        self._states: dict[int, tuple[tuple, tuple]] = {self.f0: (p, v)}
        self._lo = self.f0
        self._hi = self.f0

    def state(self, frame: int) -> tuple[tuple, tuple]:
        frame = int(frame)
        dt = 1.0 / self.fps
        while frame > self._hi:
            p, v = self._states[self._hi]
            self._hi += 1
            self._states[self._hi] = _step(p, v, dt, self.cd)
        while frame < self._lo:
            p, v = self._states[self._lo]
            self._lo -= 1
            self._states[self._lo] = _step(p, v, -dt, self.cd)
        return self._states[frame]

    def state_at(self, t: float) -> tuple[tuple, tuple]:
        base = math.floor(t)
        p, v = self.state(base)
        frac = t - base
        if frac > 1e-9:
            p, v = _step(p, v, frac / self.fps, self.cd, substeps=1)
        return p, v

    def pos(self, t: float) -> np.ndarray:
        return np.array(self.state_at(t)[0], dtype=float)


def _offset_order(offsets: list[int]) -> list[tuple[int, list[int]]]:
    """Indices of the offsets to visit forward (>= 0) and backward (< 0), nearest first."""
    forward = sorted((i for i, o in enumerate(offsets) if o >= 0), key=lambda i: offsets[i])
    backward = sorted((i for i, o in enumerate(offsets) if o < 0), key=lambda i: -offsets[i])
    return [(1, forward), (-1, backward)]


def _positions_at_offsets(p0, v0, cd: float, offsets: list[int], fps: float) -> np.ndarray:
    """Positions at integer frame offsets from the reference state (may be negative)."""
    out = np.empty((len(offsets), 3), dtype=float)
    dt = 1.0 / fps
    for direction, indices in _offset_order(offsets):
        p = (float(p0[0]), float(p0[1]), float(p0[2]))
        v = (float(v0[0]), float(v0[1]), float(v0[2]))
        current = 0
        for idx in indices:
            while current < abs(offsets[idx]):
                p, v = _step(p, v, direction * dt, cd)
                current += 1
            out[idx] = p
    return out


def _positions_batch(v0: np.ndarray, cd: np.ndarray, offsets: list[int], fps: float) -> np.ndarray:
    """Displacements from the reference for k flights at once: (k, len(offsets), 3).

    Same RK4 as _step, vectorised over flights; used for the Jacobian, where
    every column is one slightly perturbed flight.
    """
    k = v0.shape[0]
    out = np.empty((k, len(offsets), 3), dtype=float)
    drag = np.asarray(cd, dtype=float)[:, None]
    gravity = np.array([0.0, GRAVITY_MPS2, 0.0])

    def accel(vel):
        return gravity - drag * np.sqrt((vel * vel).sum(axis=1, keepdims=True)) * vel

    for direction, indices in _offset_order(offsets):
        h = direction / fps / RK4_SUBSTEPS
        p = np.zeros((k, 3), dtype=float)
        v = np.array(v0, dtype=float)
        current = 0
        for idx in indices:
            while current < abs(offsets[idx]):
                for _ in range(RK4_SUBSTEPS):
                    a1 = accel(v)
                    v2 = v + 0.5 * h * a1
                    a2 = accel(v2)
                    v3 = v + 0.5 * h * a2
                    a3 = accel(v3)
                    v4 = v + h * a3
                    a4 = accel(v4)
                    p = p + (h / 6.0) * (v + 2.0 * v2 + 2.0 * v3 + v4)
                    v = v + (h / 6.0) * (a1 + 2.0 * a2 + 2.0 * a3 + a4)
                current += 1
            out[:, idx] = p
    return out


# ---------------------------------------------------------------------------
# Fitting
# ---------------------------------------------------------------------------

def _obs_vec(obs: dict) -> np.ndarray:
    return np.array([float(obs["x"]), float(obs["y"]), float(obs["z"])], dtype=float)


def _obs_weight(obs: dict) -> float:
    if obs.get("weight") is not None:
        return float(obs["weight"])
    # More agreeing camera pairs -> more trustworthy point. 2 pairs ~0.47, >=9 pairs 1.0.
    pairs = max(1, min(int(obs.get("pair_count") or 1), 9))
    return math.sqrt(pairs) / 3.0


def _fit_arc(obs: list[dict], fps: float, init: "_Arc | None" = None, fixed: dict | None = None) -> _Arc:
    """Fit position, velocity and drag of one free flight to the points.

    fixed: a point {frame, x, y, z} the flight passes through exactly. It
    becomes the reference state, so only velocity and drag are fitted.
    """
    if fixed is not None:
        f0 = int(fixed["frame"])
        p_fixed = _obs_vec(fixed)
    else:
        f0 = int(obs[0]["frame"])
        p_fixed = None
    offsets = [int(o["frame"]) - f0 for o in obs]
    targets = np.array([_obs_vec(o) for o in obs])
    weights = np.array([_obs_weight(o) for o in obs])

    # Polynomial start guess: position and velocity at the reference frame.
    guess_t = np.array(offsets + ([0] if fixed is not None else []), dtype=float) / fps
    guess_xyz = np.vstack([targets] + ([p_fixed[None, :]] if fixed is not None else []))
    guess_w = np.concatenate([weights, [PIN_WEIGHT] if fixed is not None else []])
    deg = 2 if len(guess_t) >= 3 else 1
    coeffs = np.polyfit(guess_t, guess_xyz, deg, w=guess_w)
    p_guess = coeffs[-1] if fixed is None else p_fixed
    v_guess = np.clip(coeffs[-2], -MAX_PLAUSIBLE_SPEED_MPS + 1, MAX_PLAUSIBLE_SPEED_MPS - 1)

    free_drag = len(obs) >= MIN_POINTS_FOR_DRAG
    cd_guess = DEFAULT_DRAG_CD
    if init is not None:
        # Refit after dropping a point: start from the previous answer.
        p_init, v_init = init.state(f0)
        if fixed is None:
            p_guess = np.array(p_init)
        v_guess = np.clip(np.array(v_init), -MAX_PLAUSIBLE_SPEED_MPS + 1, MAX_PLAUSIBLE_SPEED_MPS - 1)
        cd_guess = min(max(init.cd, MIN_DRAG_CD + 1e-6), MAX_DRAG_CD - 1e-6)

    # Parameter layout: [p0 (3, only when not fixed), v0 (3), cd (only when free)].
    n_p = 0 if fixed is not None else 3
    x0 = np.concatenate([p_guess if fixed is None else [], v_guess, [cd_guess] if free_drag else []])
    lb = [-np.inf] * n_p + [-MAX_PLAUSIBLE_SPEED_MPS] * 3 + ([MIN_DRAG_CD] if free_drag else [])
    ub = [np.inf] * n_p + [MAX_PLAUSIBLE_SPEED_MPS] * 3 + ([MAX_DRAG_CD] if free_drag else [])

    def unpack(params: np.ndarray):
        p0 = p_fixed if fixed is not None else params[:3]
        v0 = params[n_p:n_p + 3]
        cd = float(params[n_p + 3]) if free_drag else DEFAULT_DRAG_CD
        return p0, v0, cd

    def residual(params: np.ndarray) -> np.ndarray:
        p0, v0, cd = unpack(params)
        pos = _positions_at_offsets(p0, v0, cd, offsets, fps)
        r = ((pos - targets) * weights[:, None]).ravel()
        if free_drag:
            r = np.append(r, DRAG_PRIOR_WEIGHT * (cd - DEFAULT_DRAG_CD))
        return r

    n_res = 3 * len(offsets) + (1 if free_drag else 0)
    w_flat = np.repeat(weights, 3)
    # Drag depends only on velocity, so position is the reference position plus
    # a displacement: d(pos)/d(p0) is the identity. Only v0 and cd need finite
    # differences, done as one vectorised batch.
    jac_p0 = np.zeros((n_res, 3))
    for axis in range(3):
        jac_p0[axis:3 * len(offsets):3, axis] = w_flat[axis::3]

    def jacobian(params: np.ndarray) -> np.ndarray:
        _, v0, cd = unpack(params)
        n_fd = 4 if free_drag else 3
        v_batch = np.repeat(np.asarray(v0, dtype=float)[None, :], n_fd + 1, axis=0)
        cd_batch = np.full(n_fd + 1, cd)
        steps = []
        for j in range(n_fd):
            if j < 3:
                step = 1e-6 * max(1.0, abs(v0[j]))
                v_batch[j + 1, j] += step
            else:
                step = 1e-6 if cd + 1e-6 <= MAX_DRAG_CD else -1e-6
                cd_batch[j + 1] += step
            steps.append(step)
        disp = _positions_batch(v_batch, cd_batch, offsets, fps).reshape(n_fd + 1, -1)
        jac = np.zeros((n_res, len(x0)))
        if fixed is None:
            jac[:, :3] = jac_p0
        for j, step in enumerate(steps):
            jac[: 3 * len(offsets), n_p + j] = (disp[j + 1] - disp[0]) / step * w_flat
        if free_drag:
            jac[-1, n_p + 3] = DRAG_PRIOR_WEIGHT
        return jac

    opt = least_squares(
        residual, x0, jac=jacobian, bounds=(lb, ub), loss="soft_l1", f_scale=ROBUST_SCALE_M, max_nfev=300
    )
    p0, v0, cd = unpack(opt.x)
    return _Arc(p0, v0, cd, f0, fps)


def _arc_residual(arc: _Arc, obs: dict) -> float:
    return float(np.linalg.norm(arc.pos(int(obs["frame"])) - _obs_vec(obs)))


def _fit_flight(pool: list[dict], fps: float, fixed: dict | None = None) -> tuple[_Arc, list[dict], list[dict]]:
    """Fit one flight, dropping the worst point while it is clearly off the arc."""
    used = sorted(pool, key=lambda o: int(o["frame"]))
    rejected: list[dict] = []
    arc = _fit_arc(used, fps, fixed=fixed)
    max_drops = len(used) // 3
    while len(rejected) < max_drops and len(used) > MIN_POINTS_FOR_DRAG:
        residuals = [-1.0 if o.get("pinned") else _arc_residual(arc, o) for o in used]
        worst = int(np.argmax(residuals))
        if residuals[worst] <= OUTLIER_DISTANCE_M:
            break
        rejected.append(used.pop(worst))
        arc = _fit_arc(used, fps, init=arc, fixed=fixed)
    return arc, used, rejected


def _rejected_runs(used: list[dict], rejected: list[dict], min_run: int = 3) -> list[list[dict]]:
    """Runs of consecutive rejected points inside one flight.

    Isolated bad reconstructions get rejected one by one; a run means the
    shuttle really went somewhere else -- usually the range crosses a hit.
    """
    rejected_ids = {id(o) for o in rejected}
    runs: list[list[dict]] = []
    run: list[dict] = []
    for o in sorted(used + rejected, key=lambda item: int(item["frame"])) + [None]:
        if o is not None and id(o) in rejected_ids:
            run.append(o)
            continue
        if len(run) >= min_run:
            runs.append(run)
        run = []
    return runs


# ---------------------------------------------------------------------------
# One flight over the selected range
# ---------------------------------------------------------------------------

def _physics_points(arc: _Arc, start_frame: int, end_frame: int) -> list[dict]:
    points = []
    for frame in range(start_frame, end_frame + 1):
        p, v = arc.state(frame)
        points.append({"frame": frame, "x": p[0], "y": p[1], "z": p[2], "speed": math.sqrt(sum(c * c for c in v))})
    return points


def _polynomial_points(data: list[dict], start_frame: int, end_frame: int, fps: float) -> list[dict]:
    """Interpolate / extrapolate with a weighted low-order polynomial in time."""
    frames = np.array([int(o["frame"]) for o in data], dtype=float)
    targets = np.array([_obs_vec(o) for o in data])
    weights = np.array([_obs_weight(o) for o in data])
    degree = min(2, len(data) - 1)
    t = (frames - start_frame) / fps
    coeffs = np.polyfit(t, targets, degree, w=weights)
    deriv = [np.polyder(coeffs[:, axis]) for axis in range(3)]
    points = []
    for frame in range(start_frame, end_frame + 1):
        tt = (frame - start_frame) / fps
        p = [float(np.polyval(coeffs[:, axis], tt)) for axis in range(3)]
        v = [float(np.polyval(deriv[axis], tt)) for axis in range(3)]
        points.append({"frame": frame, "x": p[0], "y": p[1], "z": p[2], "speed": math.sqrt(sum(c * c for c in v))})
    return points


def _points_are_sane(points: list[dict]) -> bool:
    return all(
        math.isfinite(p["x"]) and math.isfinite(p["y"]) and math.isfinite(p["z"]) and math.isfinite(p["speed"])
        and p["speed"] <= MAX_PLAUSIBLE_SPEED_MPS
        for p in points
    )


def _bend_to_pins(points: list[dict], pins: dict[str, dict], start_frame: int, end_frame: int) -> dict[str, float]:
    """Shift the result so it passes exactly through the pinned end points.

    The shift is full at a pinned end and fades out quadratically towards the
    other end, so the middle of the flight keeps the fitted shape.
    Returns how far each pin was from the unbent result.
    """
    by_frame = {p["frame"]: p for p in points}
    interior = {int(key): pin for key, pin in pins.items() if key not in ("start", "end")}
    if interior:
        controls = {start_frame: pins.get("start"), end_frame: pins.get("end"), **interior}
        offsets = {
            frame: _obs_vec(pin) - _obs_vec(by_frame[frame]) if pin is not None else np.zeros(3)
            for frame, pin in controls.items()
        }
        knots = sorted(offsets)
        correction = CubicSpline(knots, [offsets[frame] for frame in knots], bc_type="natural")
        for point, shift in zip(points, correction([p["frame"] for p in points])):
            for axis, offset in zip(("x", "y", "z"), shift):
                point[axis] += float(offset)
        for frame, pin in controls.items():
            if pin is not None:
                by_frame[frame].update({axis: pin[axis] for axis in ("x", "y", "z")})
        return {key: float(np.linalg.norm(offsets[
            start_frame if key == "start" else end_frame if key == "end" else int(key)
        ])) for key in pins}
    offsets = {}
    for which, frame in (("start", start_frame), ("end", end_frame)):
        pin = pins.get(which)
        if pin is None:
            offsets[which] = np.zeros(3)
            continue
        fitted = by_frame[frame]
        offsets[which] = _obs_vec(pin) - np.array([fitted["x"], fitted["y"], fitted["z"]])
    span = end_frame - start_frame
    for p in points:
        u = (p["frame"] - start_frame) / span
        shift = offsets["start"] * (1.0 - u) ** 2 + offsets["end"] * u ** 2
        p["x"] += float(shift[0])
        p["y"] += float(shift[1])
        p["z"] += float(shift[2])
    return {which: float(np.linalg.norm(offsets[which])) for which in pins}


def solve_flight(
    observations: list[dict],
    start_frame: int,
    end_frame: int,
    fps: float,
    fallback_points: list[dict] | None = None,
    pins: dict[str, dict] | None = None,
) -> dict:
    """Refit [start_frame, end_frame] as one free flight.

    observations: 2D pairwise points [{frame, x, y, z, pair_count}], already
        filtered for exclusions.
    fallback_points: existing ball_traj rows in the range; only used when the
        2D points are too few to define an arc.
    pins: {"start": point, "end": point} the result must pass through exactly;
        each point is {x, y, z, source}.
    Every frame of the range gets a point.
    """
    if fps <= 0 or not math.isfinite(fps):
        raise ValueError("無效的 fps 設定")
    if end_frame - start_frame + 1 < MIN_RANGE_FRAMES:
        raise ValueError(f"範圍至少要 {MIN_RANGE_FRAMES} 幀")
    if end_frame - start_frame + 1 > MAX_REFIT_FRAMES:
        raise ValueError(f"修復範圍不可超過 {MAX_REFIT_FRAMES} 幀")

    def in_range_finite(o: dict) -> bool:
        return start_frame <= int(o["frame"]) <= end_frame and all(math.isfinite(float(o[c])) for c in ("x", "y", "z"))

    pins = {k: v for k, v in (pins or {}).items() if v is not None}
    pin_frames = {"start": start_frame, "end": end_frame}
    pin_frames.update({key: int(key) for key in pins if key not in pin_frames})
    pin_obs = [
        {**pin, "frame": pin_frames[which], "pinned": True, "weight": PIN_WEIGHT, "pin": which}
        for which, pin in pins.items()
    ]
    pinned_frames = {o["frame"] for o in pin_obs}
    # The pin replaces whatever 2D point sits on that frame.
    obs = sorted(
        [{**o, "source": "pairwise"} for o in observations if in_range_finite(o) and int(o["frame"]) not in pinned_frames],
        key=lambda o: int(o["frame"]),
    )
    warnings: list[str] = []
    data = sorted(obs + pin_obs, key=lambda o: int(o["frame"]))
    used_traj = False
    if len(data) < MIN_POINTS_PER_FLIGHT:
        have = {int(o["frame"]) for o in data}
        extra = [
            {**o, "source": "traj", "weight": TRAJ_FALLBACK_WEIGHT}
            for o in (fallback_points or [])
            if in_range_finite(o) and int(o["frame"]) not in have
        ]
        if len(data) + len(extra) < MIN_POINTS_PER_FLIGHT:
            raise ValueError("範圍內的 2D 重建點和原本的 3D 軌跡加起來不到 2 點，無法重算；請先補 2D 標註")
        data = sorted(data + extra, key=lambda o: int(o["frame"]))
        used_traj = True
        warnings.append(f"範圍內只有 {len(obs)} 個 2D 重建點，另外參考了原本的 3D 軌跡（權重較低）")

    # One pin is the reference state of the flight; a second pin stays in the
    # fit with a large weight (see PIN_WEIGHT).
    fixed = next((o for o in pin_obs if o["pin"] == "start"), None) or (pin_obs[0] if pin_obs else None)
    fit_data = [o for o in data if o is not fixed]

    method = "physics"
    arc = None
    used, rejected = fit_data, []
    try:
        arc, used, rejected = _fit_flight(fit_data, fps, fixed=fixed)
        points = _physics_points(arc, start_frame, end_frame)
        if not _points_are_sane(points):
            raise ValueError("physics fit produced an implausible flight")
    except (ValueError, FloatingPointError, OverflowError, np.linalg.LinAlgError) as exc:
        method = "interpolation"
        arc = None
        used, rejected = fit_data, []
        points = _polynomial_points(data, start_frame, end_frame, fps)
        warnings.append(f"物理擬合失敗（{exc}），改用內插 / 外插補上")
        if not _points_are_sane(points):
            raise ValueError(
                f"推算出的球速超過 {MAX_PLAUSIBLE_SPEED_MPS:.0f} m/s，範圍內的點可能有錯，或範圍跨過了擊球"
            )

    if method == "physics" and used_traj:
        method = "physics_with_traj"

    if pins:
        misses = _bend_to_pins(points, pins, start_frame, end_frame)
        # How far is each pin from what the other points say on their own?
        free = [o for o in data if not o.get("pinned")]
        if len(free) >= MIN_POINTS_FOR_DRAG:
            try:
                unpinned, _, _ = _fit_flight(free, fps)
                misses = {which: float(np.linalg.norm(unpinned.pos(pin_frames[which]) - _obs_vec(pin)))
                          for which, pin in pins.items()}
            except (ValueError, FloatingPointError, OverflowError, np.linalg.LinAlgError):
                pass
        for which, miss in misses.items():
            if miss > PIN_BEND_WARN_M:
                label = {"start": "起點", "end": "終點"}.get(which, "中間點")
                warnings.append(
                    f"固定的{label} F{pin_frames[which]} 和其他 2D 點描述的弧線差 {miss * 100:.0f} cm，"
                    "軌跡已改成一定經過它；請確認這個點是對的"
                )
        positions = np.asarray([_obs_vec(point) for point in points])
        speeds = np.linalg.norm(np.diff(positions, axis=0), axis=1) * fps
        for point, speed in zip(points, np.r_[speeds[0], speeds]):
            point["speed"] = float(speed)
        if not _points_are_sane(points):
            raise ValueError("固定點讓推算出的球速不合理，請確認固定點或範圍")

    by_frame = {p["frame"]: p for p in points}
    for p in points:
        p.update({"status": "auto", "segment_index": 0, "has_2d": False})
    used_ids = {id(o) for o in used}
    observation_rows = []
    residuals_used = []
    for o in data:
        f = int(o["frame"])
        fitted = by_frame[f]
        residual = float(math.dist((fitted["x"], fitted["y"], fitted["z"]), tuple(_obs_vec(o))))
        if o.get("pinned"):
            status = "pinned"
        else:
            status = "used" if id(o) in used_ids else "outlier"
        if status == "used" and o["source"] == "pairwise":
            residuals_used.append(residual)
        if o["source"] == "pairwise":
            fitted["has_2d"] = True
        observation_rows.append({
            "frame": f,
            "x": float(o["x"]),
            "y": float(o["y"]),
            "z": float(o["z"]),
            "pair_count": int(o.get("pair_count") or 0),
            "source": o["source"],
            "residual_m": round(residual, 4),
            "status": status,
        })

    for run in _rejected_runs(used, rejected):
        warnings.append(
            f"F{run[0]['frame']}–F{run[-1]['frame']} 有 {len(run)} 個連續的點對不上同一條飛行弧線，"
            "範圍可能跨過了擊球，請確認範圍在兩次擊球之間"
        )
    rms = math.sqrt(sum(r * r for r in residuals_used) / len(residuals_used)) if residuals_used else None
    if rms is not None and rms > FIT_RMS_WARN_M:
        warnings.append(f"和 2D 點平均差 {rms * 100:.0f} cm 偏大，範圍可能跨過了擊球或有錯點")

    return {
        "start_frame": start_frame,
        "end_frame": end_frame,
        "points": points,
        "observations": observation_rows,
        "warnings": warnings,
        "metrics": {
            "method": method,
            "observation_count": len(obs) + sum(1 for o in pin_obs if o["source"] == "pairwise"),
            "pinned": sorted(pins),
            "used_count": len(residuals_used),
            "outlier_count": sum(1 for row in observation_rows if row["status"] == "outlier" and row["source"] == "pairwise"),
            "filled_frames": sum(1 for p in points if not p["has_2d"]),
            "drag_cd": round(arc.cd, 4) if arc is not None else None,
            "rms_m": round(rms, 4) if rms is not None else None,
            "max_m": round(max(residuals_used), 4) if residuals_used else None,
        },
    }


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def _inside_court(point: dict) -> bool:
    return (
        abs(float(point["x"])) <= COURT_HALF_WIDTH + COURT_MARGIN
        and abs(float(point["z"])) <= COURT_HALF_LENGTH + COURT_MARGIN
        and COURT_FLOOR_Y - COURT_MAX_HEIGHT <= float(point["y"]) <= COURT_FLOOR_Y + COURT_FLOOR_TOLERANCE
    )


def load_pairwise_observations(match_id: int, start_frame: int, end_frame: int, db: Session, source: str) -> list[dict]:
    """2D pairwise-reconstructed points in the range, filtered like the 3D view."""
    # Imported lazily: main imports this module's router.
    from .main import get_traj_2d_pairwise

    rows = get_traj_2d_pairwise(match_id, start_frame, end_frame, db, source)
    return [r for r in rows if int(r.get("pair_count") or 0) >= MIN_PAIRWISE_PAIRS and _inside_court(r)]


def _rally_for_range(db: Session, match_id: int, start_frame: int, end_frame: int) -> Rally | None:
    overlapping = (
        db.query(Rally)
        .filter(Rally.match_id == match_id, Rally.start_frame <= end_frame, Rally.end_frame >= start_frame)
        .all()
    )
    if len(overlapping) > 1:
        raise HTTPException(status_code=400, detail="範圍跨到兩個 rally，請只選一個 rally 內的飛行")
    return overlapping[0] if overlapping else None


# ---------------------------------------------------------------------------
# Hit changes in older history
# ---------------------------------------------------------------------------
# Refits applied with the earlier anchor-based version could also create or
# move Hit rows; their history still carries those changes, so undo / redo
# keeps replaying them.

def _undo_hit_changes(db: Session, changes: list[dict]) -> None:
    for change in reversed(changes):
        hit_row = db.get(Hit, change["hit_id"])
        if hit_row is None:
            continue
        if change["action"] == "create":
            db.delete(hit_row)
        elif change["action"] == "update":
            hit_row.new_hit_frame = change["old_new_hit_frame"]
        elif change["action"] == "renumber":
            hit_row.ball_round = change["old_ball_round"]


def _redo_hit_changes(db: Session, match_id: int, changes: list[dict]) -> tuple[list[dict], bool]:
    replayed = []
    recreated = False
    for change in changes:
        item = dict(change)
        if item["action"] == "update":
            hit_row = db.get(Hit, item["hit_id"])
            if hit_row is not None:
                hit_row.new_hit_frame = item["new_new_hit_frame"]
        elif item["action"] == "create":
            if db.get(Hit, item["hit_id"]) is None:
                hit_row = Hit(
                    match_id=match_id,
                    rally_id=item["rally_id"],
                    ball_round=item["ball_round"],
                    player=item.get("player") or "Up",
                    hit_frame=item["hit_frame"],
                    new_hit_frame=item["new_hit_frame"],
                    shot_type="Unknown",
                    hand="Unknown",
                    note="anchor_refit",
                    confidence=0.8,
                )
                db.add(hit_row)
                db.flush()
                item["hit_id"] = hit_row.id
                recreated = True
        elif item["action"] == "renumber":
            hit_row = db.get(Hit, item["hit_id"])
            if hit_row is not None:
                hit_row.ball_round = item["new_ball_round"]
        replayed.append(item)
    return replayed, recreated


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _coord_match(row: BallTraj | None, snap: dict) -> bool:
    if not snap.get("existed"):
        return row is None
    if row is None:
        return False
    return (
        abs(float(row.x) - float(snap["x"])) < 1e-6
        and abs(float(row.y) - float(snap["y"])) < 1e-6
        and abs(float(row.z) - float(snap["z"])) < 1e-6
    )


def _traj_rows(db: Session, match_id: int, start_frame: int, end_frame: int) -> dict[int, BallTraj]:
    return {
        int(row.frame): row
        for row in db.query(BallTraj).filter(
            BallTraj.match_id == match_id,
            BallTraj.frame >= start_frame,
            BallTraj.frame <= end_frame,
        ).all()
    }


def _resolve_pins(payload: AnchorRefitPayload, observations: list[dict], traj_rows: dict[int, BallTraj]) -> dict[str, dict]:
    """Look up the start / end positions the user pinned.

    A pinned 2D point is used even if it was excluded: pinning is the stronger
    statement about that frame.
    """
    pairwise_by_frame = {int(o["frame"]): o for o in observations}
    pins = {}
    interior_frames = [pin.frame for pin in payload.interior_pins]
    if len(interior_frames) != len(set(interior_frames)) or any(
        not payload.start_frame < frame < payload.end_frame for frame in interior_frames
    ):
        raise ValueError("中間固定點必須在起終點之間，且影格不可重複")
    for which, frame, source in (
        ("start", payload.start_frame, payload.pin_start),
        ("end", payload.end_frame, payload.pin_end),
        *((str(pin.frame), pin.frame, pin.source) for pin in payload.interior_pins),
    ):
        if source is None:
            continue
        label = {"start": "起點", "end": "終點"}.get(which, "中間點")
        if source == "pairwise":
            point = pairwise_by_frame.get(int(frame))
            if point is None:
                raise ValueError(f"{label} F{frame} 沒有 2D 重建點可以固定")
            pins[which] = {"x": float(point["x"]), "y": float(point["y"]), "z": float(point["z"]),
                           "pair_count": point.get("pair_count"), "source": "pairwise"}
        else:
            row = traj_rows.get(int(frame))
            if row is None:
                raise ValueError(f"{label} F{frame} 沒有原本的 3D 點可以固定")
            pins[which] = {"x": float(row.x), "y": float(row.y), "z": float(row.z), "source": "traj"}
    return pins


@router.post("/matches/{match_id}/traj3d/anchor-refit")
def anchor_refit_traj3d(match_id: int, payload: AnchorRefitPayload, db: Session = Depends(get_db)):
    if payload.mode not in ("preview", "apply"):
        raise HTTPException(status_code=400, detail="mode 必須是 preview 或 apply")

    try:
        query = db.query(Match).filter(Match.id == match_id)
        match = query.with_for_update().first() if payload.mode == "apply" else query.first()
        if match is None:
            raise HTTPException(status_code=404, detail="找不到資料集")

        start_frame, end_frame = int(payload.start_frame), int(payload.end_frame)
        if end_frame < start_frame:
            raise HTTPException(status_code=400, detail="範圍終點必須在起點之後")
        if match.duration_frame is not None and end_frame > int(match.duration_frame):
            raise HTTPException(status_code=400, detail="範圍超過資料集總長度")
        _rally_for_range(db, match_id, start_frame, end_frame)
        fps = float(match.fps or 50.0)

        excluded = set(int(f) for f in payload.excluded_frames)
        all_observations = load_pairwise_observations(match_id, start_frame, end_frame, db, payload.source)
        observations = [o for o in all_observations if int(o["frame"]) not in excluded]
        existing_rows = _traj_rows(db, match_id, start_frame, end_frame)
        pins = _resolve_pins(payload, all_observations, existing_rows)
        fallback = [
            {"frame": frame, "x": float(row.x), "y": float(row.y), "z": float(row.z)}
            for frame, row in existing_rows.items()
            if frame not in excluded
        ]
        solved = solve_flight(observations, start_frame, end_frame, fps, fallback, pins)

        points_out = [{**pt, "existed": pt["frame"] in existing_rows} for pt in solved["points"]]
        updated_count = sum(1 for pt in points_out if pt["existed"])
        metrics = {**solved["metrics"], "updated_frames": updated_count, "created_frames": len(points_out) - updated_count}
        result = {
            "start_frame": start_frame,
            "end_frame": end_frame,
            "points": points_out,
            "observations": solved["observations"],
            "warnings": solved["warnings"],
            "metrics": metrics,
        }

        if payload.mode == "preview":
            return {"confirmed": False, **result}

        original_snaps = []
        repaired_snaps = []
        for pt in points_out:
            frame = int(pt["frame"])
            row = existing_rows.get(frame)
            if row is not None:
                original_snaps.append({
                    "frame": frame,
                    "existed": True,
                    "x": float(row.x),
                    "y": float(row.y),
                    "z": float(row.z),
                    "speed": float(row.speed) if row.speed is not None else None,
                    "confidence": float(row.confidence),
                    "t_sec": float(row.t_sec),
                })
                row.x = pt["x"]
                row.y = pt["y"]
                row.z = pt["z"]
                row.speed = pt["speed"]
                row.confidence = REFIT_CONFIDENCE
            else:
                original_snaps.append({"frame": frame, "existed": False})
                db.add(BallTraj(
                    match_id=match_id,
                    frame=frame,
                    t_sec=frame / fps,
                    x=pt["x"],
                    y=pt["y"],
                    z=pt["z"],
                    speed=pt["speed"],
                    confidence=REFIT_CONFIDENCE,
                ))
            repaired_snaps.append({
                "frame": frame,
                "existed": True,
                "x": pt["x"],
                "y": pt["y"],
                "z": pt["z"],
                "speed": pt["speed"],
                "confidence": REFIT_CONFIDENCE,
                "t_sec": frame / fps,
            })

        history = TrajectoryRepairHistory(
            match_id=match_id,
            frame=start_frame,
            source=HISTORY_SOURCE,
            original_point={"points": original_snaps},
            repaired_point={"points": repaired_snaps},
            original_2d=[],
            repaired_2d=[],
            reprojection={
                "start_frame": start_frame,
                "end_frame": end_frame,
                "excluded_frames": sorted(excluded),
                "source": payload.source,
                "pin_start": payload.pin_start,
                "pin_end": payload.pin_end,
                "interior_pins": [pin.model_dump() for pin in payload.interior_pins],
                "metrics": solved["metrics"],
            },
            created_at=datetime.utcnow(),
        )
        db.add(history)
        db.flush()
        db.commit()

        return {"confirmed": True, "version_id": history.id, **result}
    except HTTPException:
        db.rollback()
        raise
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc))
    except Exception:
        db.rollback()
        raise


@router.post("/matches/{match_id}/traj3d/anchor-refit/{version_id}/undo")
def undo_anchor_refit(match_id: int, version_id: int, db: Session = Depends(get_db)):
    try:
        match = db.query(Match).filter(Match.id == match_id).with_for_update().first()
        if match is None:
            raise HTTPException(status_code=404, detail="找不到資料集")
        history = db.query(TrajectoryRepairHistory).filter_by(
            id=version_id, match_id=match_id, source=HISTORY_SOURCE
        ).first()
        if history is None:
            raise HTTPException(status_code=404, detail="找不到修復歷史紀錄")
        if history.reverted_at is not None:
            raise HTTPException(status_code=409, detail="此筆修復已經撤銷")

        orig_points = (history.original_point or {}).get("points") or []
        repaired_points = (history.repaired_point or {}).get("points") or []
        if not orig_points:
            raise HTTPException(status_code=400, detail="歷史紀錄格式不完整")

        frames = [int(p["frame"]) for p in orig_points]
        start_frame, end_frame = min(frames), max(frames)
        rows = _traj_rows(db, match_id, start_frame, end_frame)

        for expected in repaired_points:
            if not _coord_match(rows.get(int(expected["frame"])), expected):
                raise HTTPException(status_code=409, detail="區段內的 3D 軌跡已有其他更新，無法安全撤銷")

        restored = []
        deleted_frames = []
        for snap in orig_points:
            frame = int(snap["frame"])
            row = rows.get(frame)
            if snap.get("existed"):
                if row is None:
                    row = BallTraj(match_id=match_id, frame=frame, t_sec=float(snap["t_sec"]))
                    db.add(row)
                row.x = float(snap["x"])
                row.y = float(snap["y"])
                row.z = float(snap["z"])
                row.speed = snap.get("speed")
                row.confidence = float(snap.get("confidence", 1.0))
                restored.append({
                    "frame": frame,
                    "x": float(snap["x"]),
                    "y": float(snap["y"]),
                    "z": float(snap["z"]),
                    "speed": snap.get("speed"),
                    "confidence": float(snap.get("confidence", 1.0)),
                })
            else:
                if row is not None:
                    db.delete(row)
                deleted_frames.append(frame)

        _undo_hit_changes(db, (history.original_point or {}).get("hits") or [])

        history.reverted_at = datetime.utcnow()
        db.commit()
        return {
            "undone": True,
            "version_id": version_id,
            "start_frame": start_frame,
            "end_frame": end_frame,
            "restored_points": restored,
            "deleted_frames": deleted_frames,
            "hits_changed": bool((history.original_point or {}).get("hits")),
        }
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


@router.post("/matches/{match_id}/traj3d/anchor-refit/{version_id}/redo")
def redo_anchor_refit(match_id: int, version_id: int, db: Session = Depends(get_db)):
    try:
        match = db.query(Match).filter(Match.id == match_id).with_for_update().first()
        if match is None:
            raise HTTPException(status_code=404, detail="找不到資料集")
        history = db.query(TrajectoryRepairHistory).filter_by(
            id=version_id, match_id=match_id, source=HISTORY_SOURCE
        ).first()
        if history is None:
            raise HTTPException(status_code=404, detail="找不到修復歷史紀錄")
        if history.reverted_at is None:
            raise HTTPException(status_code=409, detail="此筆修復尚未撤銷")

        orig_points = (history.original_point or {}).get("points") or []
        repaired_points = (history.repaired_point or {}).get("points") or []
        if not repaired_points:
            raise HTTPException(status_code=400, detail="歷史紀錄格式不完整")
        frames = [int(p["frame"]) for p in repaired_points]
        start_frame, end_frame = min(frames), max(frames)
        rows = _traj_rows(db, match_id, start_frame, end_frame)

        for expected in orig_points:
            if not _coord_match(rows.get(int(expected["frame"])), expected):
                raise HTTPException(status_code=409, detail="區段內的 3D 軌跡已有其他更新，無法安全重做")

        restored = []
        for snap in repaired_points:
            frame = int(snap["frame"])
            row = rows.get(frame)
            if row is None:
                row = BallTraj(match_id=match_id, frame=frame, t_sec=float(snap["t_sec"]))
                db.add(row)
            row.x = float(snap["x"])
            row.y = float(snap["y"])
            row.z = float(snap["z"])
            row.speed = snap.get("speed")
            row.confidence = float(snap.get("confidence", REFIT_CONFIDENCE))
            restored.append({
                "frame": frame,
                "x": float(snap["x"]),
                "y": float(snap["y"]),
                "z": float(snap["z"]),
                "speed": snap.get("speed"),
                "confidence": float(snap.get("confidence", REFIT_CONFIDENCE)),
            })

        hit_changes = (history.repaired_point or {}).get("hits") or []
        replayed, recreated = _redo_hit_changes(db, match_id, hit_changes)
        if recreated:
            history.original_point = {**(history.original_point or {}), "hits": replayed}
            history.repaired_point = {**(history.repaired_point or {}), "hits": replayed}

        history.reverted_at = None
        db.commit()
        return {
            "redone": True,
            "version_id": version_id,
            "start_frame": start_frame,
            "end_frame": end_frame,
            "points": restored,
            "hits_changed": bool(hit_changes),
        }
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise
