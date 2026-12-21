// Group only adjacent visible frames of the same camera and issue type.
export function reviewPeaks(byFrame, start, end, showMissing, isMissing) {
  const peaks = new Map()
  const active = new Map()
  for (let frame = start; frame <= end; frame++) {
    const row = byFrame.get(frame)
    if (!row) continue
    for (const [index, cell] of row) {
      if (cell.review_status !== 'manual_review') continue
      const missing = isMissing(cell)
      if (missing && !showMissing) continue
      const kind = missing ? 'missing' : cell.review_issue_kind || 'position'
      const error = Number.isFinite(cell.review_error_px) ? cell.review_error_px : -1
      let range = active.get(index)
      if (!range || range.end + 1 !== frame || range.kind !== kind) {
        range = {start: frame, end: frame, peak: frame, max: error, kind}
        active.set(index, range)
      }
      range.end = frame
      if (error > range.max) {
        range.peak = frame
        range.max = error
      }
      peaks.set(cell, range)
    }
  }
  return peaks
}
