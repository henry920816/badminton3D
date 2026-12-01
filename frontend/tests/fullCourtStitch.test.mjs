// node --test tests/fullCourtStitch.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { project3DToImage } from '../src/utils/cameraProjection.js'
import {
  FLOOR_Y,
  applyRotation,
  buildVirtualCamera,
  cameraCenter,
  cameraSide,
  computeGains,
  playerPoseAtFrame,
  seamWeight,
} from '../src/utils/fullCourtStitch.js'


const normalize = v => {
  const length = Math.hypot(...v)
  return v.map(value => value / length)
}
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

// 從 center 看向 target 的相機（y 朝下的 raw 座標），和資料集的相機同一套慣例
function lookAtCamera(center, target, focal = 1500) {
  const forward = normalize(target.map((value, i) => value - center[i]))
  const right = normalize(cross([0, 1, 0], forward))
  const down = cross(forward, right)
  const rows = [right, down, forward]
  const translation = rows.map(row => -(row[0] * center[0] + row[1] * center[1] + row[2] * center[2]))
  return {
    intrinsic: [focal, focal, 960, 600, 0, 0, 0, 0, 0],
    extrinsic: rows.map((row, i) => [...row, translation[i]]),
    imageWidth: 1920,
    imageHeight: 1200,
  }
}

// 和 match 70 的 cam 8 / cam 7 差不多：同一條邊線、各自斜看對面半場
const camera8 = lookAtCamera([-11.4, -5.1, 3.9], [0, FLOOR_Y, -3.35])
const camera7 = lookAtCamera([-11.2, -5.2, -4.0], [0, FLOOR_Y, 3.35])


test('相機中心從外參算回來', () => {
  const center = cameraCenter(camera8)
  assert.deepEqual(center.map(value => Number(value.toFixed(6))), [-11.4, -5.1, 3.9])
})


test('斜看對面半場的相機負責它看的那一側', () => {
  assert.equal(cameraSide(camera8), -1)
  assert.equal(cameraSide(camera7), 1)
})


test('虛擬相機放在兩台中間，整個場地塞得進畫面', () => {
  const width = 1600
  const height = 900
  const virtual = buildVirtualCamera(camera8, camera7, width, height)

  assert.ok(Math.abs(virtual.center[2]) < 0.1)
  assert.ok(Math.abs(virtual.center[0] + 11.3) < 0.1)

  for (const x of [-3.05, 3.05]) {
    for (const z of [-6.7, 6.7]) {
      const local = applyRotation(virtual.rotation, [x - virtual.center[0], FLOOR_Y - virtual.center[1], z - virtual.center[2]])
      const u = virtual.focal * local[0] / local[2] + virtual.principal[0]
      const v = virtual.focal * local[1] / local[2] + virtual.principal[1]
      assert.ok(local[2] > 0, '場地角在虛擬相機前面')
      assert.ok(u >= 0 && u <= width && v >= 0 && v <= height, `場地角 (${x}, ${z}) 在畫面內：${u}, ${v}`)
    }
  }

  // z 越大越往右（從 x < 0 的邊線看過去）還是越往左，兩個半場要在球網兩側
  const project = z => {
    const local = applyRotation(virtual.rotation, [0 - virtual.center[0], FLOOR_Y - virtual.center[1], z - virtual.center[2]])
    return virtual.focal * local[0] / local[2] + virtual.principal[0]
  }
  assert.ok(Math.sign(project(-3) - project(0)) === -Math.sign(project(3) - project(0)))
})


test('接縫權重在球網兩側平滑交接', () => {
  assert.equal(seamWeight(-2, 1), 0)
  assert.equal(seamWeight(2, 1), 1)
  assert.equal(seamWeight(0, 1), 0.5)
  assert.equal(seamWeight(-2, -1), 1)
  // 兩台權重加起來是 1
  for (const z of [-0.3, -0.1, 0.05, 0.2]) {
    assert.ok(Math.abs(seamWeight(z, 1) + seamWeight(z, -1) - 1) < 1e-9)
  }
})


test('亮度增益讓兩台往平均靠，用中位數擋掉離群點', () => {
  const samples = Array.from({ length: 9 }, () => [[100, 120, 80], [125, 120, 100]])
  // 一個球員剛好踩在取樣點上
  samples.push([[250, 10, 10], [20, 200, 200]])

  const [gainA, gainB] = computeGains(samples)
  for (let channel = 0; channel < 3; channel += 1) {
    const a = samples[0][0][channel] * gainA[channel]
    const b = samples[0][1][channel] * gainB[channel]
    assert.ok(Math.abs(a - b) / b < 0.02, `channel ${channel}: ${a} vs ${b}`)
  }
  assert.equal(computeGains(samples.slice(0, 3)), null)
})


test('球員姿態取不超過這格的最後一個有效姿態', () => {
  const player = {
    start_frame: 100,
    frames: [
      { local_frame: 0, valid: false },
      { local_frame: 1, valid: true, trans: [1, 0, 1] },
      { local_frame: 2, valid: false },
      { local_frame: 3, valid: true, trans: [2, 0, 2] },
    ],
  }
  assert.deepEqual(playerPoseAtFrame(player, 102).trans, [1, 0, 1])
  assert.deepEqual(playerPoseAtFrame(player, 110).trans, [2, 0, 2])
  // 還沒走到第一個有效姿態
  assert.deepEqual(playerPoseAtFrame(player, 50).trans, [1, 0, 1])
})


test('測試用的相機和 project3DToImage 一致（場地中央在畫面內）', () => {
  assert.ok(project3DToImage([0, FLOOR_Y, -3.35], camera8).insideImage)
  assert.ok(project3DToImage([0, FLOOR_Y, 3.35], camera7).insideImage)
})
