// node --test src/utils/rallyTrace.test.js
// 基準檔不存在或 UPDATE_SNAPSHOT=1 時重寫基準檔，其他時候和基準檔比對
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildBallFlightPath } from './ballPath.js'
import {
  EXTRA_VIEW_LEVELS,
  PAIRWISE_FLIGHT_OPTIONS,
  buildFlightPath,
  buildProjectionByCamera,
  buildPure2DTrace,
  buildSingleViewObservations,
  buildTrace,
  collectRangePoints,
  computeRallyTrace,
  selectDetectionPoints,
  selectPairwisePoints,
  selectTwoCameraPoints,
} from './rallyTrace.js'


const FPS = 50
const GRAVITY = 9.81
const DRAG = 0.22
const SNAPSHOT_PATH = fileURLToPath(new URL('./__fixtures__/rallyTrace.snapshot.json', import.meta.url))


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


// 一段 rally：發球飛過網，第 30 格被打回來，第 60 格再打回去；第 2 段
// 飛行中間第 40~45 格（6 格）沒有重建點。加一點固定的小雜訊，平滑才有事做
function rallyObservations() {
  const first = fly({ x: 0.4, y: -1.2, z: -5.2 }, { x: 0.3, y: -7, z: 16 }, 0, 30)
  const second = fly(first.get(30), { x: -0.6, y: -6, z: -18 }, 30, 60)
  const third = fly(second.get(60), { x: 0.5, y: -5, z: 17 }, 60, 90)
  const truth = new Map([...first, ...second, ...third])

  return [...truth]
    .filter(([frame]) => frame < 40 || frame > 45)
    .map(([frame, p]) => ({
      frame,
      x: p.x + 0.01 * Math.sin(frame * 1.7),
      y: p.y + 0.01 * Math.sin(frame * 2.3),
      z: p.z + 0.01 * Math.sin(frame * 3.1),
      pair_count: 3,
      camera_count: 4,
    }))
}


// Map、Set 轉成陣列再存，JSON 才看得到內容
function toSnapshot(value) {
  return JSON.parse(JSON.stringify(value, (key, entry) => {
    if (entry instanceof Map) return { map: [...entry] }
    if (entry instanceof Set) return { set: [...entry] }
    return entry
  }))
}


test('buildPure2DTrace 輸出和基準一致', () => {
  const observations = rallyObservations()
  const flightPath = { ...buildBallFlightPath(observations, FPS, PAIRWISE_FLIGHT_OPTIONS), fromPairwise: true }
  const results = {}

  for (const physicsModel of [true, false]) {
    for (const smoothingLevel of [0, 2]) {
      results[`physicsModel=${physicsModel},smoothingLevel=${smoothingLevel}`] = toSnapshot(buildPure2DTrace({
        observations,
        singleViewObservations: [],
        flightPath,
        fps: FPS,
        physicsModel,
        smoothingLevel,
        startFrame: 0,
        endFrame: 90,
      }))
    }
  }

  if (!existsSync(SNAPSHOT_PATH) || process.env.UPDATE_SNAPSHOT === '1') {
    mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true })
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(results, null, 2)}\n`)
    return
  }

  assert.deepStrictEqual(results, JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')))
})


// 同一段 rally 從後端拿到的兩兩重建結果：上面的重建點，再加空檔裡 2 台
// 相機的點（補點設定到 2 台時才用）和一個 3 台卻只有 1 組的點（永遠不用）
function rawPairwiseRows() {
  const observations = rallyObservations()
  const twoCamera = [41, 43].map(frame => ({ ...observations.find(point => point.frame === 39), frame, pair_count: 1, camera_count: 2 }))
  const conflicting = { ...observations.find(point => point.frame === 39), frame: 44, pair_count: 1, camera_count: 3 }

  return [...observations, ...twoCamera, conflicting].sort((a, b) => a.frame - b.frame)
}


// ball_traj：和重建點差一點，範圍外也有點
function ballTrajByFrame() {
  const trajByFrame = new Map(
    rallyObservations().map(point => [point.frame, { frame: point.frame, x: point.x, y: point.y + 0.05, z: point.z }]),
  )
  trajByFrame.set(100, { frame: 100, x: 0, y: 0, z: 0 })

  return trajByFrame
}


// 照 useRallyBallDataValue 的順序一步一步呼叫（不在修復模式、重建已拿到）
function traceStepByStep({ trajByFrame, rawPairwisePoints, labels, cameras, fps, startFrame, endFrame, settings }) {
  const extraViews = EXTRA_VIEW_LEVELS[settings.extraViewLevel] || EXTRA_VIEW_LEVELS[0]
  const points = collectRangePoints(trajByFrame, startFrame, endFrame)
  const pairwisePoints = selectPairwisePoints(rawPairwisePoints)
  const twoCameraPoints = selectTwoCameraPoints(rawPairwisePoints)
  const projectionByCamera = buildProjectionByCamera(cameras)
  const singleViewObservations = buildSingleViewObservations(labels, rawPairwisePoints, projectionByCamera)
  const detectionPoints = selectDetectionPoints({
    pure: settings.trajectorySource === 'pure2d',
    extraViews,
    pairwisePoints,
    twoCameraPoints,
  })
  const flightPath = buildFlightPath({ pairwiseStatus: 'ready', detectionPoints, pairwisePoints, points, fps })

  return buildTrace({
    repairMode: false,
    trajectorySource: settings.trajectorySource,
    pairwiseStatus: 'ready',
    extraViews,
    twoCameraPoints,
    singleViewObservations,
    pairwisePoints,
    flightPath,
    fps,
    physicsModel: settings.physicsModel,
    smoothingLevel: settings.smoothingLevel,
    startFrame,
    endFrame,
    points,
  })
}


test('computeRallyTrace 和逐步呼叫的結果相同', () => {
  const input = {
    trajByFrame: ballTrajByFrame(),
    rawPairwisePoints: rawPairwiseRows(),
    labels: { status: 'ready', points: [] },
    cameras: [],
    fps: FPS,
    startFrame: 0,
    endFrame: 90,
  }

  for (const physicsModel of [true, false]) {
    for (const smoothingLevel of [0, 2]) {
      for (const extraViewLevel of [0, 1, 2]) {
        const settings = { trajectorySource: 'pure2d', smoothingLevel, extraViewLevel, physicsModel }
        const label = JSON.stringify(settings)
        const result = computeRallyTrace({ ...input, settings })
        const expected = traceStepByStep({ ...input, settings })

        assert.equal(result.mode, 'pure', label)
        assert.ok(result.final.length > 0, label)
        assert.deepStrictEqual(result.final, expected.final, label)
      }
    }
  }

  // 補點設定到 2 台時，空檔裡 2 台的點有用上
  const withTwoCamera = computeRallyTrace({
    ...input,
    settings: { trajectorySource: 'pure2d', smoothingLevel: 0, extraViewLevel: 1, physicsModel: false },
  })
  assert.ok(withTwoCamera.final.some(point => point.frame === 41))
})


test('computeRallyTrace 選 ball_traj 時回傳範圍內的 ball_traj', () => {
  const trajByFrame = ballTrajByFrame()
  const result = computeRallyTrace({
    trajByFrame,
    rawPairwisePoints: rawPairwiseRows(),
    labels: { status: 'ready', points: [] },
    cameras: [],
    fps: FPS,
    startFrame: 0,
    endFrame: 90,
    settings: { trajectorySource: 'ball_traj', smoothingLevel: 2, extraViewLevel: 1, physicsModel: true },
  })

  assert.equal(result.mode, 'ball_traj')
  assert.deepStrictEqual(result.final, collectRangePoints(trajByFrame, 0, 90))
  assert.ok(!result.final.some(point => point.frame === 100))
})
