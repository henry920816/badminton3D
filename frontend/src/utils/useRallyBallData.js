import { createContext, createElement, useContext, useMemo } from 'react'
import { useAppStore } from '../store.js'
import { toThreeVector } from './ballPath.js'
import { buildBallProvenance } from './ballProvenance.js'
import {
  EXTRA_VIEW_LEVELS,
  buildFlightPath,
  buildProjectionByCamera,
  buildSingleViewObservations,
  buildTrace,
  collectRangePoints,
  isInsideCourt,
  selectDetectionPoints,
  selectPairwisePoints,
  selectTwoCameraPoints,
} from './rallyTrace.js'
import {
  useBall2DRangeLabels,
  usePairwiseBallPoints,
} from './usePairwiseBallPoints.js'


// 純 2D 軌跡的補點設定，選單用（定義與實測見 rallyTrace.js）
export { EXTRA_VIEW_LEVELS }


/**
 * 目前在看的 frame 範圍：有 in/out 選取就用選取範圍，否則用目前
 * （或下一個）rally。沒有 rally 時兩者都是 null。
 */
export function useRallyFrameRange() {
  const selection = useAppStore(state => state.selection)
  const fps = useAppStore(state => state.fps) || 60
  const rallies = useAppStore(state => state.rallies) || []
  const currentFrame = useAppStore(state => state.currentFrame)

  return useMemo(
    () => {
      const inTime = selection.inTime
      const outTime = selection.outTime

      // 使用者拉了 in/out 就以選取範圍為準
      if (inTime != null && outTime != null) {
        return {
          startFrame: Math.max(
            0,
            Math.floor(Math.min(inTime, outTime) * fps),
          ),
          endFrame: Math.max(
            0,
            Math.ceil(Math.max(inTime, outTime) * fps),
          ),
        }
      }

      const sortedRallies = [...rallies].sort(
        (first, second) => first.start_frame - second.start_frame,
      )

      const targetRally = sortedRallies.find(
        rally => currentFrame <= rally.end_frame,
      )

      if (!targetRally) return { startFrame: null, endFrame: null }

      return {
        startFrame: targetRally.start_frame,
        endFrame: targetRally.end_frame,
      }
    },
    [selection.inTime, selection.outTime, fps, currentFrame, rallies],
  )
}


/**
 * 目前要顯示的那段球軌跡，以及那段裡推算出來的擊球位置。整個 app 只在
 * RallyBallDataProvider 算一次，各元件用 useRallyBallData 讀同一份。
 *
 * 軌跡線畫的是 ball_traj，擊球卻是用 2D 標註兩兩重建的 3D 點去猜：
 * ball_traj 不一定準，而擊球前球最慢，2D 標註在那裡相對準。
 * 每次擊球的 anchor 是擊球前最後一格的重建點，球拍拍面中心要對準它。
 *
 * displayPoints 是 3D 場景、影片 3D→2D 疊圖與時間軸 3D 參考顯示用的軌跡：
 * 選了純 2D 就是 buildPure2DTrace 的結果，選了 ball_traj 或在修復模式時
 * 就是 ball_traj —— 修復模式改的是 ball_traj 的點，那時要看到、點得到的
 * 就是它。
 */
function useRallyBallDataValue() {
  const fps = useAppStore(state => state.fps) || 60
  const matchId = useAppStore(state => state.matchId)
  const trajByFrame = useAppStore(state => state.trajByFrame)
  const trajectoryDisplaySource = useAppStore(state => state.trajectoryDisplaySource)
  const repairMode = useAppStore(state => state.repairMode)
  const smoothingLevel = useAppStore(state => state.displaySmoothingLevel)
  const extraViewLevel = useAppStore(state => state.extraViewLevel)
  const extraViews = EXTRA_VIEW_LEVELS[extraViewLevel] || EXTRA_VIEW_LEVELS[0]
  const cameras = useAppStore(state => state.cameras)
  const physicsModel = useAppStore(state => state.usePhysicsModel)
  const { startFrame, endFrame } = useRallyFrameRange()

  const points = useMemo(
    () => collectRangePoints(trajByFrame, startFrame, endFrame),
    [trajByFrame, startFrame, endFrame],
  )

  const pairwise = usePairwiseBallPoints(matchId, startFrame, endFrame)

  const pairwisePoints = useMemo(
    () => selectPairwisePoints(pairwise.points),
    [pairwise],
  )

  const twoCameraPoints = useMemo(
    () => selectTwoCameraPoints(pairwise.points),
    [pairwise],
  )

  const projectionByCamera = useMemo(
    () => buildProjectionByCamera(cameras),
    [cameras],
  )

  // 1 台相機的格子要各相機的 2D 標註；相機還沒載入時不抓（會快取成空）
  const labels = useBall2DRangeLabels(
    extraViews.singleCamera && projectionByCamera.size ? matchId : null,
    startFrame,
    endFrame,
  )

  const singleViewObservations = useMemo(
    () => buildSingleViewObservations(labels, pairwise.points, projectionByCamera),
    [labels, pairwise, projectionByCamera],
  )

  const detectionPoints = useMemo(
    () => {
      const pure = trajectoryDisplaySource === 'pure2d' && !repairMode

      return selectDetectionPoints({ pure, extraViews, pairwisePoints, twoCameraPoints })
    },
    [trajectoryDisplaySource, repairMode, extraViews, pairwisePoints, twoCameraPoints],
  )

  const flightPath = useMemo(
    () => buildFlightPath({ pairwiseStatus: pairwise.status, detectionPoints, pairwisePoints, points, fps }),
    [pairwise.status, detectionPoints, pairwisePoints, points, fps],
  )

  const trace = useMemo(
    () => buildTrace({
      repairMode,
      trajectorySource: trajectoryDisplaySource,
      pairwiseStatus: pairwise.status,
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
    }),
    [
      trajectoryDisplaySource,
      repairMode,
      smoothingLevel,
      extraViews,
      physicsModel,
      flightPath,
      pairwisePoints,
      twoCameraPoints,
      singleViewObservations,
      pairwise.status,
      fps,
      startFrame,
      endFrame,
      points,
    ],
  )

  const displayPoints = trace.final

  // 每一格的位置怎麼來的，3D 場景下方的說明列用
  const provenance = useMemo(
    () => buildBallProvenance({
      trace,
      rawPairwise: pairwise.points || [],
      singleViewObservations,
      contacts: flightPath.contacts,
      settings: { extraViews, isInsideCourt },
    }),
    [trace, pairwise, singleViewObservations, flightPath, extraViews],
  )

  // 球拍拍面中心對準的點：顯示的是純 2D 軌跡時，用擊球前最後一格「畫出來
  // 的球」，鉛直面、不回飛移動了那一格也一樣對得上；顯示 ball_traj 時
  // 照舊對準重建點（ball_traj 不一定準）
  const contacts = useMemo(
    () => {
      if (displayPoints === points) return flightPath.contacts

      const displayByFrame = new Map(displayPoints.map(point => [point.frame, point]))

      return flightPath.contacts.map((contact) => {
        const shown = displayByFrame.get(contact.lastFrameBefore)

        return shown && contact.anchor ? { ...contact, anchor: toThreeVector(shown) } : contact
      })
    },
    [displayPoints, points, flightPath],
  )

  // 依 frame 查顯示用的球位置：rally 範圍內用 displayPoints，範圍外用
  // ball_traj（純 2D 模式不用，範圍外就沒有）
  const pureMode = trace.mode.startsWith('pure')
  const displayLookup = useMemo(
    () => {
      const displayByFrame = new Map(displayPoints.map(point => [point.frame, point]))
      const inRange = frame => startFrame != null && frame >= startFrame && frame <= endFrame

      return {
        get: frame => {
          if (inRange(frame)) return displayByFrame.get(frame)
          return pureMode ? undefined : trajByFrame.get(frame)
        },
      }
    },
    [displayPoints, trajByFrame, startFrame, endFrame, pureMode],
  )

  const pairwiseStatus = pairwise.status

  // 播放時每格都會重新 render（useRallyFrameRange 看 currentFrame），
  // 內容沒變就沿用同一個物件，讀這份資料的元件才不會跟著每格重畫
  return useMemo(
    () => ({
      points,
      displayPoints,
      displayLookup,
      provenance,
      pairwisePoints,
      pairwiseStatus,
      projectionByCamera,
      contacts,
      flightPath,
      startFrame,
      endFrame,
    }),
    [
      points,
      displayPoints,
      displayLookup,
      provenance,
      pairwisePoints,
      pairwiseStatus,
      projectionByCamera,
      contacts,
      flightPath,
      startFrame,
      endFrame,
    ],
  )
}


const RallyBallDataContext = createContext(null)


/**
 * 算一次目前 rally 的球軌跡（useRallyBallDataValue），放進 context。
 * 純 2D 的重建、補點、平滑整串不便宜，各元件各算一次會重複好幾倍。
 */
export function RallyBallDataProvider({ children }) {
  const value = useRallyBallDataValue()

  return createElement(RallyBallDataContext.Provider, { value }, children)
}


export function useRallyBallData() {
  const value = useContext(RallyBallDataContext)

  if (!value) throw new Error('useRallyBallData 要在 RallyBallDataProvider 裡面用')

  return value
}


/**
 * 依 frame 查顯示用的球位置（{ get(frame) }）：目前 rally 範圍內用
 * displayPoints（可能是純 2D 補點、平滑過的），範圍外用 ball_traj。
 * 影片疊圖和時間軸拿它，看到的就是 3D 場景畫的那一份。
 */
export function useDisplayTrajectoryLookup() {
  return useRallyBallData().displayLookup
}
