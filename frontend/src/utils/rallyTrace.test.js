// node --test src/utils/rallyTrace.test.js
// 基準檔不存在或 UPDATE_SNAPSHOT=1 時重寫基準檔，其他時候和基準檔比對
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PAIRWISE_FLIGHT_OPTIONS, buildBallFlightPath } from './ballPath.js'


// 搬移前 buildPure2DTrace 還在 useRallyBallData.js：它經由 store 讀到
// config.js 的 import.meta.env，node 沒有，換成空的設定
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/config.js')) {
      return { format: 'module', source: "export const API_BASE = ''\n", shortCircuit: true }
    }

    return nextLoad(url, context)
  },
})

const { buildPure2DTrace } = await import('./useRallyBallData.js')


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
