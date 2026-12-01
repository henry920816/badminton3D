import { useEffect, useMemo, useState } from 'react'

import { api } from '../api.js'
import { useAppStore } from '../store.js'
import { computeEpipolarGuide } from './epipolarGuide.js'
import { planSnapToPoint } from './snapToPoint.js'


// 確認 3D 的三角化誤差（px）超過這個值時，面板提醒
export const SNAP_WARNING_THRESHOLD_PX = 12


/**
 * 2D 修正的參考視角與「確認 3D」：其他相機在這格有標註就預設拿來畫極線，
 * 使用者覺得哪台標錯就點掉；目前這台的點加上選中的參考視角三角化成 3D 點，
 * 確認後所有相機都改成它的投影（存成修正，可復原最後一次）。
 *
 * 修正的存檔、清除與點選仍在 VideoPanel；這裡只多出參考視角這一層。
 * applyCorrectionToView 是 VideoPanel 同步畫面 2D 點用的同一個函式。
 */
export function useCorrection2DReferences({
  active,
  matchId,
  currentFrame,
  setCurrentFrame,
  setPlaying,
  activeCamera,
  activeCameraParams,
  projectionAvailable,
  safeCameras,
  activeOriginal2D,
  activeCorrection,
  ball2DByCameraFrame,
  rangeLabels,
  advance,
  historyRevision,
  setSaving,
  setError,
  applyCorrectionToView,
}) {
  const ball2DCorrections = useAppStore(state => state.ball2DCorrections)

  // 存的是排除的相機編號：新出現的相機預設會用
  const [excludedIndices, setExcludedIndices] = useState([])

  // 最後一次確認 3D 改了哪些相機、原本的修正是什麼，復原用
  // { matchId, frame, entries: [{ cameraIndex, previous }] }，previous 為 null 表示原本沒修正
  const [lastSnap, setLastSnap] = useState(null)

  const toggleReference = cameraIndex => {
    setExcludedIndices(previous => (
      previous.includes(cameraIndex)
        ? previous.filter(index => index !== cameraIndex)
        : [...previous, cameraIndex]
    ))
  }

  // 參考點優先用修正值，所以每台相機的修正都要載入
  useEffect(() => {
    if (!active || matchId == null) return undefined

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
          if (!cancelled) useAppStore.getState().setBall2DCorrections(cameraIndex, list)
        })
        .catch(error => {
          if (!cancelled) setError(error?.message || String(error))
        })
    }

    return () => {
      cancelled = true
    }
  }, [active, matchId, safeCameras, historyRevision])

  // 範圍標註只有看得見的點；標成看不見要從修正或已載入的 2D 點看出來
  const rangeLabelByKey = useMemo(
    () => new Map(
      (rangeLabels.points || []).map(point => [
        `${point.frame}:${Number(point.camera_index)}`,
        point,
      ]),
    ),
    [rangeLabels.points],
  )

  // 每台相機在這格能不能當參考：參考點是那台的修正值，沒修正就用原始標註
  const referenceOptions = useMemo(() => {
    if (!active) return []

    const activeIndex = Number(activeCamera?.index)

    return safeCameras
      .filter(camera => (
        Number.isInteger(Number(camera.index))
        && Number(camera.index) !== activeIndex
        && camera.has_ball_2d
      ))
      .map(camera => {
        const cameraIndex = Number(camera.index)
        const params = camera.projection
        const correction = ball2DCorrections.get(cameraIndex)?.get(currentFrame) || null
        const point = (
          correction
          || ball2DByCameraFrame.get(cameraIndex)?.get(currentFrame)
          || rangeLabelByKey.get(`${currentFrame}:${cameraIndex}`)
          || null
        )

        let status = 'ok'

        if (!params?.intrinsic || !params?.extrinsic) status = 'noParams'
        else if (!point && rangeLabels.status === 'loading') status = 'loading'
        else if (!point) status = 'none'
        else if (Number(point.visibility ?? 1) !== 1) status = 'hidden'

        return {
          cameraIndex,
          label: camera.label || camera.id,
          params,
          selected: !excludedIndices.includes(cameraIndex),
          status,
          corrected: Boolean(correction),
          reference: (
            status === 'ok'
              ? { cameraIndex, params, u: Number(point.x), v: Number(point.y) }
              : null
          ),
        }
      })
  }, [
    active,
    activeCamera,
    safeCameras,
    excludedIndices,
    ball2DCorrections,
    ball2DByCameraFrame,
    rangeLabelByKey,
    rangeLabels.status,
    currentFrame,
  ])

  const guide = useMemo(() => {
    const references = referenceOptions
      .filter(option => option.selected && option.reference)
      .map(option => option.reference)

    return active && projectionAvailable && references.length > 0
      ? computeEpipolarGuide({ targetParams: activeCameraParams, references })
      : null
  }, [active, projectionAvailable, activeCameraParams, referenceOptions])

  // 目前這台的點（有修正用修正，沒有用原始標註）加上選中的參考視角
  // 三角化成 3D 點，算出每台要改成什麼
  const snapPlan = useMemo(() => {
    if (!active || !projectionAvailable) return null

    const activePoint = activeCorrection || activeOriginal2D
    const activeVisible = Boolean(activePoint && Number(activePoint.visibility) === 1)
    const activeView = (
      activeVisible
        ? { params: activeCameraParams, u: Number(activePoint.x), v: Number(activePoint.y) }
        : null
    )

    return planSnapToPoint({
      active: activeView,
      references: guide?.references || [],
      targets: [
        {
          cameraIndex: Number(activeCamera?.index),
          label: activeCamera?.label || activeCamera?.id,
          params: activeCameraParams,
          status: 'ok',
          current: activeView && { u: activeView.u, v: activeView.v },
        },
        ...referenceOptions.map(option => ({
          cameraIndex: option.cameraIndex,
          label: option.label,
          params: option.params,
          status: option.status,
          current: option.reference ? { u: option.reference.u, v: option.reference.v } : null,
        })),
      ],
    })
  }, [
    active,
    projectionAvailable,
    activeCamera,
    activeCorrection,
    activeOriginal2D,
    activeCameraParams,
    guide,
    referenceOptions,
  ])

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

  // 把 snapPlan 的改動存成各台的修正；記下原本的修正，復原用
  const confirmSnap = async () => {
    if (matchId == null || !snapPlan?.changes?.length) return

    const frame = currentFrame
    const corrections = useAppStore.getState().ball2DCorrections
    const entries = []
    const failed = []

    setSaving(true)
    setError('')

    await Promise.all(
      snapPlan.changes.map(async change => {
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

    setSaving(false)

    if (useAppStore.getState().matchId !== matchId) return

    setLastSnap(entries.length ? { matchId, frame, entries } : null)

    if (failed.length) {
      setError(`確認 3D 有 ${failed.length} 台沒存成功：${failed.join('、')}`)
      return
    }

    if (advance) setCurrentFrame(frame + 1)
  }

  // 還原最後一次確認 3D：原本有修正的寫回去，原本沒有的刪掉，並跳回那一格
  const undoSnap = async () => {
    if (!lastSnap || lastSnap.matchId !== matchId) return

    const { frame, entries } = lastSnap
    const failed = []

    setSaving(true)
    setError('')
    setPlaying(false)
    setCurrentFrame(frame)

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

    setSaving(false)

    if (useAppStore.getState().matchId !== matchId) return

    if (failed.length) {
      setError(`復原時 Cam ${failed.join('、')} 沒成功，請再按一次`)
      setLastSnap({ ...lastSnap, entries: entries.filter(entry => failed.includes(entry.cameraIndex)) })
      return
    }

    setLastSnap(null)
  }

  // 換比賽時清掉排除的參考相機與復原紀錄
  useEffect(() => {
    setExcludedIndices([])
    setLastSnap(null)
  }, [matchId])

  return {
    referenceOptions,
    toggleReference,
    resetReferences: () => setExcludedIndices([]),
    guide,
    snapPlan,
    confirmSnap,
    canUndoSnap: Boolean(lastSnap && lastSnap.matchId === matchId),
    undoSnap,
    threshold: SNAP_WARNING_THRESHOLD_PX,
  }
}
