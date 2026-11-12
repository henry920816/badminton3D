// 3D 場景顯示的那條球軌跡怎麼算：從 useRallyBallData.js 搬出來的純函式，
// 不碰 React 與 store，匯出時可以在元件外對每個 rally 算出和 3D 場景同一份軌跡
import {
  PAIRWISE_FLIGHT_OPTIONS,
  buildBallFlightPath,
} from './ballPath.js'
import {
  SMOOTHING_LEVELS,
  enforceForwardFlight,
  fitFlightPlanes,
  fillShortGaps,
  filterPairwisePoints,
  fitSingleViewPoints,
  overlayPhysicalFlights,
  projectOntoFlightPlanes,
  removeSpikes,
  smoothBallTrajectory,
  snapSingleViewPoints,
} from './mergeBallTrajectory.js'
import { imagePointToRay } from './cameraProjection.js'
import { acceptTwoCameraContacts } from './contactSides.js'
import { simulateMissingFrames, splitHeldBeforeServe } from './simulateGaps.js'

export { PAIRWISE_FLIGHT_OPTIONS, SMOOTHING_LEVELS }


/**
 * 只在球夠近時才拿來重建 3D 的相機：{ 相機編號: 公尺 }。
 *
 * cam 3、4 在底線後順著球場長邊看。match 1 前 30 個 rally 實測，用不含
 * 3、4 的重建點（3 台以上）當真值，標註視線到真值的距離中位數：
 *   cam 3：4 公尺內 10~11、5~7 公尺 7~8、7 公尺以外 13~21 公分
 *   cam 4：4~5 公尺 5（樣本少）、5~7 公尺 11、7 公尺以外 19~42 公分
 *   側邊相機（例如 cam 1、6）：1.3~2.4 公分，不隨距離變
 * 即使在最近的範圍，3、4 也比側邊差好幾倍，所以只取它們誤差最小的範圍。
 *
 * 和完全不用 3、4 比（前 8 個 rally，每次留一台側邊相機不參與重建，看
 * 重建點在那台的重投影）：2 組以上的重建格數 6306 → 6960（+10%），同一批
 * 格子的誤差 11.1 → 11.2 px 不變；上限放寬到兩台都 7 公尺時格數 7244、
 * 誤差也一樣，但 cam 4 自己在 5 公尺外的誤差加倍，不放寬；完全不設限
 * 時格數 8064，但誤差變 12.3 px（p90 38 → 40）。
 *
 * 兩兩重建（含只有 2 台的格子）和只有 1 台的格子都套用；時間軸的各視角
 * 距離 / 速度仍然畫全部相機，方便比對。
 */
export const RECONSTRUCTION_CAMERA_MAX_DISTANCE = { 3: 7, 4: 5 }


// 相機組合少於這個數的格子不拿來偵測擊球：只有 1 組時，
// 和 ball_traj 的差距 p90 達 9 公尺
export const MIN_PAIRWISE_PAIRS = 2


/**
 * 純 2D 軌跡要不要多用幾種 2D 標註較少的格子（store 的 extraViewLevel）：
 *   0 只用 2 組以上相機組合的重建點
 *   1 再加只有 2 台相機拍到的格子（只配得出 1 組，後端已要求兩台的
 *     重投影都在 12 px 內）
 *   2 再加只有 1 台相機拍到的格子，把先驗位置移到那條視線上（見
 *     fitSingleViewPoints）
 * 兩種都要在球場範圍內、也要和前後鄰點的飛行弧接得上（同重建點的檢查）。
 * 2 台的點也拿去偵測擊球（純 2D 軌跡時，見 detectionPoints）；1 台的點
 * 只有視線、沒有位置，不拿去偵測。
 *
 * 以下是完全不用 cam 3、4 時量的（現在改成只在球夠近時用，見
 * RECONSTRUCTION_CAMERA_MAX_DISTANCE）。match 1 前 30
 * 個 rally 實測（8995 格）：2 台的 543 格在球場內，521 格通過；1 台的
 * 1377 格裡 402 格通過（其餘大多離軌跡好幾公尺，是誤偵測）。
 *   - 拿 3 台以上的格子任取 2 台重建，和共識點差 med 4.4 / p90 14 公分
 *   - 藏掉 30 格重建點、用其中 1 台的標註補回：和共識點的距離從接縫後
 *     先驗的 med 4.9 / p90 9.7 變成 4.4 / 9.2 公分（但共識點本身含那台的
 *     標註，偏向補點）；其他相機的重投影誤差 10.6 → 11.9 px，略差。
 *     含 cam 3、4 時補點明顯變差（p90 11 → 19 公分）
 */
export const EXTRA_VIEW_LEVELS = [
  { label: '關', twoCamera: false, singleCamera: false },
  { label: '2 台', twoCamera: true, singleCamera: false },
  { label: '2 台 + 1 台', twoCamera: true, singleCamera: true },
]

// 球場在 raw 座標的範圍：x 是寬、z 是長，y 朝下、地板在 y = 0.5
const COURT_HALF_WIDTH = 3.05
const COURT_HALF_LENGTH = 6.7
const COURT_FLOOR_Y = 0.5

// 出界球會飛到線外一點（ball_traj 最遠到底線外約 1 公尺），貼線的
// 出界球不要丟。match 1 實測：2 組相機的點落在這個範圍外的，和
// ball_traj 差距中位數 5 公尺，全是錯的重建；範圍內的只差 18 公分
const COURT_MARGIN = 0.5

// 地板以下容許的誤差、以及往上最高多少公尺
const COURT_FLOOR_TOLERANCE = 0.2
const COURT_MAX_HEIGHT = 12


export function isInsideCourt(point) {
  return (
    Math.abs(point.x) <= COURT_HALF_WIDTH + COURT_MARGIN
    && Math.abs(point.z) <= COURT_HALF_LENGTH + COURT_MARGIN
    && point.y <= COURT_FLOOR_Y + COURT_FLOOR_TOLERANCE
    && point.y >= COURT_FLOOR_Y - COURT_MAX_HEIGHT
  )
}


export function collectRangePoints(trajByFrame, startFrame, endFrame) {
  if (startFrame == null || endFrame == null) return []

  const points = []

  for (let frame = startFrame; frame <= endFrame; frame += 1) {
    const point = trajByFrame.get(frame)

    if (point) points.push(point)
  }

  return points
}


/**
 * 純 2D 模式：只用 2D 重建與物理擬合，完全不讀 ball_traj。
 *   1. 重建點（2 組以上，加上補點設定的 2 台）檢查：飛行分析的跳點、
 *      離前後鄰點的弧超過 0.5 公尺的剔除（見 filterPairwisePoints）
 *   2. 每段飛行用重建點擬合物理軌跡，接得起來就補中間沒有重建點的格子
 *      （overlayPhysicalFlights），段頭段尾再沿著軌跡往外推最多
 *      PURE_EXTRAPOLATE_FRAMES 格；切段只用重建點偵測到的擊球
 *   2b. 還空著、前後都有點的短空檔（不超過 PURE_FILL_GAP 格）用兩側的點
 *      擬合二次曲線補（fillShortGaps）—— 物理擬合接不起來的段也補得到
 *   5. 剩下的格子不管把握多少都盡量模擬（simulateMissingFrames）：拆段
 *      或放寬的物理擬合、往擊球推並交接、往外推到落地、重力拋物線接起來。
 *      放在平滑之後，模擬的點不會透過平滑影響真的重建點
 *   3. 補點設定到 1 台時，物理擬合補出來的格子再用那台的標註視線修正
 *   4. 平滑照設定；再做鉛直面、不回飛、去閃電
 * 沒有重建點、也不在接得起來的飛行段中間的格子沒有位置（不顯示）。
 *
 * 物理模型（physicsModel）關掉時只做 1 和平滑：只畫通過檢查的重建點，
 * 沒有重建點的格子空著，也不做鉛直面、不回飛、去閃電。1 台補點要拿
 * 物理擬合補出來的位置當先驗，所以也一起不做。
 */
// 純 2D 模式補空檔的範圍。match 1 前 30 個 rally，藏掉真的有重建點的格子、
// 看補回來和原本差多少（中位數 / p90，公分）：
//   內插（二次曲線）：空 2 格 2.5 / 6.2、4 格 2.9 / 7.0、6 格 3.4 / 8.6、
//     8 格 4.3 / 10.7、10 格 4.4 / 11.4、12 格 4.6 / 11.6；6 格以內和物理
//     擬合一樣或更好，更長時物理擬合較好（10 格 4.0 / 7.5），但會走到這一步
//     的正是物理擬合接不起來的段
//   外推（物理擬合）：擊球前 5 格內 7.3 / 16、擊球後 5 格內 8.5 / 19.5；
//     推到 10 格時偶爾會飛掉（p90 83），局部二次曲線外推更差
export const PURE_FILL_GAP = 10
export const PURE_EXTRAPOLATE_FRAMES = 5


export function buildPure2DTrace({
  observations,
  singleViewObservations,
  flightPath,
  fps,
  physicsModel,
  smoothingLevel,
  startFrame,
  endFrame,
}) {
  if (!observations.length) return { final: [], mode: 'pure_no_2d' }

  // 擊球、跳點只用重建點那次的飛行分析；沒有的話（只有 2 台的點）整段當一段
  const contacts = flightPath.fromPairwise ? flightPath.contacts : []
  const outlierFrames = new Set(flightPath.fromPairwise ? flightPath.outliers.map(entry => entry.frame) : [])
  const halfWindow = SMOOTHING_LEVELS[smoothingLevel]?.halfWindow ?? 0

  const reconstructed = filterPairwisePoints(observations, outlierFrames, contacts)

  if (!physicsModel) {
    const smoothed = smoothBallTrajectory(reconstructed, contacts, { halfWindow })

    return {
      final: smoothed,
      mode: 'pure',
      physicsModel: false,
      outlierFrames,
      planeByFrame: new Map(),
      stages: { withSingles: reconstructed, projected: reconstructed, smoothed, snapped: smoothed },
    }
  }

  // rally 開頭拿在手上的點照樣畫，但不拿去擬合飛行（見 splitHeldBeforeServe）
  const flightObservations = splitHeldBeforeServe(observations).flight

  const withPhysics = fillShortGaps(
    overlayPhysicalFlights(reconstructed, flightObservations, fps, contacts, [], {
      extrapolateFrames: PURE_EXTRAPOLATE_FRAMES,
      isInside: isInsideCourt,
      // 第一個飛行的點之前是發球前，球在手上
      noExtrapolateBefore: Math.min(...flightObservations.map(point => point.frame)),
    }),
    contacts,
    PURE_FILL_GAP,
  )

  const planeByFrame = fitFlightPlanes(withPhysics, contacts)

  let withSingles = withPhysics

  if (singleViewObservations.length) {
    const singles = fitSingleViewPoints(withPhysics, singleViewObservations, {
      contacts,
      isInside: isInsideCourt,
      planeAt: frame => planeByFrame.get(frame),
      priorSources: ['physics', 'interp'],
    })

    if (singles.length) {
      const singleByFrame = new Map(singles.map(point => [point.frame, point]))
      withSingles = withPhysics.map(point => singleByFrame.get(point.frame) || point)
    }
  }

  const projected = planeByFrame.size ? projectOntoFlightPlanes(withSingles, planeByFrame) : withSingles
  const smoothed = smoothBallTrajectory(projected, contacts, { halfWindow })
  const snapped = snapSingleViewPoints(smoothed)

  // 最後才把還空著的格子盡量模擬出來：放在平滑之後，模擬的點才不會
  // 透過平滑把真的重建點拉走
  // 不回飛先只對真的資料做，模擬之後再做一次、但只讓模擬的點讓開
  const forward = enforceForwardFlight(snapped, contacts)
  const simulated = simulateMissingFrames({
    points: forward,
    observations: flightObservations,
    contacts,
    fps,
    rangeStart: startFrame,
    rangeEnd: endFrame,
  })
  const forwardAgain = enforceForwardFlight(simulated, contacts, [], {
    weightOf: point => (point.source === 'simulated' ? 1 : 1e6),
  })
  // 最後保證沒有閃電（見 removeSpikes）
  const final = removeSpikes(forwardAgain)

  return {
    final,
    mode: 'pure',
    physicsModel: true,
    outlierFrames,
    planeByFrame,
    // 模擬的點不在這些中間結果裡，說明時從 final 認（source 'simulated'）
    stages: { withSingles, projected, smoothed, snapped },
  }
}


// 3D 場景畫的兩兩重建軌跡也用這一批，看到的就是擊球偵測看到的
export function selectPairwisePoints(rawPoints) {
  return (rawPoints || [])
    .filter(point => point.pair_count >= MIN_PAIRWISE_PAIRS && isInsideCourt(point))
}


// 只有 2 台相機拍到的格子：只配得出 1 組。3 台以上卻只有 1 組互相
// 同意的不算，那是標註彼此矛盾
export function selectTwoCameraPoints(rawPoints) {
  return (rawPoints || [])
    .filter(point => point.pair_count === 1 && point.camera_count === 2 && isInsideCourt(point))
}


export function buildProjectionByCamera(cameras) {
  return new Map(
    (cameras || [])
      .filter(camera => camera?.projection?.intrinsic && camera?.projection?.extrinsic)
      .map(camera => [Number(camera.index), camera.projection]),
  )
}


// 只有 1 台相機看得到球、也沒有重建點的格子，換成那台相機的視線
export function buildSingleViewObservations(labels, rawPoints, projectionByCamera) {
  if (labels.status !== 'ready') return []

  const pairwiseFrames = new Set((rawPoints || []).map(point => point.frame))
  const labelsByFrame = new Map()

  for (const label of labels.points) {
    if (Number(label.visibility) !== 1) continue
    if (!projectionByCamera.has(Number(label.camera_index))) continue
    if (!labelsByFrame.has(label.frame)) labelsByFrame.set(label.frame, [])
    labelsByFrame.get(label.frame).push(label)
  }

  const observations = []

  for (const [frame, frameLabels] of labelsByFrame) {
    if (pairwiseFrames.has(frame)) continue

    // 只在球夠近時才用的相機（cam 3、4）沒有重建點時多半是太遠了：
    // 它和另一台一起拍到時，那一格算成只有另一台；只有它拍到時才用
    // 它，並在補點時檢查距離
    const unlimited = frameLabels.filter(label => !(label.camera_index in RECONSTRUCTION_CAMERA_MAX_DISTANCE))
    const candidates = unlimited.length ? unlimited : frameLabels
    if (candidates.length !== 1) continue

    const label = candidates[0]
    const cameraIndex = Number(label.camera_index)
    const ray = imagePointToRay(label.x, label.y, projectionByCamera.get(cameraIndex))

    if (ray) {
      observations.push({
        frame,
        cameraIndex,
        ray,
        maxDistance: RECONSTRUCTION_CAMERA_MAX_DISTANCE[cameraIndex],
      })
    }
  }

  return observations
}


// 擊球偵測用的點：純 2D 軌跡用了 2 台相機的點時，偵測也要用同一批。
// 切段（擊球）和被切段的點必須是同一批：只用 2 組以上的點偵測時，
// 這種點中斷的地方（例如 match 69 第 1 個 rally 432 之後下一個在 497）
// 擊球後沒有點，回擊偵測不到，2 台的點卻已經畫出折返，鉛直面、內插、
// 不回飛、平滑就會跨過擊球，把軌跡壓平又拉歪
export function selectDetectionPoints({ pure, extraViews, pairwisePoints, twoCameraPoints }) {
  if (!pure || !extraViews.twoCamera || !twoCameraPoints.length) return pairwisePoints

  return [...pairwisePoints, ...twoCameraPoints].sort((a, b) => a.frame - b.frame)
}


export function buildFlightPath({ pairwiseStatus, detectionPoints, pairwisePoints, points, fps }) {
  if (pairwiseStatus === 'loading') return { contacts: [], outliers: [], fromPairwise: false }

  if (detectionPoints.length) {
    const analysis = buildBallFlightPath(detectionPoints, fps, PAIRWISE_FLIGHT_OPTIONS)

    // 用了 2 台的點：只靠它們才抓到的擊球要換邊或方向對才採用
    // （見 contactSides.js），2 台的點雜訊大，會多出假擊球
    const contacts = detectionPoints === pairwisePoints
      ? analysis.contacts
      : acceptTwoCameraContacts(
          analysis.contacts,
          pairwisePoints.length
            ? buildBallFlightPath(pairwisePoints, fps, PAIRWISE_FLIGHT_OPTIONS).contacts
            : [],
          detectionPoints,
        )

    return {
      ...analysis,
      fromPairwise: true,
      contacts: contacts.map(contact => ({
        ...contact,
        anchor: contact.lastPositionBefore,
      })),
    }
  }

  // 這段沒有 2D 標註（或後端拿不到）才退回 ball_traj。沒有 anchor，
  // 球拍只轉拍面法線
  return { ...buildBallFlightPath(points, fps), fromPairwise: false }
}


// 顯示用的軌跡。trace 除了最後的結果，也留下每一步的中間結果
// （stages），讓 buildBallProvenance 說明每一格的位置是怎麼來的
export function buildTrace({
  repairMode,
  trajectorySource,
  pairwiseStatus,
  extraViews,
  twoCameraPoints,
  singleViewObservations,
  pairwisePoints,
  flightPath,
  fps,
  physicsModel,
  smoothingLevel,
  startFrame,
  endFrame,
  points,
}) {
  if (repairMode) return { final: points, mode: 'repair' }
  if (trajectorySource !== 'pure2d') return { final: points, mode: 'ball_traj' }
  if (pairwiseStatus === 'loading') return { final: [], mode: 'pure_loading' }

  // 沒有 2 組以上的重建點時，只要還有 2 台或 1 台的點就照樣算；
  // 那時沒有重建點偵測的擊球，整段當一段（見 buildPure2DTrace）
  const extraPoints = extraViews.twoCamera ? twoCameraPoints : []
  const hasSingles = extraViews.singleCamera && singleViewObservations.length > 0

  return buildPure2DTrace({
    observations: [...pairwisePoints, ...extraPoints],
    singleViewObservations: hasSingles ? singleViewObservations : [],
    flightPath,
    fps,
    physicsModel,
    smoothingLevel,
    startFrame,
    endFrame,
  })
}


/**
 * 在元件外算一個 rally 顯示用的 3D 軌跡：依序做 useRallyBallDataValue 的
 * 每一步，結果和 3D 場景畫的同一份。不在修復模式、兩兩重建已經拿到。
 *   trajByFrame：frame → ball_traj 的點
 *   rawPairwisePoints：usePairwiseBallPoints 的 points（fetchPairwiseBallPoints 的回傳值）
 *   labels：{ status: 'ready', points }，points 是 fetchRangeLabels 的回傳值
 *   settings：store 的 trajectoryDisplaySource、displaySmoothingLevel、
 *     extraViewLevel、usePhysicsModel
 */
export function computeRallyTrace({
  trajByFrame,
  rawPairwisePoints,
  labels,
  cameras,
  fps,
  startFrame,
  endFrame,
  settings: { trajectorySource, smoothingLevel, extraViewLevel, physicsModel },
}) {
  const repairMode = false
  const pairwiseStatus = 'ready'
  const extraViews = EXTRA_VIEW_LEVELS[extraViewLevel] || EXTRA_VIEW_LEVELS[0]

  const points = collectRangePoints(trajByFrame, startFrame, endFrame)
  const pairwisePoints = selectPairwisePoints(rawPairwisePoints)
  const twoCameraPoints = selectTwoCameraPoints(rawPairwisePoints)
  const projectionByCamera = buildProjectionByCamera(cameras)
  const singleViewObservations = buildSingleViewObservations(labels, rawPairwisePoints, projectionByCamera)
  const detectionPoints = selectDetectionPoints({
    pure: trajectorySource === 'pure2d' && !repairMode,
    extraViews,
    pairwisePoints,
    twoCameraPoints,
  })
  const flightPath = buildFlightPath({ pairwiseStatus, detectionPoints, pairwisePoints, points, fps })

  const trace = buildTrace({
    repairMode,
    trajectorySource,
    pairwiseStatus,
    extraViews,
    twoCameraPoints,
    singleViewObservations,
    pairwisePoints,
    flightPath,
    fps,
    physicsModel,
    smoothingLevel,
    startFrame,
    endFrame,
    points,
  })

  return { final: trace.final, mode: trace.mode }
}
