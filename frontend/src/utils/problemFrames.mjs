import {bandIndex} from './errorBands.mjs'

export function problemFrames(rows, cameras) {
  const result = []
  for (const [frame, row] of rows) {
    let worst = null
    for (const camera of cameras) {
      const index = Number(camera.index)
      const px = row.get(index)?.review_error_px
      if (bandIndex(px) >= 0 && (!worst || px > worst.px)) worst = {frame, index, px}
    }
    if (worst) result.push(worst)
  }
  return result.sort((a, b) => a.frame - b.frame)
}

export function neighbor(items, frame, direction) {
  if (!items.length) return null
  if (direction > 0) return items.find(p => p.frame > frame) || null
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].frame < frame) return items[i]
  }
  return null
}

export function canAlign(cell, single) {
  return Boolean(cell?.review_projection_kind === 'inside' && cell.review_observed_2d &&
    cell.review_projected_2d && cell.review_error_px > 0 && (single || !cell.review_manual_protected))
}

export async function findProblem(rallies, id, items, frame, direction, load, valid) {
  const ordered = [...rallies].sort((a,b) => a.start_frame - b.start_frame)
  const current = ordered.findIndex(r => r.id === id)
  if (current < 0) return null
  const local = neighbor(items, frame, direction)
  if (local) return {...local, rally: ordered[current]}
  for (let i = current + direction; i >= 0 && i < ordered.length; i += direction) {
    if (!valid()) return null
    const rally = ordered[i]
    const other = await load(rally)
    if (!valid()) return null
    const next = neighbor(other, frame, direction)
    if (next) return {...next, rally}
  }
  return null
}

export function frameMap(rows) {
  return new Map(rows.map(row => [Number(row.frame),
    new Map((row.cameras || []).map(cell => [Number(cell.camera_index), cell]))]))
}

export function selectionFor(target, fps) {
  const {frame, rally} = target
  return {playing:false, activeItem:{type:'rally',id:rally.id},
    selection:{inTime:rally.start_frame/fps, outTime:rally.end_frame/fps},
    currentFrame:frame, currentTime:frame/fps, selectedTrajFrames:[frame]}
}
