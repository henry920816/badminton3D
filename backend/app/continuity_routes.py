from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from .continuity import continuity_points
from .physics_2d import combined_with_physics, PADDING
from .dataset_blue_cleanup import frame_chunks, rally_ranges, HISTORY_CHUNK
from .db import get_db
from .edit_history import add_history, make_batch, snapshot
from .models import BallPosition2DCorrection, Match, Rally
from .repair_geometry import cameras_by_index_for_match
from .review_repair_routes import _get_inputs

router = APIRouter()


def collect(db, match, rally_id, planner=continuity_points):
    rallies = db.query(Rally).filter(Rally.match_id == match.id).order_by(Rally.start_frame).all()
    selected = [r for r in rallies if rally_id is None or r.id == rally_id]
    if rally_id is not None and not selected:
        raise HTTPException(404, detail='找不到指定 Rally')
    cameras = cameras_by_index_for_match(match)
    actions = []
    for start, end in frame_chunks(rally_ranges(selected)):
        padding = PADDING if planner is combined_with_physics else 4
        lo, hi = max(0, start-padding), end+padding
        membership = {}
        for r in rallies:
            for f in range(max(lo, r.start_frame), min(hi, r.end_frame)+1):
                membership[f] = None if f in membership else r.id
        locked = {(r.frame, r.camera_index) for r in db.query(BallPosition2DCorrection).filter(
            BallPosition2DCorrection.match_id == match.id,
            BallPosition2DCorrection.frame >= lo, BallPosition2DCorrection.frame <= hi)}
        grid = _get_inputs(db, match, lo, hi)
        options = {"fps": match.fps} if planner is combined_with_physics else {}
        actions.extend(planner(grid, cameras, membership, locked, start, end, **options))
    return sorted(actions, key=lambda a: (a['frame'], a['camera_index']))


@router.post('/matches/{match_id}/traj2d/continuity')
def repair_continuity(match_id: int, apply: bool = False, rally_id: int | None = None,
                      db: Session = Depends(get_db)):
    try:
        query = db.query(Match).filter(Match.id == match_id)
        match = (query.with_for_update() if apply else query).first()
        if match is None:
            raise HTTPException(404, detail='找不到資料集')
        actions = collect(db, match, rally_id)
        gaps = sum(a['kind'] == 'gap' for a in actions)
        result = dict(preview=not apply, gaps=gaps, jumps=len(actions)-gaps,
                      frames=len({a['frame'] for a in actions}),
                      rallies=len({a['rally_id'] for a in actions}), samples=actions[:100])
        if not apply or not actions:
            db.rollback()
            return result
        write_actions(db, match_id, actions, '2D 不連貫修正')
        db.commit()
        return result
    except Exception:
        db.rollback()
        raise



def write_actions(db, match_id, actions, label):
    batch = make_batch(db, match_id)
    for offset in range(0, len(actions), HISTORY_CHUNK):
        before, after = [], []
        for a in actions[offset:offset+HISTORY_CHUNK]:
            frame, index = a['frame'], a['camera_index']
            value = dict(frame=frame, camera_index=index, visibility=a.get("visibility", 1), x=a['x'], y=a['y'])
            before.append(snapshot(None, index, frame))
            after.append(dict(**value, existed=True))
            db.add(BallPosition2DCorrection(match_id=match_id, **value,
                   created_at=datetime.utcnow(), updated_at=datetime.utcnow()))
        add_history(db, match_id, after[-1]['frame'], before, after, batch,
                    label, source='auto_2d_overlay')
        db.flush()


@router.post('/matches/{match_id}/traj2d/repair-once')
def repair_once(match_id: int, rally_id: int | None = None, db: Session = Depends(get_db)):
    try:
        match = db.query(Match).filter(Match.id == match_id).with_for_update().first()
        if match is None:
            raise HTTPException(404, detail='找不到資料集')
        actions = collect(db, match, rally_id, combined_with_physics)
        if actions:
            write_actions(db, match_id, actions, '一鍵修正')
            db.commit()
        else:
            db.rollback()
        return dict(hit_distractors=sum(a.get("kind") == "hit_distractor" for a in actions),
                    physics_gaps=sum(a.get("kind") == "physics_gap" for a in actions),
                    physics_jumps=sum(a.get("kind") == "physics_jump" for a in actions),
                    aligned=sum(a.get("visibility", 1) and not a.get("kind") for a in actions),
                    hidden=sum(not a.get("visibility", 1) for a in actions),
                    continuity=sum(a.get("kind") in ("gap", "jump") for a in actions),
                    points=len(actions), frames=len({a['frame'] for a in actions}),
                    rallies=len({a['rally_id'] for a in actions}))
    except Exception:
        db.rollback()
        raise


@router.post('/matches/{match_id}/traj2d/align-frame')
def align_frame(match_id: int, frame: int, camera_index: int | None = None,
                db: Session = Depends(get_db)):
    try:
        match = db.query(Match).filter(Match.id == match_id).with_for_update().first()
        if match is None:
            raise HTTPException(404, detail='找不到資料集')
        if frame < 0 or frame > match.duration_frame:
            raise HTTPException(400, detail='影格超出範圍')
        existing = {r.camera_index: r for r in db.query(BallPosition2DCorrection).filter(
            BallPosition2DCorrection.match_id == match_id,
            BallPosition2DCorrection.frame == frame).with_for_update()}
        cells = _get_inputs(db, match, frame, frame)[0]['cameras']
        before, after = [], []
        for cell in cells:
            index = cell['camera_index']
            old = existing.get(index)
            if camera_index is not None and camera_index != index:
                continue
            if old is not None and (camera_index is None or old.visibility <= 0):
                continue
            if (cell['review_projection_kind'] != 'inside' or not cell['review_observed_2d']
                    or not cell['review_projected_2d'] or not cell['review_error_px']):
                continue
            point = cell['review_projected_2d']
            before.append(snapshot(old, index, frame))
            if old is None:
                old = BallPosition2DCorrection(match_id=match_id, frame=frame,
                    camera_index=index, created_at=datetime.utcnow())
                db.add(old)
            old.visibility, old.x, old.y = 1, point['x'], point['y']
            old.updated_at = datetime.utcnow()
            after.append(snapshot(old, index, frame))
        if after:
            add_history(db, match_id, frame, before, after, make_batch(db, match_id), '2D 對齊紅點')
            db.commit()
        else:
            db.rollback()
        return dict(frame=frame, points=len(after))
    except Exception:
        db.rollback()
        raise
