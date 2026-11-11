import { useMemo } from 'react'

import { useAppStore } from '../store.js'
import { countSegments, framesAboveThreshold } from './reviewQueue.js'
import { useLabelConsistency } from './useLabelConsistency.js'


/**
 * 目前 rally 的 2D 待修清單：標註一致超過門檻、沒被跳過的格子。
 * 時間軸畫門檻線和工作量，2D 修正模式照它跳下一個。
 *
 * 回傳 useLabelConsistency 的內容，再加上
 *   threshold      目前門檻（px）
 *   frames         待修的格子，由小到大
 *   segmentCount   連續的待修格算一段，共幾段
 */
export function useReviewQueue(enabled = true) {
  const consistency = useLabelConsistency(enabled)
  const threshold = useAppStore(state => state.consistencyThreshold)
  const skipped = useAppStore(state => state.reviewSkippedFrames)

  return useMemo(
    () => {
      const frames = framesAboveThreshold(consistency.rows, threshold, skipped)

      return {
        ...consistency,
        threshold,
        frames,
        segmentCount: countSegments(frames),
      }
    },
    [consistency, threshold, skipped],
  )
}
