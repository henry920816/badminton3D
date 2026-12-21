"""Validate local interruptions against a flight fitted without the target view."""
from math import hypot, isfinite

import numpy as np

from .continuity import combined_points
from .ball2d_reference import _stable_support_geometry
from .quality_review import image_size, view_projection
from .trajectory3d_refit import solve_flight, _inside_court
from .triangulation import pairwise_consensus_point

MAX_GAP = 10
SIDE = 5
PADDING = MAX_GAP + SIDE + 1
TOL = 15.
JUMP = 50.


def distance(a, b):
    return hypot(a["x"] - b["x"], a["y"] - b["y"])


def project(point, camera):
    projection = view_projection(point, camera)
    return projection["xy"] if projection["kind"] == "inside" else None


def physics_actions(grid, cameras, membership, locked, start, end, fps):
    tracks = {index: {} for index in cameras}
    observations = {}
    blocked = set(locked)
    manual = set(locked)
    guarded = set()
    for row in grid:
        f = row["frame"]
        observations[f] = []
        if row.get("review_hit_guard") or any(c["review_hit_guard"] for c in row["cameras"]):
            guarded.add(f)
        for cell in row["cameras"]:
            i = cell["camera_index"]
            obs = cell["review_observed_2d"]
            tracks[i][f] = obs
            if cell["review_manual_protected"]:
                manual.add((f,i))
            if f in guarded or (f,i) in manual:
                blocked.add((f, i))
            if obs:
                size = image_size(cameras[i])
                if size and 0 <= obs["x"] < size[0] and 0 <= obs["y"] < size[1]:
                    observations[f].append(dict(camera_index=i, **obs))
                # A missing 3D trajectory alone cannot invalidate a visible label.
                if cell["review_projection_kind"] == "unavailable":
                    blocked.add((f, i))

    actions = []
    if not fps or not isfinite(fps) or fps <= 0:
        return actions, blocked

    anchor_cache = {}
    for i, track in tracks.items():
        size = image_size(cameras[i])
        if not size:
            continue
        cache = {}

        def independent(f):
            if f not in cache:
                peers = [o for o in observations.get(f, ()) if o["camera_index"] != i]
                fit = pairwise_consensus_point(cameras, peers, TOL) if len(peers) >= 2 else None
                cache[f] = None
                if fit and _inside_court(fit["point"]):
                    point = dict(frame=f, pair_count=fit["pair_count"], **fit["point"])
                    pos = project(point, cameras[i])
                    if pos:
                        cache[f] = (point, pos, peers)
            return cache[f]

        def validate(left, right):
            # Anchors may use the intact target observation. The suspect span never does.
            samples = []
            for f in (*range(left-SIDE,left), *range(right,right+SIDE)):
                if f not in anchor_cache:
                    views = observations[f]
                    anchor_cache[f] = pairwise_consensus_point(cameras, views, TOL) if len(views) >= 2 else None
                anchor = anchor_cache[f]
                if not anchor or not _inside_court(anchor["point"]):
                    return None
                pos = project(anchor["point"], cameras[i])
                if not pos or distance(track[f],pos) >= TOL:
                    return None
                samples.append(dict(frame=f, pair_count=anchor["pair_count"], **anchor["point"]))
            try:
                fit = solve_flight(samples, left-SIDE, right+SIDE-1, fps)
            except (ValueError, ArithmeticError, np.linalg.LinAlgError):
                return None
            metrics = fit["metrics"]
            if (fit["warnings"] or metrics["method"] != "physics" or metrics["outlier_count"]
                    or metrics["rms_m"] is None or metrics["rms_m"] > .08):
                return None
            segment = []
            for point in fit["points"]:
                f = point["frame"]
                if not _inside_court(point):
                    return None
                pos = project(point, cameras[i])
                if not pos:
                    return None
                if left <= f < right:
                    _, expected, peers = independent(f)
                    if distance(pos, expected) >= TOL:
                        return None
                else:
                    if distance(pos,track[f]) >= TOL:
                        return None
                    peers = observations[f]
                support = 0
                for peer in peers:
                    predicted = project(point, cameras[peer["camera_index"]])
                    if predicted and distance(predicted, peer) < TOL:
                        support += 1
                if support < 2 or support*2 <= len(peers):
                    return None
                if not left <= f < right:
                    continue
                if track[f] and distance(pos, track[f]) <= JUMP:
                    return None
                if not (3 <= pos["x"] < size[0]-3 and 3 <= pos["y"] < size[1]-3):
                    return None
                segment.append(dict(frame=f, camera_index=i, x=pos["x"], y=pos["y"],
                                    kind="physics_jump" if track[f] else "physics_gap",
                                    rally_id=membership[f]))
            return segment

        for left, obs in track.items():
            if left > end or left+MAX_GAP <= start or not track.get(left-1) or not track.get(left-2):
                continue
            rid = membership.get(left)
            if rid is None or left in guarded or (left, i) in manual:
                continue
            if obs:
                a, b = track[left-2], track[left-1]
                predicted = {k: 2*b[k]-a[k] for k in ("x","y")}
                if distance(obs, predicted) < JUMP/2:
                    continue
            elif not any(track.get(f) for f in range(left+1,left+MAX_GAP+1)):
                continue
            right = left
            while right <= left+MAX_GAP and membership.get(right) == rid and right not in guarded:
                data = independent(right)
                if not data or (right,i) in manual:
                    break
                current = track[right]
                if current and distance(current, data[1]) <= JUMP:
                    break
                right += 1
            if not left < right <= left+MAX_GAP:
                continue
            window = range(left-SIDE, right+SIDE)
            if any(membership.get(f) != rid or f in guarded for f in window):
                continue
            if any((f,i) in manual for f in range(left,right)):
                continue
            if not track.get(right) or not all(track.get(f) for f in range(left-SIDE,left)):
                continue
            if not all(track.get(f) for f in range(right,right+SIDE)):
                continue
            segment = validate(left,right)
            if segment:
                for f in range(left,right):
                    _, _, peers = independent(f)
                    for peer in peers:
                        blocked.add((f,peer["camera_index"]))
                actions.extend(a for a in segment if start <= a["frame"] <= end)
                blocked.update((f,i) for f in range(left,right))
    return actions, blocked


def hit_distractors(grid, cameras, membership, locked, start, end):
    """Only snap bounded, stationary false tracks. Never fit across an impact."""
    rows = {r["frame"]: {c["camera_index"]: c for c in r["cameras"]} for r in grid}
    result = []

    def error(cell):
        if not cell or cell["review_projection_kind"] != "inside":
            return None
        if not cell["review_observed_2d"] or not cell["review_projected_2d"]:
            return None
        return cell["review_error_px"]

    def normal(f, index):
        value = error(rows.get(f, {}).get(index))
        return value is not None and value <= 25

    def support(f, index, tolerance):
        peers = []
        for j, cell in rows[f].items():
            if j == index or (f,j) in locked or cell["review_manual_protected"]:
                continue
            value = error(cell)
            if value is not None and value <= tolerance:
                peers.append(dict(camera_index=j, **cell["review_observed_2d"]))
        return len(peers) >= 2 and _stable_support_geometry(cameras, peers)

    for left, cells in rows.items():
        rid = membership.get(left)
        if rid is None or left > end or left+MAX_GAP <= start:
            continue
        for i, cell in cells.items():
            if (error(cell) or 0) < 300 or not normal(left-1,i) or not normal(left-2,i):
                continue
            right = left
            while right-left <= MAX_GAP and (error(rows.get(right,{}).get(i)) or 0) >= 300:
                right += 1
            if not 2 <= right-left <= MAX_GAP or not normal(right,i) or not normal(right+1,i):
                continue
            if any(membership.get(f) != rid for f in range(left-2,right+2)):
                continue
            run = range(left,right)
            if not any(rows[f][i]["review_hit_guard"] for f in run):
                continue
            if any((f,i) in locked or rows[f][i]["review_manual_protected"] for f in run):
                continue
            origin = cell["review_observed_2d"]
            if any(distance(origin,rows[f][i]["review_observed_2d"]) > 20 for f in run):
                continue
            if any(distance(origin,rows[f][i]["review_observed_2d"]) < 200 for f in (left-1,right)):
                continue
            # Require strong independent evidence throughout, allowing one blurred frame.
            weak = [f for f in run if not support(f,i,20)]
            if len(weak) > 1 or (weak and (len(run) < 3 or not support(weak[0],i,40))):
                continue
            for f in run:
                if start <= f <= end:
                    pos = rows[f][i]["review_projected_2d"]
                    result.append(dict(frame=f,camera_index=i,x=pos["x"],y=pos["y"],
                                       kind="hit_distractor",rally_id=rid))
    return result


def combined_with_physics(grid, cameras, membership, locked, start, end, fps):
    actions, blocked = physics_actions(grid, cameras, membership, locked, start, end, fps)
    snaps = hit_distractors(grid, cameras, membership, locked, start, end)
    keys = {(a["frame"],a["camera_index"]) for a in actions}
    for item in snaps:
        key = (item["frame"],item["camera_index"])
        if key not in keys:
            actions.append(item)
            blocked.add(key)
    existing = combined_points(grid, cameras, membership, blocked, start, end)
    return actions + existing
