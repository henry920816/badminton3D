"""每個 rally 的 2D 檢查完成狀態。

標記完成存在 rally_2d_reviews，一個 rally 最多一筆；刪掉就是重新開啟。
"""

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .db import get_db
from .models import Match, Rally, RallyReview


router = APIRouter()


def _require_match(db: Session, match_id: int) -> Match:
    match = db.get(Match, match_id)
    if match is None:
        raise HTTPException(status_code=404, detail="match not found")
    return match


def _require_rally(db: Session, match_id: int, rally_id: int) -> Rally:
    _require_match(db, match_id)
    rally = db.get(Rally, rally_id)
    if rally is None or rally.match_id != match_id:
        raise HTTPException(status_code=404, detail="rally not found")
    return rally


def _review_dict(review: RallyReview) -> dict:
    return {
        "rally_id": review.rally_id,
        "remaining_frames": review.remaining_frames,
        "threshold_px": review.threshold_px,
        "completed_at": review.completed_at.isoformat() if review.completed_at else None,
    }


class RallyReviewPayload(BaseModel):
    remaining_frames: int = Field(ge=0)
    threshold_px: float = Field(gt=0, allow_inf_nan=False)


@router.get("/matches/{match_id}/rally-reviews")
def list_rally_reviews(match_id: int, db: Session = Depends(get_db)):
    """列出這場比賽已標記完成的 rally。"""
    _require_match(db, match_id)

    reviews = (
        db.query(RallyReview)
        .filter(RallyReview.match_id == match_id)
        .order_by(RallyReview.rally_id)
        .all()
    )
    return {"reviews": [_review_dict(review) for review in reviews]}


@router.put("/matches/{match_id}/rallies/{rally_id}/review")
def save_rally_review(
    match_id: int,
    rally_id: int,
    payload: RallyReviewPayload,
    db: Session = Depends(get_db),
):
    """標記完成；已經標記過就覆寫並更新完成時間。"""
    _require_rally(db, match_id, rally_id)

    review = db.get(RallyReview, rally_id)
    if review is None:
        review = RallyReview(rally_id=rally_id, match_id=match_id)
        db.add(review)

    review.remaining_frames = payload.remaining_frames
    review.threshold_px = float(payload.threshold_px)
    review.completed_at = datetime.utcnow()

    db.commit()
    db.refresh(review)

    return _review_dict(review)


@router.delete("/matches/{match_id}/rallies/{rally_id}/review")
def delete_rally_review(
    match_id: int,
    rally_id: int,
    db: Session = Depends(get_db),
):
    """撤銷完成。本來就沒標記時 deleted 為 false，不算錯誤。"""
    _require_rally(db, match_id, rally_id)

    review = db.get(RallyReview, rally_id)
    if review is None:
        return {"rally_id": rally_id, "deleted": False}

    db.delete(review)
    db.commit()

    return {"rally_id": rally_id, "deleted": True}
