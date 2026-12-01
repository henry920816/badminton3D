import { project3DToImage } from './cameraProjection.js'
import { evaluateGuideError, imageSize } from './epipolarGuide.js'

/*
 * 2D 修正的「確認 3D」：使用者信任的視角（目前這台的點加上選中的參考
 * 視角）三角化成一個 3D 點，使用者確認它是對的，所有相機（含目前這台
 * 與參考視角）的標註都改成這個點的投影，各視角完全一致。
 * 只算計畫，不存檔；存檔與復原在 useCorrection2D。
 */

// 投影點和目前標註差不到這麼多 px 就不改
const SNAP_MIN_MOVE_PX = 0.5


/**
 * active：目前這台 { params, u, v }
 * references：prepareReferences 整理過、拿來三角化的參考視角
 * targets：要改的相機，含目前這台與參考視角 [{ cameraIndex, label, params, status, current }]，
 *   status 同 2D 修正的參考視角（ok / none / hidden / noParams / loading），
 *   current 是這格目前的點 { u, v }（status 為 ok 時）
 *
 * 算不出 3D 點時回傳 { error: 原因 }；否則回傳
 *   { point, rms, changes, skipped }
 *   changes：[{ cameraIndex, label, kind, distance, payload }]
 *     kind 'move' 移動、'add' 這格原本沒標註、'unhide' 原本標成看不見、
 *     'hide' 投影在畫面外改成看不見
 *     payload 是要存的修正 { visibility, x, y }
 *   skipped：[{ cameraIndex, label, reason }] 不改的相機與原因
 */
export function planSnapToPoint({ active, references, targets }) {
  if (!active || !Number.isFinite(active.u) || !Number.isFinite(active.v)) {
    return { error: '目前這台這格沒有看得見的點' }
  }

  if (!references?.length) {
    return { error: '至少要選一台參考視角才能三角化' }
  }

  const { error: rms, point } = evaluateGuideError(active.params, references, active.u, active.v)

  if (!point) return { error: '視線幾乎平行，三角化不出 3D 點' }

  const changes = []
  const skipped = []

  for (const target of targets) {
    const { cameraIndex, label, params, status, current } = target

    if (status === 'noParams') {
      skipped.push({ cameraIndex, label, reason: '沒有相機參數' })
      continue
    }

    if (status === 'loading') {
      skipped.push({ cameraIndex, label, reason: '標註還在載入' })
      continue
    }

    const projection = project3DToImage(point, params)
    const { width, height } = imageSize(params)
    const inside = Boolean(
      projection
      && projection.u >= 0 && projection.u <= width
      && projection.v >= 0 && projection.v <= height
    )

    if (!inside) {
      if (status === 'hidden') {
        skipped.push({ cameraIndex, label, reason: '已經是看不見' })
      } else {
        changes.push({ cameraIndex, label, kind: 'hide', distance: null, payload: { visibility: 0, x: 0, y: 0 } })
      }
      continue
    }

    const payload = { visibility: 1, x: projection.u, y: projection.v }

    // 原本標成看不見、但 3D 點在畫面內：一樣照 3D 點標上
    if (status === 'hidden') {
      changes.push({ cameraIndex, label, kind: 'unhide', distance: null, payload })
      continue
    }

    if (!current) {
      changes.push({ cameraIndex, label, kind: 'add', distance: null, payload })
      continue
    }

    const distance = Math.hypot(projection.u - current.u, projection.v - current.v)

    if (distance < SNAP_MIN_MOVE_PX) {
      skipped.push({ cameraIndex, label, reason: '已經在 3D 點上' })
      continue
    }

    changes.push({ cameraIndex, label, kind: 'move', distance, payload })
  }

  return { point, rms, changes, skipped }
}
