// 2D 標註的待修清單：標註一致（每格所有視角的重投影 RMS，見
// labelConsistency.js）超過使用者拉的門檻的格子，依時間排好，
// 修正模式照順序一格一格跳過去。純函式，沒有 React / store。


// 預設門檻同後端品質檢查的重投影門檻（QUALITY_REPROJECTION_THRESHOLD_PX）
export const DEFAULT_CONSISTENCY_THRESHOLD_PX = 12

// 門檻能拉的範圍，同標註一致軌道的固定刻度
export const CONSISTENCY_THRESHOLD_RANGE = [1, 1000]


export function clampConsistencyThreshold(value) {
  const [min, max] = CONSISTENCY_THRESHOLD_RANGE

  if (!Number.isFinite(value)) return DEFAULT_CONSISTENCY_THRESHOLD_PX

  return Math.min(max, Math.max(min, value))
}


/**
 * 超過門檻、而且沒被跳過的格子，由小到大。
 * rows 是 computeConsistencyRows 的 [{ frame, value }]，skipped 是 Set(frame)。
 */
export function framesAboveThreshold(rows, threshold, skipped = new Set()) {
  return rows
    .filter(row => row.value > threshold && !skipped.has(row.frame))
    .map(row => row.frame)
    .sort((a, b) => a - b)
}


// 連續的格子算一段（frames 要先排好）
export function countSegments(frames) {
  let count = 0

  for (let i = 0; i < frames.length; i++) {
    if (i === 0 || frames[i] !== frames[i - 1] + 1) count++
  }

  return count
}


/**
 * 目前這格之後（direction 1）或之前（-1）的第一個待修格，沒有就 null。
 * 目前這格本身不算，所以修完這格按下一個一定會往前走。
 */
export function findAdjacentFrame(frames, currentFrame, direction = 1) {
  if (direction >= 0) {
    return frames.find(frame => frame > currentFrame) ?? null
  }

  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i] < currentFrame) return frames[i]
  }

  return null
}
