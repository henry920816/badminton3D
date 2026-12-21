export function flightsFor(hits, rally) {
  if (!rally) return [];
  const frames = [...new Set(hits.map(hit => hit.new_hit_frame ?? hit.hit_frame)
    .filter(f => Number.isInteger(f) && f >= rally.start_frame && f <= rally.end_frame))].sort((a,b) => a-b);
  return frames.slice(1).map((endFrame, i) => ({startFrame: frames[i], endFrame}));
}

export function flightAt(flights, frame) {
  return flights.findIndex((f,i) => frame >= f.startFrame &&
    (frame < f.endFrame || (i === flights.length - 1 && frame === f.endFrame)));
}

export function previewRisk(range, flights, metrics) {
  if (!range) return '';
  if (flights.slice(1).some(f => f.startFrame > range.startFrame && f.startFrame < range.endFrame))
    return '範圍內有擊球，建議選單拍再預覽。';
  if (metrics && metrics.filled_frames > (range.endFrame-range.startFrame+1)/2)
    return '超過一半影格靠推算，請先對照影片確認綠線。';
  return '';
}
