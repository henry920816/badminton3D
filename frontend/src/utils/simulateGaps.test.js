// node --test src/utils/simulateGaps.test.js
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { simulateMissingFrames, splitHeldBeforeServe } from './simulateGaps.js'


const FPS = 50
const GRAVITY = 9.81
const DRAG = 0.22


// a = g − k|v|v 細步長積分，回傳 frame → { x, y, z }（raw 座標，y 朝下）
function fly(start, velocity, fromFrame, toFrame) {
  const positions = new Map()
  const substeps = 200
  const dt = 1 / FPS / substeps
  let p = { ...start }
  let v = { ...velocity }

  for (let frame = fromFrame; frame <= toFrame; frame += 1) {
    positions.set(frame, { ...p })

    for (let i = 0; i < substeps; i += 1) {
      const speed = Math.hypot(v.x, v.y, v.z)
      v = {
        x: v.x - DRAG * speed * v.x * dt,
        y: v.y + (GRAVITY - DRAG * speed * v.y) * dt,
        z: v.z - DRAG * speed * v.z * dt,
      }
      p = { x: p.x + v.x * dt, y: p.y + v.y * dt, z: p.z + v.z * dt }
    }
  }

  return positions
}


// match 69 第 6 個 rally 的開頭：發球員手上拿著球（拍到 3 格、不動），
// 中間一大段沒拍到，然後是發球
function serveRally() {
  const held = [10, 11, 12].map(frame => ({ frame, x: -0.39, y: -0.34, z: -3.38, source: 'pairwise' }))
  const serve = [...fly({ x: -0.36, y: -0.6, z: -2.92 }, { x: 1.2, y: -4, z: 9 }, 72, 110)]
    .map(([frame, p]) => ({ frame, ...p, source: 'pairwise' }))

  return { held, serve }
}


test('rally 開頭不動的點、後面接一大段空檔：當成拿在手上，不拿去擬合飛行', () => {
  const { held, serve } = serveRally()
  const result = splitHeldBeforeServe([...held, ...serve])

  assert.deepEqual(result.held.map(point => point.frame), [10, 11, 12])
  assert.equal(result.flight[0].frame, 72)
  assert.equal(result.flight.length, serve.length)
})


test('開頭的點在飛（會動）或太高：不算拿在手上', () => {
  const { serve } = serveRally()
  const moving = [10, 11, 12].map(frame => ({ frame, x: 0, y: -1, z: -3 + 0.2 * (frame - 10) }))
  const high = [10, 11, 12].map(frame => ({ frame, x: 0, y: -2.5, z: -3 }))

  assert.equal(splitHeldBeforeServe([...moving, ...serve]).held.length, 0)
  assert.equal(splitHeldBeforeServe([...high, ...serve]).held.length, 0)
})


test('發球前：拿在手上到發球之間的空檔維持在手上的位置，不補成一個飛起來的小山丘', () => {
  const { held, serve } = serveRally()

  const result = simulateMissingFrames({
    points: [...held, ...serve],
    observations: serve,
    contacts: [],
    fps: FPS,
    rangeStart: 0,
    rangeEnd: 110,
  })

  const byFrame = new Map(result.map(point => [point.frame, point]))

  for (let frame = 0; frame < 72; frame += 1) {
    const p = byFrame.get(frame)
    assert.ok(p, `第 ${frame} 格要有位置`)
    assert.equal(p.y, -0.34, `第 ${frame} 格高度要維持在手上`)
    assert.equal(p.z, -3.38)
  }
})


test('長空檔：兩端之間補的是含空氣阻力的羽球軌跡，不是只受重力的拋物線', () => {
  // 一記高遠球：出手很快、被阻力迅速減速、最後陡降。中間 60 格都沒拍到，
  // 只有頭尾兩個點，擬合不出任何一段飛行，只能靠兩端補
  const truth = fly({ x: 1.4, y: -2.9, z: 4.2 }, { x: 1, y: -14, z: -30 }, 0, 60)
  const observations = [0, 60].map(frame => ({ frame, ...truth.get(frame), source: 'pairwise' }))

  const result = simulateMissingFrames({
    points: observations,
    observations,
    contacts: [],
    fps: FPS,
    rangeStart: 0,
    rangeEnd: 60,
  })

  const byFrame = new Map(result.map(point => [point.frame, point]))
  let worst = 0

  for (let frame = 1; frame < 60; frame += 1) {
    const p = byFrame.get(frame)
    const t = truth.get(frame)
    worst = Math.max(worst, Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z))
  }

  assert.ok(worst < 0.1, `離真的軌跡最多 ${worst.toFixed(2)} m`)
})


test('擊球發生在兩格之間：擊球前那格用來球推過去，不用擊球後的往回推（不會凸起）', () => {
  // 第 20 格之後 0.3 格被打回來
  const incoming = fly({ x: -1.4, y: -2.2, z: 5.0 }, { x: 0, y: 3, z: 5 }, 0, 21)
  const p20 = incoming.get(20)
  const p21 = incoming.get(21)
  const hitPosition = { x: p20.x + (p21.x - p20.x) * 0.3, y: p20.y + (p21.y - p20.y) * 0.3, z: p20.z + (p21.z - p20.z) * 0.3 }
  const outgoing = fly(hitPosition, { x: 0, y: -6, z: -60 }, 0, 30)
  const truth = new Map([...incoming].filter(([frame]) => frame <= 20))
  for (let frame = 21; frame <= 45; frame += 1) {
    const t = frame - 20.3
    const a = outgoing.get(Math.floor(t))
    const b = outgoing.get(Math.floor(t) + 1)
    const w = t - Math.floor(t)
    truth.set(frame, { x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w, z: a.z + (b.z - a.z) * w })
  }

  // 第 18~22 格沒拍到
  const observations = [...truth]
    .filter(([frame]) => frame < 18 || frame > 22)
    .map(([frame, p]) => ({ frame, ...p, source: 'pairwise' }))

  const result = simulateMissingFrames({
    points: observations,
    observations,
    contacts: [{ frame: 20.5 }],
    fps: FPS,
    rangeStart: 0,
    rangeEnd: 45,
  })

  const byFrame = new Map(result.map(point => [point.frame, point]))

  for (const frame of [19, 20]) {
    const p = byFrame.get(frame)
    const t = truth.get(frame)
    const error = Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z)
    assert.ok(error < 0.15, `第 ${frame} 格（擊球前）離真的位置 ${error.toFixed(2)} m`)
  }
})


test('擊球時間估晚一格：在兩段飛行真正相接的那格交接，擊球前的球不被拉向球網', () => {
  // 球往後場慢慢飛（+z），第 20 格被打回來（−z、很快）
  const incoming = fly({ x: -1.4, y: -2.2, z: 5.0 }, { x: 0, y: 3, z: 5 }, 0, 20)
  const hitPosition = incoming.get(20)
  const outgoing = fly(hitPosition, { x: 0, y: -6, z: -60 }, 20, 45)
  const truth = new Map([...incoming, ...outgoing])

  // 第 18~22 格沒拍到
  const observations = [...truth]
    .filter(([frame]) => frame < 18 || frame > 22)
    .map(([frame, p]) => ({ frame, ...p, source: 'pairwise' }))

  // 偵測到的擊球時間晚了將近一格（雜訊大的點估出來的）
  const contacts = [{ frame: 20.9 }]

  const result = simulateMissingFrames({
    points: observations,
    observations,
    contacts,
    fps: FPS,
    rangeStart: 0,
    rangeEnd: 45,
  })

  const byFrame = new Map(result.map(point => [point.frame, point]))

  for (let frame = 18; frame <= 22; frame += 1) {
    const p = byFrame.get(frame)
    const t = truth.get(frame)
    assert.ok(p, `第 ${frame} 格要補出來`)

    const error = Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z)
    assert.ok(error < 0.15, `第 ${frame} 格離真的軌跡 ${error.toFixed(2)} m`)
  }

  // 擊球前球還在往後場飛
  assert.ok(byFrame.get(19).z > byFrame.get(18).z)
  assert.ok(byFrame.get(20).z > byFrame.get(19).z)
})
