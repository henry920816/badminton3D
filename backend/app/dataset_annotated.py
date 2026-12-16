"""算出「標註後」的 2D、3D 球資料，以及和上傳原檔相比改了哪些格子。

2D：修正表（2D 修正）加上直接寫進 ball_positions_2d 的「2D 修復」。
3D：上傳的 ball／mask npy 疊上目前的 ball_traj，也就是 3D 畫面上的軌跡。
"""

from __future__ import annotations

import csv
import io
import math
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

import numpy as np
from fastapi import HTTPException

from .dataset_originals import safe_path
from .label_frame import LabelFrameError, convert_rows
from .models import BallPosition2D, BallPosition2DCorrection, BallTraj, TrajectoryRepairHistory

REPAIR_SOURCE = 'manual_2d'  # legacy_traj_repairs 的「2D 修復」
SAME_PX = 1e-6
SAME_M = 1e-6

CHANGE_COLUMNS = ['Type', 'Rally', 'Score', 'Camera', 'Frame', 'Source',
                  'OldVisible', 'OldX', 'OldY', 'OldZ',
                  'NewVisible', 'NewX', 'NewY', 'NewZ', 'Note', 'Modified']


# -----------------------------------------------------------------------------
# 2D
# -----------------------------------------------------------------------------

@dataclass
class Label2D:
    visibility: int
    x: float
    y: float


@dataclass
class Change2D(Label2D):
    before: Label2D | None  # 上傳時的值；None 代表原本沒有這一格
    source: str


def _label(row):
    return Label2D(int(row.visibility), float(row.x), float(row.y))


def _same_label(first, second):
    if first is None or second is None:
        return first is second
    if first.visibility != second.visibility:
        return False
    # 看不見時座標沒有意義
    return not first.visibility or (abs(first.x - second.x) <= SAME_PX and
                                    abs(first.y - second.y) <= SAME_PX)


def _database_labels(db, match_id, keys):
    frames = sorted({frame for _, frame in keys})
    labels = {}
    for offset in range(0, len(frames), 400):
        for row in db.query(BallPosition2D).filter(
            BallPosition2D.match_id == match_id,
            BallPosition2D.frame.in_(frames[offset:offset + 400]),
        ):
            key = int(row.camera_index), int(row.frame)
            if key in keys:
                labels[key] = _label(row)
    return labels


def repaired_2d_labels(db, match_id):
    """仍然有效的 2D 修復：{(camera, frame): Change2D}，before 是第一次修復前的值。"""
    repairs = {}
    for history in db.query(TrajectoryRepairHistory).filter(
        TrajectoryRepairHistory.match_id == match_id,
        TrajectoryRepairHistory.source == REPAIR_SOURCE,
        TrajectoryRepairHistory.reverted_at.is_(None),
    ).order_by(TrajectoryRepairHistory.id):
        originals = {int(point['camera_index']): point for point in history.original_2d or []}
        for point in history.repaired_2d or []:
            camera = int(point['camera_index'])
            key = camera, int(point.get('frame', history.frame))
            if key in repairs:
                before = repairs[key].before
            else:
                old = originals.get(camera) or {}
                before = (Label2D(int(old['visibility']), float(old['x']), float(old['y']))
                          if old.get('existed') else None)
            repairs[key] = Change2D(int(point['visibility']), float(point['x']), float(point['y']),
                                    before, '2D 修復')
    current = _database_labels(db, match_id, repairs)
    # 之後又重傳過 CSV 的格子，資料庫已經不是修復的值，不算修復。
    return {key: change for key, change in repairs.items()
            if _same_label(current.get(key), Label2D(change.visibility, change.x, change.y))}


def changed_2d_labels(db, match_id, repairs):
    """和上傳時不同的 2D 標註：{(camera, frame): Change2D}。修正蓋過修復。"""
    changes = dict(repairs)
    corrections = {(int(row.camera_index), int(row.frame)): _label(row)
                   for row in db.query(BallPosition2DCorrection).filter(
                       BallPosition2DCorrection.match_id == match_id)}
    database = _database_labels(db, match_id, corrections)
    for key, label in corrections.items():
        before = repairs[key].before if key in repairs else database.get(key)
        changes[key] = Change2D(label.visibility, label.x, label.y, before, '2D 修正')
    return {key: change for key, change in changes.items()
            if not _same_label(change.before, Label2D(change.visibility, change.x, change.y))}


def changes_in_label_frame(cameras_by_index, changes):
    """資料庫存系統畫面座標；匯出前把改前、改後都換算回 2D 標註座標 (見 label_frame.py)。"""
    def convert(camera, frame, label):
        if label is None:
            return None
        row, = convert_rows(cameras_by_index.get(camera), [{
            'frame': frame, 'visibility': label.visibility, 'x': label.x, 'y': label.y,
        }], to='label')
        return Label2D(label.visibility, row['x'], row['y'])

    result = {}
    for (camera, frame), change in changes.items():
        try:
            after = convert(camera, frame, change)
            before = convert(camera, frame, change.before)
        except LabelFrameError as exc:
            raise HTTPException(409, detail=f'{exc}，請把這一格的 2D 修正移到畫面內再匯出') from exc
        result[camera, frame] = Change2D(after.visibility, after.x, after.y, before, change.source)
    return result


# -----------------------------------------------------------------------------
# 3D
# -----------------------------------------------------------------------------

@dataclass
class Change3D:
    frame: int
    rally: object | None
    before: tuple | None
    after: tuple


def _npy_bytes(array):
    buffer = io.BytesIO()
    np.save(buffer, array)
    return buffer.getvalue()


def _load_npy(path):
    if path is None:
        return None
    try:
        return np.load(path, allow_pickle=False)
    except (ValueError, OSError):
        return None


def _load_ball_and_mask(ball_path, mask_path):
    """讀一個 rally 的 3D；格式不對的檔案匯入時本來就會略過，這裡當成沒有點。"""
    ball = _load_npy(ball_path)
    if ball is None or ball.ndim != 2 or ball.shape[1] != 3:
        ball = np.zeros((0, 3), dtype=np.float64)
    mask = _load_npy(mask_path)
    if mask is None or mask.ndim != 1 or len(mask) != len(ball):
        mask = np.zeros(len(ball), dtype=np.int64)
    return ball, mask


def _resized(array, length, dtype):
    result = np.zeros((length, *array.shape[1:]), dtype=dtype)
    result[:len(array)] = array
    return result


def annotated_3d(db, match_id, rallies, ball_files, mask_files):
    """把目前的 ball_traj 疊到上傳的 npy。

    ball_files、mask_files 是 [(相對路徑, 檔案路徑)]。回傳
    ({(類別, 相對路徑): 新內容}, [Change3D])；沒改過的 rally 不在裡面，直接用原檔。
    """
    points = defaultdict(list)
    for row in db.query(BallTraj).filter(BallTraj.match_id == match_id).order_by(BallTraj.id):
        points[int(row.frame)].append((float(row.x), float(row.y), float(row.z)))

    balls = {Path(rel).stem.lower(): (rel, path) for rel, path in ball_files}
    masks = {Path(rel).stem.lower(): (rel, path) for rel, path in mask_files}
    ball_folder = PurePosixPath(ball_files[0][0]).parent if ball_files else PurePosixPath('.')
    mask_folder = PurePosixPath(mask_files[0][0]).parent if mask_files else PurePosixPath('.')

    score_counts = defaultdict(int)
    for rally in rallies:
        score_counts[(rally.score_label or '').lower()] += 1

    files, changes, used = {}, [], set()
    for rally in sorted(rallies, key=lambda item: item.start_frame):
        start, end = int(rally.start_frame), int(rally.end_frame)
        score = rally.score_label or f'rally_{rally.rally_index}'
        ball_rel, ball_path = balls.get(score.lower(), (None, None))
        mask_rel, mask_path = masks.get(score.lower(), (None, None))
        ball, mask = _load_ball_and_mask(ball_path, mask_path)

        edits = {}
        for index in range(max(len(ball), end - start + 1)):
            frame = start + index
            candidates = points.get(frame)
            if not candidates:
                continue
            uploaded = None
            if index < len(ball) and mask[index] == 1 and np.isfinite(ball[index]).all():
                uploaded = tuple(float(value) for value in ball[index])
            # 檔案可以比 rally 長；尾端沒有球的列可能已經是下一個 rally 的 frame。
            if uploaded is None and frame > end:
                continue
            used.add(frame)
            if uploaded is not None and any(math.dist(uploaded, point) <= SAME_M for point in candidates):
                continue
            edits[index] = candidates[0]
            changes.append(Change3D(frame, rally, uploaded, candidates[0]))
        if not edits:
            continue

        if score_counts[(rally.score_label or '').lower()] > 1 and rally.score_label:
            raise HTTPException(409, detail=(
                f'有不只一個 Rally 的 Score 是 {score}，它們共用同一個 3D 檔名，'
                '無法分別匯出標註後的 3D。請先修正 RallySeg.csv 的 Score 再重新匯入。'))
        length = max(len(ball), max(edits) + 1) if len(ball) else end - start + 1
        new_ball = _resized(ball, length, ball.dtype if np.issubdtype(ball.dtype, np.floating) else np.float64)
        new_mask = _resized(mask, length, mask.dtype)
        for index, point in edits.items():
            new_ball[index] = point
            new_mask[index] = 1
        ball_rel = ball_rel or safe_path((ball_folder / f'{score}.npy').as_posix())
        mask_rel = mask_rel or safe_path((mask_folder / f'{score}.npy').as_posix())
        files['ball', ball_rel] = _npy_bytes(new_ball)
        files['ball-mask', mask_rel] = _npy_bytes(new_mask)

    for frame in sorted(points.keys() - used):
        changes.append(Change3D(frame, None, None, points[frame][0]))
    changes.sort(key=lambda change: change.frame)
    return files, changes


# -----------------------------------------------------------------------------
# changed_frames.csv
# -----------------------------------------------------------------------------

def _number(value):
    return format(float(value), '.9g')


def _rally_columns(rally):
    return {'Rally': rally.rally_index if rally else '', 'Score': rally.score_label if rally else ''}


def _label_columns(prefix, label):
    if label is None:
        return {f'{prefix}Visible': ''}
    if not label.visibility:
        return {f'{prefix}Visible': 0}
    return {f'{prefix}Visible': label.visibility,
            f'{prefix}X': _number(label.x), f'{prefix}Y': _number(label.y)}


def _point_columns(prefix, point):
    if point is None:
        return {f'{prefix}Visible': 0}
    return {f'{prefix}Visible': 1,
            **{f'{prefix}{axis}': _number(value) for axis, value in zip('XYZ', point)}}


def changed_frames_csv(rallies, changes_2d, changes_3d):
    output = io.StringIO(newline='')
    writer = csv.DictWriter(output, fieldnames=CHANGE_COLUMNS, restval='', lineterminator='\r\n')
    writer.writeheader()
    for (camera, frame), change in sorted(changes_2d.items(), key=lambda item: (item[0][1], item[0][0])):
        rally = next((r for r in rallies if r.start_frame <= frame <= r.end_frame), None)
        writer.writerow({'Type': '2D', **_rally_columns(rally), 'Camera': camera, 'Frame': frame,
                         'Source': change.source, 'Modified': 1,
                         **_label_columns('Old', change.before), **_label_columns('New', change)})
    for change in changes_3d:
        writer.writerow({'Type': '3D', **_rally_columns(change.rally), 'Frame': change.frame,
                         'Source': '3D 補點' if change.before is None else '3D 修改', 'Modified': 1,
                         **_point_columns('Old', change.before), **_point_columns('New', change.after),
                         'Note': '' if change.rally else '不在任何 Rally 範圍內，未寫入 npy'})
    # 加 BOM，Excel 才不會把中文開成亂碼
    return output.getvalue().encode('utf-8-sig')
