import { useEffect, useMemo, useState } from 'react'

import { api } from '../api.js'
import { useAppStore } from '../store.js'
import { getImagePointFromPointer } from './drawProjectionOverlay.js'
import { computeEpipolarGuide, evaluateGuideError } from './epipolarGuide.js'
import { findAdjacentFrame } from './reviewQueue.js'
import { planSnapToPoint } from './snapToPoint.js'
import { useBall2DRangeLabels } from './usePairwiseBallPoints.js'
import { useRallyFrameRange } from './useRallyBallData.js'
import { useRallyNavigation } from './useRallyNavigation.js'
import { useReviewQueue } from './useReviewQueue.js'


/**
 * 影片面板的 2D 標註修正：在影片上點出這格羽球的正確位置（或標成看不見），
 * 存在獨立的修正表，原始標註不動。其他相機的標註畫成極線當參考，
 * 並算出修正點和參考視角的三角化誤差。
 *
 * onEnterMode：進入修正模式時要一起做的事（例如退出 2D 修復模式）。
 */
export function useCorrection2D({
  matchId,
  currentFrame,
  setCurrentFrame,
  setPlaying,
  activeCamera,
  activeCameraParams,
  projectionAvailable,
  safeCameras,
  activeBall2DMap,
  ball2DByCameraFrame,
  overlayCanvasRef,
  videoWrapRef,
  videoRef,
  onEnterMode,
}) {
  // 2D 標註修正：修正存在獨立的表，原始資料不會被改動
  const [
    correction2DMode,
    setCorrection2DMode,
  ] = useState(false)

  const [
    correction2DSaving,
    setCorrection2DSaving,
  ] = useState(false)

  const [
    correction2DError,
    setCorrection2DError,
  ] = useState('')

  const [
    correction2DAdvance,
    setCorrection2DAdvance,
  ] = useState(false)

  const ball2DCorrections = useAppStore(
    state => state.ball2DCorrections
  )

  const activeCorrectionMap = useMemo(
    () => (
      ball2DCorrections.get(
        Number(activeCamera?.index),
      )
      || null
    ),
    [
      ball2DCorrections,
      activeCamera,
    ],
  )

  const activeCorrection = (
    activeCorrectionMap?.get(currentFrame)
    || null
  )

  // 這格的原始標註：有修正時取修正紀錄附的原始值；沒有修正時，
  // 畫面上的 2D 點不論來源都等於原始值
  const activeOriginal2D = (
    activeCorrection
      ? activeCorrection.original
      : activeBall2DMap?.get(currentFrame) || null
  )

  // 2D 修正的參考視角：其他相機在這格有標註就預設拿來畫極線，
  // 使用者覺得哪台標錯就點掉（存的是排除的相機編號）
  const [
    correction2DExcludedIndices,
    setCorrection2DExcludedIndices,
  ] = useState([])

  const toggleCorrection2DReference = cameraIndex => {
    setCorrection2DExcludedIndices(
      previous => (
        previous.includes(cameraIndex)
          ? previous.filter(index => index !== cameraIndex)
          : [...previous, cameraIndex]
      ),
    )
  }

  // 這段 rally 所有相機的標註（時間軸的標註一致軌道也用同一份快取）
  const {
    startFrame: correctionRangeStart,
    endFrame: correctionRangeEnd,
  } = useRallyFrameRange()

  const correctionRangeLabels = useBall2DRangeLabels(
    correction2DMode ? matchId : null,
    correctionRangeStart,
    correctionRangeEnd,
  )

  // 待修清單：標註一致超過時間軸上那條門檻線的格子，照時間一格一格修
  const reviewQueue = useReviewQueue(correction2DMode)
  const fps = useAppStore(state => state.fps) || 50
  const { goNextRally } = useRallyNavigation(fps)

  const reviewSummary = useMemo(
    () => {
      if (!correction2DMode) return null

      const { frames } = reviewQueue
      const position = frames.indexOf(currentFrame)

      return {
        status: reviewQueue.status,
        threshold: reviewQueue.threshold,
        total: frames.length,
        // 目前這格在清單裡的第幾個（1 起算），不在清單裡是 null
        position: position === -1 ? null : position + 1,
        underViewedCount: reviewQueue.underViewedFrames.length,
        prevFrame: findAdjacentFrame(frames, currentFrame, -1),
        nextFrame: findAdjacentFrame(frames, currentFrame, 1),
      }
    },
    [
      correction2DMode,
      reviewQueue,
      currentFrame,
    ],
  )

  const goToReviewFrame = direction => {
    const target = direction < 0 ? reviewSummary?.prevFrame : reviewSummary?.nextFrame

    if (target == null) return

    setPlaying(false)
    setCurrentFrame(target)
  }

  // 這格看不出來、不想修：這次不再列入待修，接著跳下一個
  const skipReviewFrame = () => {
    useAppStore.getState().skipReviewFrame(currentFrame)
    goToReviewFrame(1)
  }

  // 含標成看不見的（visibility 0），參考視角才分得出「看不見」和「沒有標註」
  const correctionRangeLabelByKey = useMemo(
    () => new Map(
      (correctionRangeLabels.points || []).map(point => [
        `${point.frame}:${Number(point.camera_index)}`,
        point,
      ]),
    ),
    [
      correctionRangeLabels.points,
    ],
  )

  // 每台相機在這格能不能當參考：參考點是那台的修正值，沒修正就用原始標註
  const correction2DReferenceOptions = useMemo(
    () => {
      if (!correction2DMode) return []

      const activeIndex = Number(activeCamera?.index)

      return safeCameras
        .filter(camera => (
          Number.isInteger(Number(camera.index))
          && Number(camera.index) !== activeIndex
          && camera.has_ball_2d
        ))
        .map(camera => {
          const cameraIndex = Number(camera.index)
          const selected = !correction2DExcludedIndices.includes(cameraIndex)
          const params = camera.projection
          const correction = ball2DCorrections.get(cameraIndex)?.get(currentFrame) || null
          const point = (
            correction
            || correctionRangeLabelByKey.get(`${currentFrame}:${cameraIndex}`)
            || ball2DByCameraFrame.get(cameraIndex)?.get(currentFrame)
            || null
          )

          let status = 'ok'

          if (!params?.intrinsic || !params?.extrinsic) status = 'noParams'
          else if (!point && correctionRangeLabels.status === 'loading') status = 'loading'
          else if (!point) status = 'none'
          else if (Number(point.visibility) !== 1) status = 'hidden'

          return {
            cameraIndex,
            label: camera.label || camera.id,
            params,
            selected,
            status,
            corrected: Boolean(correction),
            reference: (
              status === 'ok'
                ? { cameraIndex, params, u: Number(point.x), v: Number(point.y) }
                : null
            ),
          }
        })
    },
    [
      correction2DMode,
      activeCamera,
      safeCameras,
      correction2DExcludedIndices,
      ball2DCorrections,
      correctionRangeLabelByKey,
      correctionRangeLabels.status,
      ball2DByCameraFrame,
      currentFrame,
    ],
  )

  // 參考點優先用修正值，所以每台相機的修正都要載入
  useEffect(
    () => {
      if (
        !correction2DMode
        || matchId == null
      ) {
        return undefined
      }

      let cancelled = false

      for (const camera of safeCameras) {
        const cameraIndex = Number(camera.index)

        if (
          !camera.has_ball_2d
          || !Number.isInteger(cameraIndex)
          || useAppStore.getState().ball2DCorrections.has(cameraIndex)
        ) {
          continue
        }

        api.getBall2DCorrections(matchId, cameraIndex)
          .then(list => {
            if (!cancelled) {
              useAppStore.getState().setBall2DCorrections(cameraIndex, list)
            }
          })
          .catch(error => {
            if (!cancelled) setCorrection2DError(error?.message || String(error))
          })
      }

      return () => {
        cancelled = true
      }
    },
    [
      correction2DMode,
      matchId,
      safeCameras,
    ],
  )

  const correction2DReferences = useMemo(
    () => (
      correction2DReferenceOptions
        .filter(option => option.selected && option.reference)
        .map(option => option.reference)
    ),
    [
      correction2DReferenceOptions,
    ],
  )

  const correction2DGuide = useMemo(
    () => (
      correction2DMode
      && projectionAvailable
      && correction2DReferences.length > 0
        ? computeEpipolarGuide({
            targetParams: activeCameraParams,
            references: correction2DReferences,
          })
        : null
    ),
    [
      correction2DMode,
      projectionAvailable,
      activeCameraParams,
      correction2DReferences,
    ],
  )

  // 修正點和參考視角一起三角化的誤差，讓使用者點完馬上知道和參考合不合
  const correction2DGuideSummary = useMemo(
    () => {
      if (!correction2DGuide) return null

      return {
        referenceCount: correction2DGuide.references.length,
        minimumError: correction2DGuide.minimum?.error ?? null,
        correctionError: (
          Number(activeCorrection?.visibility) === 1
            ? evaluateGuideError(
                activeCameraParams,
                correction2DGuide.references,
                Number(activeCorrection.x),
                Number(activeCorrection.y),
              ).error
            : null
        ),
      }
    },
    [
      correction2DGuide,
      activeCorrection,
      activeCameraParams,
    ],
  )

  // 確認 3D：目前這台的點（有修正用修正，沒有用原始標註）加上選中的
  // 參考視角三角化成 3D 點，所有相機（含目前這台與參考視角）都改成
  // 它的投影，算出每台要改成什麼
  const snapPlan = useMemo(
    () => {
      if (!correction2DMode || !projectionAvailable) return null

      const activePoint = activeCorrection || activeOriginal2D
      const activeVisible = Boolean(activePoint && Number(activePoint.visibility) === 1)
      const active = (
        activeVisible
          ? { params: activeCameraParams, u: Number(activePoint.x), v: Number(activePoint.y) }
          : null
      )

      return planSnapToPoint({
        active,
        references: correction2DGuide?.references || [],
        targets: [
          {
            cameraIndex: Number(activeCamera?.index),
            label: activeCamera?.label || activeCamera?.id,
            params: activeCameraParams,
            status: 'ok',
            current: active && { u: active.u, v: active.v },
          },
          ...correction2DReferenceOptions.map(option => ({
            cameraIndex: option.cameraIndex,
            label: option.label,
            params: option.params,
            status: option.status,
            current: option.reference ? { u: option.reference.u, v: option.reference.v } : null,
          })),
        ],
      })
    },
    [
      correction2DMode,
      projectionAvailable,
      activeCamera,
      activeCorrection,
      activeOriginal2D,
      activeCameraParams,
      correction2DGuide,
      correction2DReferenceOptions,
    ],
  )

  // 最後一次確認 3D 改了哪些相機、原本的修正是什麼，復原用
  // { matchId, frame, entries: [{ cameraIndex, previous }] }，previous 為 null 表示原本沒修正
  const [
    lastSnap,
    setLastSnap,
  ] = useState(null)

  const correctionOverlay = useMemo(
    () => (
      correction2DMode
        ? {
            original: activeOriginal2D,
            correction: activeCorrection,
            guide: correction2DGuide,
          }
        : null
    ),
    [
      correction2DMode,
      activeOriginal2D,
      activeCorrection,
      correction2DGuide,
    ],
  )

  useEffect(
    () => {
      if (
        !correction2DMode
        || matchId == null
        || !Number.isInteger(
          Number(activeCamera?.index),
        )
      ) {
        return undefined
      }

      const cameraIndex = Number(
        activeCamera.index,
      )

      // 存檔 / 清除時 store 已同步更新，換資料集時會清空；
      // 讀過的相機不用每次打開修正模式都重抓
      if (
        useAppStore.getState().ball2DCorrections.has(
          cameraIndex,
        )
      ) {
        return undefined
      }

      let cancelled = false

      api.getBall2DCorrections(
        matchId,
        cameraIndex,
      )
        .then(list => {
          if (!cancelled) {
            useAppStore.getState().setBall2DCorrections(
              cameraIndex,
              list,
            )
          }
        })
        .catch(error => {
          if (!cancelled) {
            setCorrection2DError(
              error?.message
              || String(error)
            )
          }
        })

      return () => {
        cancelled = true
      }
    },
    [
      correction2DMode,
      matchId,
      activeCamera?.index,
    ],
  )

  // 讀的是修正後資料時，畫面上的 2D 點立刻換掉，兩兩重建與品質檢查
  // 只重算這一格（整個 rally 重算要好幾秒）
  const applyCorrectionToView = (
    cameraIndex,
    frame,
    point,
  ) => {
    const state = useAppStore.getState()

    if (state.ball2DSource !== 'corrected') return

    if (point) {
      state.upsertBall2DPoints(
        cameraIndex,
        [
          {
            camera_index: cameraIndex,
            frame,
            ...point,
          },
        ],
      )
    } else {
      state.removeBall2DPoints(
        cameraIndex,
        [frame],
      )
    }

    state.notifyBall2DCorrected(frame)
  }

  const saveCorrection2D = async payload => {
    if (matchId == null) return

    setCorrection2DSaving(true)
    setCorrection2DError('')

    try {
      const result = await api.saveBall2DCorrection(
        matchId,
        payload,
      )

      if (useAppStore.getState().matchId !== matchId) return

      useAppStore.getState().upsertBall2DCorrection(
        result
      )
      applyCorrectionToView(
        result.camera_index,
        result.frame,
        {
          visibility: result.visibility,
          x: result.x,
          y: result.y,
          corrected: true,
        },
      )

      // 跳到下一個待修格；這格之後沒有待修格就照舊跳下一格
      if (correction2DAdvance) {
        setCurrentFrame(
          findAdjacentFrame(reviewQueue.frames, payload.frame, 1)
          ?? payload.frame + 1
        )
      }
    } catch (error) {
      console.error(error)
      setCorrection2DError(
        error?.message
        || String(error)
      )
    } finally {
      setCorrection2DSaving(false)
    }
  }

  const markCorrection2DHidden = () => {
    if (
      !Number.isInteger(
        Number(activeCamera?.index),
      )
    ) {
      return
    }

    saveCorrection2D({
      camera_index: Number(activeCamera.index),
      frame: currentFrame,
      visibility: 0,
      x: 0,
      y: 0,
    })
  }

  const clearCorrection2D = async () => {
    if (
      matchId == null
      || !activeCorrection
    ) {
      return
    }

    setCorrection2DSaving(true)
    setCorrection2DError('')

    try {
      const result = await api.deleteBall2DCorrection(
        matchId,
        activeCorrection.camera_index,
        activeCorrection.frame,
      )

      if (useAppStore.getState().matchId !== matchId) return

      useAppStore.getState().removeBall2DCorrection(
        result.camera_index,
        result.frame,
      )
      applyCorrectionToView(
        result.camera_index,
        result.frame,
        result.original
          ? {
              ...result.original,
              corrected: false,
            }
          : null,
      )
    } catch (error) {
      console.error(error)
      setCorrection2DError(
        error?.message
        || String(error)
      )
    } finally {
      setCorrection2DSaving(false)
    }
  }

  // 存一筆修正並同步 store 與畫面上的 2D 點
  const storeSavedCorrection = result => {
    useAppStore.getState().upsertBall2DCorrection(result)
    applyCorrectionToView(
      result.camera_index,
      result.frame,
      { visibility: result.visibility, x: result.x, y: result.y, corrected: true },
    )
  }

  const storeDeletedCorrection = result => {
    useAppStore.getState().removeBall2DCorrection(result.camera_index, result.frame)
    applyCorrectionToView(
      result.camera_index,
      result.frame,
      result.original ? { ...result.original, corrected: false } : null,
    )
  }

  // 把 snapPlan 的改動存成其他相機的修正；記下原本的修正，復原用
  const confirmSnapToPoint = async () => {
    if (matchId == null || !snapPlan?.changes?.length) return

    const frame = currentFrame
    const changes = snapPlan.changes
    const corrections = useAppStore.getState().ball2DCorrections

    setCorrection2DSaving(true)
    setCorrection2DError('')

    const entries = []
    const failed = []

    await Promise.all(
      changes.map(async change => {
        const previous = corrections.get(change.cameraIndex)?.get(frame) || null

        try {
          const result = await api.saveBall2DCorrection(matchId, {
            camera_index: change.cameraIndex,
            frame,
            ...change.payload,
          })

          if (useAppStore.getState().matchId !== matchId) return

          storeSavedCorrection(result)
          entries.push({ cameraIndex: change.cameraIndex, previous })
        } catch (error) {
          console.error(error)
          failed.push(change.label)
        }
      }),
    )

    setCorrection2DSaving(false)

    if (useAppStore.getState().matchId !== matchId) return

    setLastSnap(entries.length ? { matchId, frame, entries } : null)

    if (failed.length) {
      setCorrection2DError(`確認 3D 有 ${failed.length} 台沒存成功：${failed.join('、')}`)
      return
    }

    if (correction2DAdvance) {
      setCurrentFrame(findAdjacentFrame(reviewQueue.frames, frame, 1) ?? frame + 1)
    }
  }

  // 還原最後一次確認 3D：原本有修正的寫回去，原本沒有的刪掉，並跳回那一格
  const undoSnapToPoint = async () => {
    if (!lastSnap || lastSnap.matchId !== matchId) return

    const { frame, entries } = lastSnap

    setCorrection2DSaving(true)
    setCorrection2DError('')
    setPlaying(false)
    setCurrentFrame(frame)

    const failed = []

    await Promise.all(
      entries.map(async ({ cameraIndex, previous }) => {
        try {
          if (previous) {
            storeSavedCorrection(
              await api.saveBall2DCorrection(matchId, {
                camera_index: cameraIndex,
                frame,
                visibility: previous.visibility,
                x: previous.x,
                y: previous.y,
              }),
            )
          } else {
            storeDeletedCorrection(await api.deleteBall2DCorrection(matchId, cameraIndex, frame))
          }
        } catch (error) {
          console.error(error)
          failed.push(cameraIndex)
        }
      }),
    )

    setCorrection2DSaving(false)

    if (useAppStore.getState().matchId !== matchId) return

    if (failed.length) {
      setCorrection2DError(`復原時 Cam ${failed.join('、')} 沒成功，請再按一次`)
      setLastSnap({ ...lastSnap, entries: entries.filter(entry => failed.includes(entry.cameraIndex)) })
      return
    }

    setLastSnap(null)
  }

  const handleCorrection2DPointerDown = event => {
    if (
      !correction2DMode
      || correction2DSaving
      || !Number.isInteger(
        Number(activeCamera?.index),
      )
    ) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    setPlaying(false)

    const point = getImagePointFromPointer({
      event,
      canvas: overlayCanvasRef.current,
      container: videoWrapRef.current,
      video: videoRef.current,
      cameraParams: activeCameraParams,
    })

    if (!point) {
      setCorrection2DError(
        '請點在影片畫面範圍內'
      )
      return
    }

    saveCorrection2D({
      camera_index: Number(activeCamera.index),
      frame: currentFrame,
      visibility: 1,
      x: point.x,
      y: point.y,
    })
  }

  const toggleCorrection2DMode = () => {
    if (correction2DMode) {
      setCorrection2DMode(false)
      setCorrection2DExcludedIndices([])
      return
    }

    onEnterMode?.()

    setPlaying(false)
    setCorrection2DError('')
    setCorrection2DMode(true)
  }

  // 換比賽時關掉修正模式
  useEffect(
    () => {
      setCorrection2DMode(false)
      setCorrection2DError('')
      setCorrection2DExcludedIndices([])
      setLastSnap(null)
    },
    [
      matchId,
    ],
  )

  // 只關掉模式，不清排除的參考相機（2D 修復模式打開時用）
  const exitCorrection2DMode = () => {
    setCorrection2DMode(false)
  }

  return {
    correction2DMode,
    correction2DSaving,
    correction2DError,
    correction2DAdvance,
    setCorrection2DAdvance,
    ball2DCorrections,
    activeCorrectionMap,
    activeCorrection,
    activeOriginal2D,
    correction2DReferenceOptions,
    correction2DGuideSummary,
    correctionOverlay,
    snapPlan,
    confirmSnapToPoint,
    canUndoSnap: Boolean(lastSnap && lastSnap.matchId === matchId),
    undoSnapToPoint,
    reviewSummary,
    goToReviewFrame,
    skipReviewFrame,
    goNextRally,
    toggleCorrection2DReference,
    markCorrection2DHidden,
    clearCorrection2D,
    handleCorrection2DPointerDown,
    toggleCorrection2DMode,
    exitCorrection2DMode,
  }
}
