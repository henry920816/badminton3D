// 2D 修正流程中「每個 rally 是否已完成檢查」的純函式，不碰 React 與 store。

const byStartFrame = (a, b) => a.start_frame - b.start_frame


export function findNextUndoneRally(rallies, reviews, currentRallyId) {
  const sorted = [...rallies].sort(byStartFrame)
  const at = currentRallyId == null ? -1 : sorted.findIndex((r) => r.id === currentRallyId)
  const ordered = at < 0
    ? sorted
    : [...sorted.slice(at + 1), ...sorted.slice(0, at)]
  return ordered.find((r) => !reviews.has(r.id)) ?? null
}


export function findFirstUndoneRally(rallies, reviews) {
  return findNextUndoneRally(rallies, reviews, null)
}


export function countDone(rallies, reviews) {
  return {
    done: rallies.filter((r) => reviews.has(r.id)).length,
    total: rallies.length,
  }
}


export function canMarkDone({ rally, rangeStart, rangeEnd, queueStatus }) {
  if (queueStatus !== 'ready') return { ok: false, reason: '待修清單計算中' }
  if (rangeStart !== rally.start_frame || rangeEnd !== rally.end_frame) {
    return { ok: false, reason: '選取範圍不是整個 rally' }
  }
  return { ok: true, reason: null }
}


// 回應晚到時，若已切到別的資料集就不能寫進新資料集的狀態。
export function applyReview(state, matchId, review) {
  if (matchId !== state.matchId) return state
  const byRallyId = new Map(state.byRallyId)
  byRallyId.set(review.rally_id, review)
  return { ...state, byRallyId }
}


export function removeReview(state, matchId, rallyId) {
  if (matchId !== state.matchId) return state
  const byRallyId = new Map(state.byRallyId)
  byRallyId.delete(rallyId)
  return { ...state, byRallyId }
}


const progressRatio = (d) => (d.rally_count > 0 ? (d.review_done_count || 0) / d.rally_count : 1)
const createdTime = (d) => (d.created_at ? Date.parse(d.created_at) : -Infinity)


// 完成比例由低到高；相同時 created_at 由新到舊（null 視為最舊）。
export function compareByProgress(a, b) {
  const diff = progressRatio(a) - progressRatio(b)
  if (diff !== 0) return diff
  const ta = createdTime(a)
  const tb = createdTime(b)
  if (ta === tb) return 0
  return ta > tb ? -1 : 1
}


export function rallyStyleKey(rally, reviews) {
  return reviews.has(rally.id) ? 'verified' : rally.status
}
