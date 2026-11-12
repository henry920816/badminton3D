"""匯出標註後的資料集 zip，格式同上傳格式。

2D 用「原始 + 修正」合併後的結果；3D 由前端依目前畫面的設定算好後送進來，
這裡只負責驗證、轉成 ball / ball-mask 的 npy，並附上 export_info.csv。
"""

import io
import zipfile
from datetime import datetime, timezone
from typing import Annotated

import numpy as np
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .ball2d_corrections import (
    _csv_text,
    _format_coordinate,
    _require_match,
    write_corrected_ball_2d,
)
from .db import get_db
from .models import Rally, RallyReview


router = APIRouter()

FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]

INFO_HEADER = [
    "Rally", "Score", "Start", "End", "Completed", "CompletedAt",
    "RemainingFrames", "ThresholdPx", "Points3D", "TrajectorySource",
    "SmoothingLevel", "ExtraViewLevel", "PhysicsModel", "Ball2DSource",
    "MatchNumber", "ExportedAt", "Note",
]

NO_SCORE_NOTE = "沒有 Score，無法產生 3D 檔，只匯出 2D"
DUPLICATE_SCORE_NOTE = "Score 重複，無法產生 3D 檔，只匯出 2D"


class ExportSettings(BaseModel):
    trajectory_source: str
    smoothing_level: int
    extra_view_level: int
    physics_model: bool
    ball_2d_source: str


class ExportRally(BaseModel):
    rally_id: int
    points: list[tuple[int, FiniteFloat, FiniteFloat, FiniteFloat]]


class AnnotatedExportPayload(BaseModel):
    match_number: int = Field(ge=0)
    settings: ExportSettings
    rallies: list[ExportRally]


def _invalid(detail: str) -> HTTPException:
    return HTTPException(status_code=422, detail=detail)


def _points_by_rally(
    payload: AnnotatedExportPayload,
    rallies: list[Rally],
) -> dict[int, list[tuple[int, float, float, float]]]:
    by_id = {rally.id: rally for rally in rallies}
    result: dict[int, list[tuple[int, float, float, float]]] = {}

    for item in payload.rallies:
        rally = by_id.get(item.rally_id)
        if rally is None:
            raise _invalid(f"rally {item.rally_id} 不屬於這場比賽")
        if item.rally_id in result:
            raise _invalid(f"rally {item.rally_id} 重複出現")

        seen: set[int] = set()
        for frame, _x, _y, _z in item.points:
            if not rally.start_frame <= frame <= rally.end_frame:
                raise _invalid(
                    f"rally {item.rally_id} 的 frame {frame} 超出範圍 "
                    f"{rally.start_frame}–{rally.end_frame}"
                )
            if frame in seen:
                raise _invalid(f"rally {item.rally_id} 的 frame {frame} 重複")
            seen.add(frame)

        result[item.rally_id] = item.points

    return result


def _npy_bytes(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    np.save(buffer, array, allow_pickle=False)
    return buffer.getvalue()


@router.post("/matches/{match_id}/export/annotated")
def export_annotated(
    match_id: int,
    payload: AnnotatedExportPayload,
    db: Session = Depends(get_db),
):
    """匯出 zip：ball-2d/（修正後 2D）、ball/、ball-mask/（畫面上的 3D）、export_info.csv。

    沒出現在 rallies 的 rally，mask 全為 0。score_label 是空字串的舊資料集
    沒辦法命名 npy，這種 rally 不寫 3D 檔，原因記在 export_info.csv 的 Note。
    """
    _require_match(db, match_id)

    rallies = (
        db.query(Rally)
        .filter(Rally.match_id == match_id)
        .order_by(Rally.start_frame)
        .all()
    )
    points_by_rally = _points_by_rally(payload, rallies)
    reviews = {
        review.rally_id: review
        for review in db.query(RallyReview).filter(RallyReview.match_id == match_id)
    }

    settings = payload.settings
    exported_at = datetime.now(timezone.utc).isoformat()
    info_rows = []
    seen_scores: set[str] = set()

    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zipped:
        write_corrected_ball_2d(
            zipped, db, match_id, payload.match_number, prefix="ball-2d/",
        )

        for rally in rallies:
            points = points_by_rally.get(rally.id, [])
            note = ""

            label_key = (rally.score_label or "").lower()
            if label_key in seen_scores:
                note = DUPLICATE_SCORE_NOTE
            elif rally.score_label:
                seen_scores.add(label_key)
                length = rally.end_frame - rally.start_frame + 1
                ball = np.zeros((length, 3), dtype=np.float64)
                mask = np.zeros(length, dtype=np.int64)
                for frame, x, y, z in points:
                    ball[frame - rally.start_frame] = (x, y, z)
                    mask[frame - rally.start_frame] = 1
                zipped.writestr(f"ball/{rally.score_label}.npy", _npy_bytes(ball))
                zipped.writestr(f"ball-mask/{rally.score_label}.npy", _npy_bytes(mask))
            else:
                note = NO_SCORE_NOTE

            review = reviews.get(rally.id)
            info_rows.append([
                rally.rally_index,
                rally.score_label or "",
                rally.start_frame,
                rally.end_frame,
                1 if review else 0,
                review.completed_at.isoformat() if review and review.completed_at else "",
                review.remaining_frames if review else "",
                _format_coordinate(review.threshold_px) if review else "",
                len(points),
                settings.trajectory_source,
                settings.smoothing_level,
                settings.extra_view_level,
                1 if settings.physics_model else 0,
                settings.ball_2d_source,
                payload.match_number,
                exported_at,
                note,
            ])

        zipped.writestr("export_info.csv", _csv_text(INFO_HEADER, info_rows))

    return Response(
        content=archive.getvalue(),
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="match{payload.match_number}_annotated.zip"'
            ),
        },
    )
