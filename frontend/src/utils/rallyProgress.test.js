// node --test src/utils/rallyProgress.test.js
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  applyReview,
  canMarkDone,
  compareByProgress,
  countDone,
  findFirstUndoneRally,
  findNextUndoneRally,
  rallyStyleKey,
  removeReview,
} from './rallyProgress.js'


const rally = (id, start, status = 'ready') => ({
  id, rally_index: id, start_frame: start, end_frame: start + 9, status,
})
const rallies = [rally(1, 0), rally(2, 100), rally(3, 200), rally(4, 300)]
const reviewMap = (...ids) => new Map(ids.map((id) => [id, { rally_id: id }]))


test('findNextUndoneRally：全部完成時回 null', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(1, 2, 3, 4), 2), null)
})

test('findNextUndoneRally：只剩最後一個', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(1, 2, 3), 1).id, 4)
})

test('findNextUndoneRally：目前已完成時往後找', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(2), 2).id, 3)
})

test('findNextUndoneRally：往後沒有時從頭找到第 1 個', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(4), 4).id, 1)
})

test('findNextUndoneRally：目前這個沒完成也不會回自己', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(1, 2, 3), 4), null)
})

test('findNextUndoneRally：currentRallyId 為 null 時從頭找', () => {
  assert.equal(findNextUndoneRally(rallies, reviewMap(1), null).id, 2)
})

test('findNextUndoneRally：輸入順序打亂仍依 start_frame 排序', () => {
  const shuffled = [rallies[3], rallies[0], rallies[2], rallies[1]]
  assert.equal(findNextUndoneRally(shuffled, new Map(), 1).id, 2)
  assert.equal(findFirstUndoneRally(shuffled, reviewMap(1)).id, 2)
})

test('findFirstUndoneRally：全部完成時回 null', () => {
  assert.equal(findFirstUndoneRally(rallies, reviewMap(1, 2, 3, 4)), null)
})

test('countDone：不屬於 rallies 的紀錄不算', () => {
  assert.deepEqual(countDone(rallies, reviewMap(1, 3, 99)), { done: 2, total: 4 })
  assert.deepEqual(countDone([], new Map()), { done: 0, total: 0 })
})

test('canMarkDone：範圍等於整個 rally 時可以', () => {
  assert.deepEqual(
    canMarkDone({ rally: rallies[0], rangeStart: 0, rangeEnd: 9, queueStatus: 'ready' }),
    { ok: true, reason: null },
  )
})

test('canMarkDone：範圍只是 rally 的一部分', () => {
  assert.deepEqual(
    canMarkDone({ rally: rallies[0], rangeStart: 2, rangeEnd: 9, queueStatus: 'ready' }),
    { ok: false, reason: '選取範圍不是整個 rally' },
  )
})

test('canMarkDone：待修清單計算中不能按', () => {
  assert.deepEqual(
    canMarkDone({ rally: rallies[0], rangeStart: 0, rangeEnd: 9, queueStatus: 'loading' }),
    { ok: false, reason: '待修清單計算中' },
  )
  assert.equal(
    canMarkDone({ rally: rallies[0], rangeStart: 2, rangeEnd: 9, queueStatus: 'loading' }).reason,
    '待修清單計算中',
  )
})

test('applyReview：matchId 不同時回傳同一個 state', () => {
  const state = { matchId: 'a', byRallyId: new Map() }
  assert.equal(applyReview(state, 'b', { rally_id: 1 }), state)
  assert.equal(removeReview(state, 'b', 1), state)
})

test('applyReview / removeReview：同一 match 回傳新的 Map，不改動原本的', () => {
  const state = { matchId: 'a', byRallyId: new Map() }
  const next = applyReview(state, 'a', { rally_id: 1, remaining_frames: 0 })
  assert.equal(state.byRallyId.size, 0)
  assert.equal(next.matchId, 'a')
  assert.equal(next.byRallyId.get(1).remaining_frames, 0)
  const back = removeReview(next, 'a', 1)
  assert.equal(back.byRallyId.has(1), false)
  assert.equal(next.byRallyId.has(1), true)
})

test('compareByProgress：完成比例低的在前，相同時新的在前', () => {
  const d = (done, count, created_at) => ({
    review_done_count: done, rally_count: count, created_at,
  })
  const a = d(1, 2, '2026-01-01T00:00:00Z')
  const b = d(0, 3, '2026-01-02T00:00:00Z')
  const c = d(3, 3, '2026-01-03T00:00:00Z')
  const e = d(0, 0, '2026-01-04T00:00:00Z')
  assert.deepEqual([a, b, c, e].sort(compareByProgress), [b, a, e, c])
})

test('compareByProgress：created_at 為 null 視為最舊', () => {
  const x = { review_done_count: 0, rally_count: 2, created_at: null }
  const y = { review_done_count: 0, rally_count: 2, created_at: '2026-01-01T00:00:00Z' }
  assert.deepEqual([x, y].sort(compareByProgress), [y, x])
})

test('rallyStyleKey：有完成紀錄回 verified，否則回 status', () => {
  assert.equal(rallyStyleKey(rallies[0], reviewMap(1)), 'verified')
  assert.equal(rallyStyleKey(rally(2, 100, 'flagged'), reviewMap(1)), 'flagged')
})

test('compareByProgress：缺少 review_done_count 視為 0 個完成，結果是有限數字', () => {
  const missing = { rally_count: 4, created_at: '2026-01-01T00:00:00Z' }
  const half = { rally_count: 4, review_done_count: 2, created_at: '2026-01-02T00:00:00Z' }
  const result = compareByProgress(missing, half)
  assert.ok(Number.isFinite(result))
  assert.ok(result < 0)
})
