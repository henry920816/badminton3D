"""把舊資料集的 3、4 號換成直線版相機參數，並把資料庫裡的 2D 座標換算到影片畫面。

2026-12-09 之前建立的資料集，3、4 號存的是舊參數、2D 標註是原始座標。新建的資料集會自動換算，
舊資料集用這個工具處理一次。說明見 docs/相機參數與2D標註座標換算_20261209.md。

    docker compose exec backend python -m app.apply_label_frame              列出各資料集狀態
    docker compose exec backend python -m app.apply_label_frame 12 15 --apply 換算資料集 12、15

會改的東西 (只動 default_cameras 裡有 labelframe 的鏡頭，也就是 3、4 號)：
- 資料集的相機參數：內外參換成預設值，加上 labelFrame
- ball_positions_2d、2D 修正、2D 修復紀錄裡看得見的點：原始座標 → 影片畫面座標
- 重傳過的 2D CSV 的資料庫指紋 (匯出時用來檢查版本)

2D 修正會當成跟原始標註同一個座標系換算。如果修正是在別的畫面上點的，換算後會偏，要另外處理。
改之前請先備份資料庫 (pg_dump)。已換算過的鏡頭會自動跳過，不會重複換算。
"""

from __future__ import annotations

import argparse
import copy
import sys
import tempfile
from pathlib import Path

from .dataset_cameras import load_cameras
from .dataset_originals import _write_index, rows_fingerprint, source_dir, source_records
from .dataset_upload import BALL_2D_FILENAME_PATTERN, default_manifest
from .db import SessionLocal
from .label_frame import convert_rows
from .models import BallPosition2D, BallPosition2DCorrection, Match, TrajectoryRepairHistory


def default_label_cameras(fps: float) -> dict[int, dict]:
    cameras = load_cameras(Path(tempfile.mkdtemp(prefix='label-frame-')), default_manifest('0' * 32), {}, fps)
    return {camera['index']: camera for camera in cameras if camera['projection'].get('labelFrame')}


def pending_cameras(match: Match, defaults: dict[int, dict]) -> list[int]:
    return sorted(
        int(camera['index']) for camera in match.cameras or []
        if isinstance(camera, dict) and camera.get('index') in defaults
        and not (camera.get('projection') or {}).get('labelFrame')
    )


def _convert_table(db, model, match_id, camera, index):
    rows = db.query(model).filter(model.match_id == match_id, model.camera_index == index,
                                  model.visibility == 1).all()
    converted = convert_rows(camera, [{'frame': r.frame, 'visibility': r.visibility, 'x': r.x, 'y': r.y}
                                      for r in rows], to='display')
    for row, value in zip(rows, converted):
        row.x, row.y = value['x'], value['y']
    return len(rows)


def _convert_history(db, match_id, cameras):
    count = 0
    for history in db.query(TrajectoryRepairHistory).filter(TrajectoryRepairHistory.match_id == match_id):
        for field in ('original_2d', 'repaired_2d'):
            points = copy.deepcopy(getattr(history, field) or [])
            changed = False
            for point in points:
                index = point.get('camera_index')
                if index not in cameras or not int(point.get('visibility', 1)) or point.get('existed') is False:
                    continue
                if 'x' not in point or 'y' not in point:
                    continue
                value, = convert_rows(cameras[index], [{'frame': point.get('frame', history.frame),
                                                        'visibility': 1, 'x': point['x'], 'y': point['y']}],
                                      to='display')
                point['x'], point['y'] = value['x'], value['y']
                changed = True
                count += 1
            if changed:
                setattr(history, field, points)
    return count


def _refresh_fingerprints(db, match_id, indices) -> int:
    """重傳過的 2D CSV 有資料庫指紋；換算後重新計算，否則匯出會判定版本不一致。"""
    records = source_records(match_id)
    if not records:
        return 0
    count = 0
    for item in records:
        name = BALL_2D_FILENAME_PATTERN.fullmatch(Path(item.get('relative_path', '')).name)
        if not item.get('db_rows_sha256') or name is None or int(name['camera']) not in indices:
            continue
        camera, start, end = int(name['camera']), int(name['start']), int(name['end'])
        rows = [{'frame': r.frame, 'visibility': r.visibility, 'x': r.x, 'y': r.y}
                for r in db.query(BallPosition2D).filter(
                    BallPosition2D.match_id == match_id, BallPosition2D.camera_index == camera,
                    BallPosition2D.frame >= start, BallPosition2D.frame < end)]
        item['db_rows_sha256'] = rows_fingerprint(rows)
        count += 1
    if count:
        _write_index(source_dir(match_id), records)
    return count


def apply(db, match: Match) -> str:
    defaults = default_label_cameras(match.fps)
    indices = pending_cameras(match, defaults)
    if not indices:
        return '已換算過或沒有需要換算的鏡頭，跳過'
    has_repairs = db.query(TrajectoryRepairHistory.id).filter(
        TrajectoryRepairHistory.match_id == match.id, TrajectoryRepairHistory.source == 'manual_2d',
        TrajectoryRepairHistory.reverted_at.is_(None)).first() is not None
    fingerprinted = [item for item in source_records(match.id) or [] if item.get('db_rows_sha256')]
    if has_repairs and fingerprinted:
        raise RuntimeError('這個資料集同時有 2D 修復與重傳過的 2D CSV，無法自動重算指紋，請手動處理')

    cameras = copy.deepcopy(match.cameras)
    for camera in cameras:
        if isinstance(camera, dict) and camera.get('index') in indices:
            new = defaults[camera['index']]
            camera['position'], camera['target'] = new['position'], new['target']
            for key in ('intrinsic', 'extrinsic', 'labelFrame'):
                camera['projection'][key] = new['projection'][key]
            camera['projection']['useLensDistortion'] = True
    by_index = {camera['index']: camera for camera in cameras if isinstance(camera, dict)}

    report = []
    for index in indices:
        points = _convert_table(db, BallPosition2D, match.id, by_index[index], index)
        corrections = _convert_table(db, BallPosition2DCorrection, match.id, by_index[index], index)
        report.append(f'Cam {index}: 2D {points} 點、2D 修正 {corrections} 筆')
    history = _convert_history(db, match.id, {i: by_index[i] for i in indices})
    match.cameras = cameras
    db.flush()
    fingerprints = _refresh_fingerprints(db, match.id, set(indices))
    db.commit()
    return '；'.join(report) + f'；2D 修復紀錄 {history} 點；重算指紋 {fingerprints} 個檔'


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('match_ids', nargs='*', type=int, help='要換算的資料集 ID')
    parser.add_argument('--apply', action='store_true', help='真的寫入資料庫；不加只列出狀態')
    args = parser.parse_args(argv)

    db = SessionLocal()
    try:
        query = db.query(Match).order_by(Match.id)
        if args.match_ids:
            query = query.filter(Match.id.in_(args.match_ids))
        for match in query:
            defaults = default_label_cameras(match.fps)
            indices = pending_cameras(match, defaults)
            if not args.apply or not args.match_ids:
                state = ('需要換算：' + '、'.join(f'Cam {i}' for i in indices)) if indices else '不需要換算'
                print(f'[{match.id}] {match.title}：{state}')
                continue
            try:
                print(f'[{match.id}] {match.title}：{apply(db, match)}')
            except Exception as exc:
                db.rollback()
                print(f'[{match.id}] {match.title}：失敗，{exc}')
                return 1
        if args.apply and not args.match_ids:
            print('\n--apply 必須指定資料集 ID')
            return 2
    finally:
        db.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
