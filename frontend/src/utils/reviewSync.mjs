export function refreshRange(previous, key, start, end, tick) {
  const frame = Number(tick?.frame)
  if (previous?.key === key && tick?.seq === previous.seq + 1 &&
      Number.isInteger(frame) && frame >= start && frame <= end) {
    return [Math.max(start, frame - 2), Math.min(end, frame + 2)]
  }
  return [start, end]
}

export function replaceRange(previous, rows, first, last) {
  const fresh = new Map(rows.map(row => [Number(row.frame), row]))
  for (let f = first; f <= last; f++) {
    if (!fresh.has(f)) throw new Error('品質資料不完整，請重新掃描')
  }
  return previous.map(row => fresh.get(Number(row.frame)) ?? row)
}

export function purpleCounts(rows, cameras, start, end, mode, ranges, showMissing, isMissing) {
  let total = 0, visible = 0
  for (let frame = start; frame <= end; frame++) {
    const row = rows.get(frame)
    if (!row) continue
    for (const camera of cameras) {
      const cell = row.get(Number(camera.index))
      if (cell?.review_status !== 'manual_review' || (!showMissing && isMissing(cell))) continue
      total++
      if (mode === 'all' || (mode === 'peak' && ranges.get(cell)?.peak === frame)) visible++
    }
  }
  return { total, visible }
}
