// node --test src/utils/contactSides.test.js
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { acceptTwoCameraContacts } from './contactSides.js'


const hit = frame => ({ frame })
const frames = contacts => contacts.map(contact => contact.frame)

// 一拍的軌跡：擊球前從 zIn 飛到 zHit，擊球後從 zHit 飛往 zOut，各 5 格
function flight(frame, zIn, zHit, zOut) {
  const points = []

  for (let k = 5; k >= 1; k -= 1) points.push({ frame: frame - k, z: zHit + (zIn - zHit) * (k / 5) })
  for (let k = 1; k <= 5; k += 1) points.push({ frame: frame + k, z: zHit + (zOut - zHit) * (k / 5) })

  return points
}


test('原本就抓得到的擊球都留著，位置差幾格也算同一次', () => {
  const points = [...flight(100, 1, -3, 0), ...flight(200, -1, 3, 0)]
  const strict = [hit(100), hit(200)]
  const combined = [hit(104), hit(192)]

  assert.deepEqual(frames(acceptTwoCameraContacts(combined, strict, points)), [104, 192])
})


test('換邊：和前一拍在球網不同側就留，即使方向不像擊球', () => {
  // 300 在另一側，但前後的點不像擊球（一路往同一方向）
  const points = [...flight(100, 1, -3, 0), ...flight(300, 2, 4, 6)]

  assert.deepEqual(frames(acceptTwoCameraContacts([hit(100), hit(300)], [hit(100)], points)), [100, 300])
})


test('方向：和前一拍同側（中間那拍沒拍到）也留，只要擊球前往後場、擊球後往球網', () => {
  // match 69 的 434：前一拍 298 也在同一側
  const points = [...flight(298, 1, 2, 0), ...flight(434, 5, 5.7, 0.4)]

  assert.deepEqual(frames(acceptTwoCameraContacts([hit(298), hit(434)], [hit(298)], points)), [298, 434])
})


test('同側、方向又不像擊球的不留', () => {
  // 400 和 100 同側，擊球後還往後場飛
  const points = [...flight(100, 1, 3, 0), ...flight(400, 2, 4, 6)]

  assert.deepEqual(frames(acceptTwoCameraContacts([hit(100), hit(400)], [hit(100)], points)), [100])
})


test('被丟掉的不算前一拍', () => {
  // 200 同側、方向不對被丟；300 要和 100 比（不同側）才留
  const points = [...flight(100, 1, -3, 0), ...flight(200, -1, -2, -3), ...flight(300, 1, 2, 3)]

  assert.deepEqual(frames(acceptTwoCameraContacts([hit(100), hit(200), hit(300)], [hit(100)], points)), [100, 300])
})


test('靠近球網、分不出側的不留', () => {
  const points = [...flight(100, 1, -3, 0), ...flight(200, -1, 0.1, 1)]

  assert.deepEqual(frames(acceptTwoCameraContacts([hit(100), hit(200)], [hit(100)], points)), [100])
})
