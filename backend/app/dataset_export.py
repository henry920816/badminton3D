"""匯出與匯入相同的來源檔案格式；2D、3D 可選原始或標註後的版本。"""

from __future__ import annotations

import csv
import io
import tempfile
import zipfile
from collections import defaultdict
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.background import BackgroundTasks
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from .dataset_annotated import (
    annotated_3d, changed_2d_labels, changed_frames_csv, changes_in_label_frame,
    repaired_2d_labels,
)
from .dataset_originals import checked_original_file, source_records, rows_fingerprint
from .dataset_upload import BALL_2D_FILENAME_PATTERN, CATEGORY_NAMES
from .db import get_db
from .models import BallPosition2D, BallTraj, Match, Rally
from .repair_geometry import cameras_by_index_for_match

router = APIRouter()

ORIGINAL, ANNOTATED = 'original', 'annotated'
# 可選版本的資料 → 對應的上傳類別；3D 補點會改到 mask，所以兩個一起匯出。
VERSIONED = {'ball-2d': ('ball-2d',), 'ball-3d': ('ball', 'ball-mask')}
PLAIN_CATEGORIES = ('cameras', 'rally-data', 'human-racket')


def _coordinate(number):
    return format(float(number), '.15g')


def _csv_with_2d_corrections(raw, relative_path, changes):
    """維持來源的欄位名稱與排列；沒有變更的 CSV 完全不重寫。"""
    parts = BALL_2D_FILENAME_PATTERN.fullmatch(Path(relative_path).name)
    if parts is None:
        raise HTTPException(409, detail=f'原始 2D 檔名無法辨認：{relative_path}')
    camera, start, end = (int(parts[k]) for k in ('camera', 'start', 'end'))
    patch = {frame: correction for (cam, frame), correction in changes.items()
             if cam == camera and start <= frame < end}
    if not patch:
        return raw

    encoding = 'utf-8-sig' if raw.startswith(b'\xef\xbb\xbf') else 'utf-8'
    try:
        text = raw.decode(encoding)
        newline = '\r\n' if '\r\n' in text else ('\r' if '\r' in text else '\n')
        reader = csv.DictReader(io.StringIO(text, newline=''))
        columns = reader.fieldnames or []
        required = {'Frame', 'Visibility', 'X', 'Y'}
        if not required.issubset(columns):
            raise ValueError('缺少 Frame、Visibility、X、Y')
        rows = list(reader)
    except (UnicodeDecodeError, csv.Error, ValueError) as exc:
        raise HTTPException(409, detail=f'{relative_path} 原始 CSV 解析失敗：{exc}') from exc

    seen = set()
    for row in rows:
        try:
            frame = start + int(float(row['Frame']))
        except (TypeError, ValueError) as exc:
            raise HTTPException(409, detail=f'{relative_path} 的 Frame 欄位格式不正確') from exc
        if frame not in patch:
            continue
        point = patch[frame]
        row['Visibility'] = str(int(point.visibility))
        row['X'] = _coordinate(point.x) if point.visibility else '0'
        row['Y'] = _coordinate(point.y) if point.visibility else '0'
        seen.add(frame)

    # 允許人工補上來源 CSV 中原本沒有的一幀；格式仍沿用原始欄位。
    for frame in sorted(patch.keys() - seen):
        point = patch[frame]
        row = dict.fromkeys(columns, '')
        row.update({
            'Frame': str(frame - start),
            'Visibility': str(int(point.visibility)),
            'X': _coordinate(point.x) if point.visibility else '0',
            'Y': _coordinate(point.y) if point.visibility else '0',
        })
        rows.append(row)

    output = io.StringIO(newline='')
    writer = csv.DictWriter(output, fieldnames=columns, lineterminator=newline,
                            extrasaction='ignore')
    writer.writeheader()
    writer.writerows(rows)
    return output.getvalue().encode(encoding)


def _parse_selection(categories):
    """'ball-2d:original,ball-3d:annotated,cameras' → ({'ball-2d': {...}, 'ball-3d': {...}}, [...])"""
    versions = {name: set() for name in VERSIONED}
    plain = []
    items = [item.strip() for item in categories.split(',')]
    for item in items:
        name, _, version = item.partition(':')
        if name in VERSIONED and version in (ORIGINAL, ANNOTATED):
            versions[name].add(version)
        elif item in PLAIN_CATEGORIES:
            plain.append(item)
        else:
            raise HTTPException(400, detail='匯出類別無效或重複')
    if len(items) != len(set(items)):
        raise HTTPException(400, detail='匯出類別無效或重複')
    return versions, plain


def _require_originals(match_id, selected):
    records = source_records(match_id)
    if records is None:
        raise HTTPException(409, detail=(
            '這份資料集是在保留原始檔功能推出前匯入的，伺服器沒有原始 CSV/NPY/PTH。'
            '請到 「管理資料集 → 更新資料集」 補傳需要匯出的原始檔，或重新匯入資料集；'
            '不能拿資料庫重新合成的內容冒充原始格式。'))
    grouped = defaultdict(list)
    for entry in records:
        grouped[entry['category']].append(entry)
    missing = [CATEGORY_NAMES[key] for key in selected if not grouped[key]]
    if missing:
        raise HTTPException(409, detail=(
            '找不到以下類別的上傳原檔：' + '、'.join(missing) +
            '。請在 「管理資料集 → 更新資料集」 補傳原始檔；未曾上傳的類別請取消勾選。'))
    return grouped


@router.get('/matches/{match_id}/dataset-export/sources')
def export_sources_status(match_id: int, db: Session = Depends(get_db)):
    if db.get(Match, match_id) is None:
        raise HTTPException(404, detail='找不到資料集')
    records = source_records(match_id)
    counts = {key: 0 for key in CATEGORY_NAMES}
    for entry in records or []:
        if entry.get('category') in counts:
            counts[entry['category']] += 1
    return {'has_originals': records is not None, 'counts': counts}


def _check_2d_source_version(db, match_id, item, repairs):
    """重傳過的 CSV 記有資料庫指紋；除了 2D 修復，資料庫不該和來源檔不同。"""
    expected = item.get('db_rows_sha256')
    if not expected:
        return
    rel = item['relative_path']
    match = BALL_2D_FILENAME_PATTERN.fullmatch(Path(rel).name)
    if match is None:
        raise HTTPException(409, detail=f'無法驗證來源版本：{rel}')
    camera, start, end = (int(match[k]) for k in ('camera', 'start', 'end'))
    rows = {int(row.frame): {'frame': row.frame, 'visibility': row.visibility, 'x': row.x, 'y': row.y}
            for row in db.query(BallPosition2D).filter(
                BallPosition2D.match_id == match_id,
                BallPosition2D.camera_index == camera,
                BallPosition2D.frame >= start,
                BallPosition2D.frame < end,
            )}
    if rows_fingerprint(rows.values()) == expected:
        return
    for (cam, frame), repair in repairs.items():
        if cam != camera or not start <= frame < end:
            continue
        if repair.before is None:
            rows.pop(frame, None)
        else:
            rows[frame] = {'frame': frame, 'visibility': repair.before.visibility,
                           'x': repair.before.x, 'y': repair.before.y}
    if rows_fingerprint(rows.values()) != expected:
        raise HTTPException(409, detail=(
            f'{rel} 的資料庫原始標註與來源 CSV 版本不一致，已停止匯出，'
            '請檢查 「管理資料集 → 更新資料集」 的重傳紀錄。'))


def _new_2d_files(changes, records, rallies, match_id):
    """人工在原本沒有 2D CSV 的相機補上球點，建立格式相同的新 CSV：{相對路徑: 內容}。

    已存在對應 CSV、卻有不屬於其影格範圍的修改，仍報錯避免重複配對。
    """
    covered = set()
    existing_pairs = set()
    raw_match_number = None
    source_prefix = ''
    for entry in records:
        rel = entry['relative_path']
        p = BALL_2D_FILENAME_PATTERN.fullmatch(Path(rel).name)
        if p is None:
            continue
        if raw_match_number is None:
            raw_match_number = p['match']
            marker = f'rally{p["rally"]}/view'
            cut = rel.lower().find(marker.lower())
            source_prefix = rel[:cut] if cut >= 0 else ''
        cam, start, end = (int(p[key]) for key in ('camera', 'start', 'end'))
        existing_pairs.add((int(p['rally']), cam))
        covered.update((c, frame) for c, frame in changes if c == cam and start <= frame < end)

    added = defaultdict(list)
    for camera, frame in sorted(set(changes) - covered):
        rally = next((r for r in rallies
                      if int(r.start_frame) <= frame < int(r.end_frame)), None)
        if rally is None or (int(rally.rally_index), camera) in existing_pairs:
            raise HTTPException(409, detail=(
                f'Cam {camera} Frame {frame} 的 2D 修正找不到適合的來源檔影格範圍。'
                '請在 「管理資料集 → 更新資料集」 補傳對應 CSV，避免匯出錯誤位置。'))
        added[(int(rally.rally_index), int(rally.start_frame),
               int(rally.end_frame), camera)].append(frame)

    files = {}
    for (rally_index, start, end, camera), frames in added.items():
        number = raw_match_number or str(match_id)
        name = (f'{source_prefix}rally{rally_index}/view{camera}/v3/'
                f'match{number}_{rally_index}_{start}_{end}_view{camera}_ball.csv')
        data = io.StringIO(newline='')
        writer = csv.writer(data, lineterminator='\n')
        writer.writerow(['Frame', 'Visibility', 'X', 'Y'])
        for frame in frames:
            point = changes[(camera, frame)]
            writer.writerow([frame - start, point.visibility,
                             _coordinate(point.x) if point.visibility else '0',
                             _coordinate(point.y) if point.visibility else '0'])
        files[name] = data.getvalue().encode('utf-8')
    return files


@router.get('/matches/{match_id}/dataset-export')
def export_dataset_categories(
    match_id: int,
    background_tasks: BackgroundTasks,
    categories: str = Query(..., min_length=1),
    db: Session = Depends(get_db),
):
    versions, plain = _parse_selection(categories)
    match = db.get(Match, match_id)
    if match is None:
        raise HTTPException(404, detail='找不到資料集')

    want_2d, want_3d = versions['ball-2d'], versions['ball-3d']
    required = list(plain)
    if want_2d:
        required.append('ball-2d')
    # 沒上傳過 3D、但在系統裡補出 3D 點的資料集，仍可匯出標註後的 3D。
    has_points = db.query(BallTraj.id).filter(BallTraj.match_id == match_id).first() is not None
    if ORIGINAL in want_3d or (want_3d and not has_points):
        required.append('ball')
    grouped = _require_originals(match_id, required)

    rallies = db.query(Rally).filter(Rally.match_id == match_id).all()
    # 先確認整份匯出需要的檔案都存在，避免下載出只有一半內容的 ZIP。
    sources = {}

    def source_files(category):
        if category not in sources:
            sources[category] = [(item['relative_path'], checked_original_file(match_id, item))
                                 for item in grouped[category]]
        return sources[category]

    # ZIP 內路徑 → 原始檔路徑，或改過的內容（bytes）
    contents = {}
    names = set()

    def add(zip_name, value):
        if zip_name.casefold() in names:
            raise HTTPException(409, detail=f'原始檔案重複：{zip_name}')
        names.add(zip_name.casefold())
        contents[zip_name] = value

    def add_version(version, category, replaced):
        """放入一個類別的全部原檔，replaced 裡有的改用新內容，多出來的也一併放入。"""
        for rel, path in source_files(category):
            add(f'{version}/{category}/{rel}', replaced.pop(rel, path))
        for rel, value in replaced.items():
            add(f'{version}/{category}/{rel}', value)

    changes_2d, changes_3d = {}, []
    for name, chosen in versions.items():
        if ORIGINAL in chosen:
            for category in VERSIONED[name]:
                add_version(ORIGINAL, category, {})
    if ANNOTATED in want_2d:
        repairs = repaired_2d_labels(db, match_id)
        for item in grouped['ball-2d']:
            _check_2d_source_version(db, match_id, item, repairs)
        # 匯出的檔案要跟原始檔同一個座標系
        changes_2d = changes_in_label_frame(cameras_by_index_for_match(match),
                                            changed_2d_labels(db, match_id, repairs))
        replaced = _new_2d_files(changes_2d, grouped['ball-2d'], rallies, match_id)
        for rel, path in source_files('ball-2d') if changes_2d else []:
            raw = path.read_bytes()
            modified = _csv_with_2d_corrections(raw, rel, changes_2d)
            if modified != raw:
                replaced[rel] = modified
        add_version(ANNOTATED, 'ball-2d', replaced)
    if ANNOTATED in want_3d:
        files, changes_3d = annotated_3d(db, match_id, rallies,
                                         source_files('ball'), source_files('ball-mask'))
        for category in VERSIONED['ball-3d']:
            add_version(ANNOTATED, category, {rel: data for (key, rel), data in files.items()
                                              if key == category})
    if ANNOTATED in want_2d:
        add('changed_frames_2D.csv', changed_frames_csv(rallies, changes_2d, []))
    if ANNOTATED in want_3d:
        add('changed_frames_3D.csv', changed_frames_csv(rallies, {}, changes_3d))

    # 其他原檔每個版本資料夾都放一份，解壓後任一個資料夾都能直接再上傳。
    for version in sorted(want_2d | want_3d) or [ORIGINAL]:
        for category in plain:
            add_version(version, category, {})

    file = tempfile.NamedTemporaryFile(prefix='badminton_export_', suffix='.zip', delete=False)
    filename = file.name
    file.close()
    try:
        with zipfile.ZipFile(filename, 'w', zipfile.ZIP_DEFLATED, compresslevel=5,
                             allowZip64=True) as archive:
            for zip_name, value in contents.items():
                if isinstance(value, bytes):
                    archive.writestr(zip_name, value)
                else:
                    archive.write(value, zip_name)
    except Exception:
        Path(filename).unlink(missing_ok=True)
        raise
    background_tasks.add_task(Path(filename).unlink, missing_ok=True)
    return FileResponse(filename, media_type='application/zip',
                        filename=f'badminton_dataset_{match_id}.zip',
                        background=background_tasks)

