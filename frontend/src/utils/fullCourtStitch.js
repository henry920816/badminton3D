import { project3DToImage } from './cameraProjection.js'

/*
 * 全場組合畫面的幾何（純函式，畫面在 FullCourtStitchView）。
 *
 * 兩台在同一條邊線、各自斜看對面半場的相機，合成一台放在兩台中間的
 * 虛擬相機看到的畫面：輸出的每個像素從虛擬相機打一條視線，先碰到的
 * 代理面（球員 / 球的直立面、球網、地板與四周牆面）給出 3D 點，再投影
 * 回真實相機取色。
 *
 * - 地板是真的平面，所以場線在接縫完全對得上。
 * - 球員、球照 3D 場景的位置立一塊面向虛擬相機的直立面，整塊只從一台
 *   取樣：不會在接縫被切開，變形也小很多（但四肢、球拍伸出那塊面的
 *   部分仍會有一點錯位）。
 * - 接縫切在球網（z = 0），前後各 BLEND_HALF_WIDTH 公尺淡入淡出。
 *
 * 座標都是 raw 世界座標：x 是寬、z 是長，y 朝下、地板在 y = 0.5。
 */

export const FLOOR_Y = 0.5

// 接縫淡入淡出的半寬（公尺）
export const BLEND_HALF_WIDTH = 0.4

// 全場畫面的相機組合（相機編號）：同一條邊線上、靠球網（z ∓0.9）的兩台，
// 各拍自己那半場，合起來涵蓋整個球場（match 70 量過）。兩台離虛擬相機
// 只有約 0.9 m，人和球的變形比邊線兩端那組（8+7、5+2，差約 4 m）小很多，
// 所以只留這兩組。哪台負責哪半場由相機朝向決定（cameraSide）
export const FULL_COURT_PAIRS = [
  { id: '0+6', cameras: [6, 0], label: '全場 0+6' },
  { id: '1+9', cameras: [1, 9], label: '全場 1+9' },
]

const COURT_HALF_WIDTH = 3.05
const COURT_HALF_LENGTH = 6.7

// 取景要包進畫面的範圍：場地外留 0.5 m，往上到 2.5 m。兩台相機都是長焦，
// 場地外與高處本來就拍不到，框太大只會多出一堆黑邊（高球飛出畫面上緣
// 的部分兩台也拍不到）
const FRAME_MARGIN = 0.5
const FRAME_HEIGHT = 2.5


export function hasProjection(params) {
  return Boolean(params?.intrinsic && params?.extrinsic)
}


/** 外參 [R | t] 拆成 R（3×3 列優先陣列）與 t */
export function splitExtrinsic(params) {
  const e = params.extrinsic
  return {
    rotation: [e[0][0], e[0][1], e[0][2], e[1][0], e[1][1], e[1][2], e[2][0], e[2][1], e[2][2]],
    translation: [e[0][3], e[1][3], e[2][3]],
  }
}


/** 相機中心 C = −Rᵀt */
export function cameraCenter(params) {
  const { rotation: r, translation: t } = splitExtrinsic(params)
  return [
    -(r[0] * t[0] + r[3] * t[1] + r[6] * t[2]),
    -(r[1] * t[0] + r[4] * t[1] + r[7] * t[2]),
    -(r[2] * t[0] + r[5] * t[1] + r[8] * t[2]),
  ]
}


/**
 * 這台相機負責哪半場：朝向 z > 0 看的回傳 +1，朝 z < 0 回傳 −1。
 * 斜看對面半場的相機，視線在場地中線附近的 z 分量就是它主要拍的那一側
 */
export function cameraSide(params) {
  const { rotation: r } = splitExtrinsic(params)
  // 視線方向（世界座標）是 R 的第三列
  return r[8] >= 0 ? 1 : -1
}


const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const normalize = v => {
  const length = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / length, v[1] / length, v[2] / length]
}


/**
 * 虛擬相機：放在兩台相機中心的中點，看向場地中央離地 1 m，世界的「下」
 * （+y）是畫面的下。焦距與主點讓場地（含邊界與高度）剛好塞進輸出畫面。
 *
 * 回傳 { center, rotation（世界→相機，3×3 列優先）, focal, principal: [cx, cy] }，
 * 和真實相機同一套慣例（x 右、y 下、z 前）。
 */
export function buildVirtualCamera(paramsA, paramsB, width, height) {
  const a = cameraCenter(paramsA)
  const b = cameraCenter(paramsB)
  const center = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]

  const target = [0, FLOOR_Y - 1, 0]
  const forward = normalize(sub(target, center))
  const right = normalize(cross([0, 1, 0], forward))
  const down = cross(forward, right)
  const rotation = [...right, ...down, ...forward]

  // 取景範圍的八個角投影到虛擬相機的正規化座標，算出要多大的焦距
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity

  for (const x of [-1, 1]) {
    for (const z of [-1, 1]) {
      for (const lift of [0, FRAME_HEIGHT]) {
        const point = [
          x * (COURT_HALF_WIDTH + FRAME_MARGIN),
          FLOOR_Y - lift,
          z * (COURT_HALF_LENGTH + FRAME_MARGIN),
        ]
        const local = applyRotation(rotation, sub(point, center))
        if (local[2] <= 0.01) continue
        const nx = local[0] / local[2]
        const ny = local[1] / local[2]
        minX = Math.min(minX, nx)
        maxX = Math.max(maxX, nx)
        minY = Math.min(minY, ny)
        maxY = Math.max(maxY, ny)
      }
    }
  }

  const focal = Math.min(width / (maxX - minX), height / (maxY - minY))

  return {
    center,
    rotation,
    focal,
    principal: [
      width / 2 - focal * (minX + maxX) / 2,
      height / 2 - focal * (minY + maxY) / 2,
    ],
  }
}


export function applyRotation(r, v) {
  return [
    r[0] * v[0] + r[1] * v[1] + r[2] * v[2],
    r[3] * v[0] + r[4] * v[1] + r[5] * v[2],
    r[6] * v[0] + r[7] * v[1] + r[8] * v[2],
  ]
}


/**
 * 接縫兩側的取樣權重：side 是這台負責的半場（±1），點在那一側權重 1、
 * 另一側 0，球網前後 BLEND_HALF_WIDTH 內平滑過渡（同 shader 的 smoothstep）
 */
export function seamWeight(z, side) {
  const t = Math.min(1, Math.max(0, (side * z + BLEND_HALF_WIDTH) / (2 * BLEND_HALF_WIDTH)))
  return t * t * (3 - 2 * t)
}


/**
 * 直立面（球員、球）整塊交給哪台相機：在它那半場的那台優先，投影出
 * 畫面就改用另一台；兩台都看不到回傳 −1
 */
export function pickBillboardCamera(point, cameras) {
  const visible = cameras.map(camera => {
    const projection = project3DToImage(point, camera.params)
    return Boolean(projection?.insideImage)
  })
  const preferred = cameras.findIndex(camera => camera.side * point[2] >= 0)

  if (preferred >= 0 && visible[preferred]) return preferred
  const fallback = visible.findIndex(Boolean)
  return fallback
}


/**
 * 球員在這一格的姿態（同 Scene3D 的 getLocalPoseFrame）：不超過這格的
 * 最後一個有效姿態；還沒走到第一個有效姿態就用第一個
 */
export function playerPoseAtFrame(player, frame) {
  const frames = player?.frames
  if (!frames?.length) return null

  const localFrame = frame - (player.start_frame || 0)
  let best = null

  for (const item of frames) {
    if ((item.local_frame ?? 0) > localFrame) break
    if (item.valid === false) continue
    best = item
  }

  return best || frames.find(item => item.valid !== false) || null
}


// 亮度對齊取樣的地板格點：接縫兩側各 1.5 m、單打邊線內（兩台都拍得到）
export const GAIN_SAMPLE_POINTS = (() => {
  const points = []
  for (let x = -2.4; x <= 2.41; x += 0.6) {
    for (let z = -1.5; z <= 1.51; z += 0.5) {
      points.push([x, FLOOR_Y, z])
    }
  }
  return points
})()


/**
 * 兩台在同一批地板點的顏色 → 各自的 RGB 增益，讓兩台都往兩者的平均靠。
 * samples：[[rgbA, rgbB], ...]（0~255）。用中位數，球員剛好踩在取樣點上
 * 也不會帶歪。樣本太少回傳 null
 */
export function computeGains(samples, { min = 0.7, max = 1.4 } = {}) {
  if (samples.length < 6) return null

  const gains = [[1, 1, 1], [1, 1, 1]]

  for (let channel = 0; channel < 3; channel += 1) {
    const ratios = samples
      .map(([a, b]) => (a[channel] + 1) / (b[channel] + 1))
      .sort((first, second) => first - second)
    const ratio = ratios[Math.floor(ratios.length / 2)]
    // A × gainA = B × gainB = 兩者的幾何平均
    const root = Math.sqrt(ratio)
    gains[0][channel] = Math.min(max, Math.max(min, 1 / root))
    gains[1][channel] = Math.min(max, Math.max(min, root))
  }

  return gains
}


/**
 * 地板的代表色（0~1，已乘上增益）：兩台都被球員擋住、看不到地板時拿來填。
 * 各通道取中位數，避開剛好踩在取樣點上的球員
 */
export function floorColor(samples, gains) {
  if (samples.length < 6) return null

  return [0, 1, 2].map(channel => {
    const values = samples
      .flatMap(([a, b]) => [a[channel] * gains[0][channel], b[channel] * gains[1][channel]])
      .sort((first, second) => first - second)
    return values[Math.floor(values.length / 2)] / 255
  })
}
