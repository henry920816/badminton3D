// node --test src/utils/reviewQueue.test.js
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  clampConsistencyThreshold,
  countSegments,
  DEFAULT_CONSISTENCY_THRESHOLD_PX,
  findAdjacentFrame,
  framesAboveThreshold,
} from './reviewQueue.js'


const rows = [
  { frame: 12, value: 30 },
  { frame: 10, value: 5 },
  { frame: 11, value: 20 },
  { frame: 13, value: 12 },
  { frame: 20, value: 50 },
]


test('只留超過門檻的格子，依時間排序；剛好等於門檻不算', () => {
  assert.deepEqual(framesAboveThreshold(rows, 12), [11, 12, 20])
})


test('跳過的格子不算', () => {
  assert.deepEqual(framesAboveThreshold(rows, 12, new Set([12])), [11, 20])
})


test('連續的格子算一段', () => {
  assert.equal(countSegments([]), 0)
  assert.equal(countSegments([11, 12, 20]), 2)
  assert.equal(countSegments([1, 3, 5]), 3)
})


test('下一個 / 上一個不含目前這格', () => {
  const frames = [11, 12, 20]

  assert.equal(findAdjacentFrame(frames, 11, 1), 12)
  assert.equal(findAdjacentFrame(frames, 15, 1), 20)
  assert.equal(findAdjacentFrame(frames, 20, 1), null)
  assert.equal(findAdjacentFrame(frames, 12, -1), 11)
  assert.equal(findAdjacentFrame(frames, 11, -1), null)
})


test('門檻夾在軌道刻度內，壞值回預設', () => {
  assert.equal(clampConsistencyThreshold(0.2), 1)
  assert.equal(clampConsistencyThreshold(5000), 1000)
  assert.equal(clampConsistencyThreshold(NaN), DEFAULT_CONSISTENCY_THRESHOLD_PX)
})
