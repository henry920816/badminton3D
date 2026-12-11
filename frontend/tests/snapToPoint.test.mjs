// node --test tests/snapToPoint.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { project3DToImage } from '../src/utils/cameraProjection.js'
import { prepareReferences } from '../src/utils/epipolarGuide.js'
import { planSnapToPoint } from '../src/utils/snapToPoint.js'


const normalize = v => {
  const length = Math.hypot(...v)
  return v.map(value => value / length)
}

const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

// 針孔相機（沒有畸變），放在 position、看向 target
function camera(position, target = [0, 0, 0]) {
  const z = normalize(target.map((value, axis) => value - position[axis]))
  const x = normalize(cross([0, 1, 0], z))
  const y = cross(z, x)
  const rotation = [x, y, z]
  const translation = rotation.map(row => -(row[0] * position[0] + row[1] * position[1] + row[2] * position[2]))

  return {
    intrinsic: [1000, 1000, 960, 600],
    extrinsic: rotation.map((row, i) => [...row, translation[i]]),
    imageWidth: 1920,
    imageHeight: 1200,
    useLensDistortion: false,
  }
}

const POINT = [0.1, -0.2, 0.3]
const cameraA = camera([8, -3, 0])
const cameraB = camera([0, -3, 9])
const cameraC = camera([-8, -3, 1])
const cameraD = camera([1, -4, -9])
// 背對球場：點在相機後面
const cameraE = camera([0, 0, 10], [0, 0, 20])

const projected = params => project3DToImage(POINT, params)


test('投影到其他視角：標錯的移過去、沒標的補上、拍不到的改成看不見', () => {
  const a = projected(cameraA)
  const b = projected(cameraB)
  const c = projected(cameraC)
  const d = projected(cameraD)

  const plan = planSnapToPoint({
    active: { params: cameraA, u: a.u, v: a.v },
    references: prepareReferences([{ cameraIndex: 1, params: cameraB, u: b.u, v: b.v }]),
    targets: [
      { cameraIndex: 2, label: 'C', params: cameraC, status: 'ok', current: { u: c.u + 40, v: c.v - 30 } },
      { cameraIndex: 3, label: 'D', params: cameraD, status: 'none', current: null },
      { cameraIndex: 4, label: 'E', params: cameraE, status: 'none', current: null },
    ],
  })

  assert.ok(plan.rms < 1e-6)
  assert.ok(plan.point.every((value, axis) => Math.abs(value - POINT[axis]) < 1e-6))

  const byCamera = new Map(plan.changes.map(change => [change.cameraIndex, change]))

  assert.equal(byCamera.get(2).kind, 'move')
  assert.ok(Math.abs(byCamera.get(2).distance - 50) < 1e-6)
  assert.ok(Math.abs(byCamera.get(2).payload.x - c.u) < 1e-6)
  assert.ok(Math.abs(byCamera.get(2).payload.y - c.v) < 1e-6)

  assert.equal(byCamera.get(3).kind, 'add')
  assert.ok(Math.abs(byCamera.get(3).payload.x - d.u) < 1e-6)

  assert.equal(byCamera.get(4).kind, 'hide')
  assert.equal(byCamera.get(4).payload.visibility, 0)
})


test('標成看不見的：3D 點在畫面內就標上，在畫面外維持看不見', () => {
  const a = projected(cameraA)
  const b = projected(cameraB)
  const d = projected(cameraD)

  const plan = planSnapToPoint({
    active: { params: cameraA, u: a.u, v: a.v },
    references: prepareReferences([{ cameraIndex: 1, params: cameraB, u: b.u, v: b.v }]),
    targets: [
      { cameraIndex: 3, label: 'D', params: cameraD, status: 'hidden', current: null },
      { cameraIndex: 4, label: 'E', params: cameraE, status: 'hidden', current: null },
    ],
  })

  assert.equal(plan.changes.length, 1)
  assert.equal(plan.changes[0].kind, 'unhide')
  assert.ok(Math.abs(plan.changes[0].payload.x - d.u) < 1e-6)
  assert.deepEqual(plan.skipped.map(item => item.cameraIndex), [4])
})


test('目前這台與參考視角也改到 3D 點上', () => {
  const a = projected(cameraA)
  const b = projected(cameraB)
  const c = projected(cameraC)

  // 三台都有一點偏差，三角化出的點投影回去和各自的標註不會剛好重合
  const activePoint = { u: a.u + 6, v: a.v }
  const referencePoint = { u: b.u, v: b.v - 6 }
  const plan = planSnapToPoint({
    active: { params: cameraA, ...activePoint },
    references: prepareReferences([
      { cameraIndex: 1, params: cameraB, ...referencePoint },
      { cameraIndex: 2, params: cameraC, u: c.u + 6, v: c.v + 6 },
    ]),
    targets: [
      { cameraIndex: 0, label: 'A', params: cameraA, status: 'ok', current: activePoint },
      { cameraIndex: 1, label: 'B', params: cameraB, status: 'ok', current: referencePoint },
    ],
  })

  assert.deepEqual(plan.changes.map(change => [change.cameraIndex, change.kind]), [[0, 'move'], [1, 'move']])

  for (const change of plan.changes) {
    const params = change.cameraIndex === 0 ? cameraA : cameraB
    const expected = project3DToImage(plan.point, params)
    assert.ok(Math.abs(change.payload.x - expected.u) < 1e-6)
    assert.ok(Math.abs(change.payload.y - expected.v) < 1e-6)
  }
})


test('沒參數、載入中、已經對的相機不改', () => {
  const a = projected(cameraA)
  const b = projected(cameraB)
  const c = projected(cameraC)

  const plan = planSnapToPoint({
    active: { params: cameraA, u: a.u, v: a.v },
    references: prepareReferences([{ cameraIndex: 1, params: cameraB, u: b.u, v: b.v }]),
    targets: [
      { cameraIndex: 2, label: 'C', params: cameraC, status: 'ok', current: { u: c.u, v: c.v } },
      { cameraIndex: 5, label: 'F', params: null, status: 'noParams', current: null },
      { cameraIndex: 6, label: 'G', params: cameraD, status: 'loading', current: null },
    ],
  })

  assert.deepEqual(plan.changes, [])
  assert.deepEqual(plan.skipped.map(item => item.cameraIndex), [2, 5, 6])
})


test('沒有參考視角或這台沒有點時算不出來', () => {
  const a = projected(cameraA)

  assert.ok(planSnapToPoint({ active: { params: cameraA, u: a.u, v: a.v }, references: [], targets: [] }).error)
  assert.ok(planSnapToPoint({ active: null, references: [], targets: [] }).error)
})
