import React, { useState } from 'react'

import { useAppStore } from '../store.js'
import { RALLY_STYLES } from '../utils/drawTimeline.js'
import {
  canMarkDone,
  countDone,
  findNextUndoneRally,
  rallyStyleKey,
} from '../utils/rallyProgress.js'
import { useRallyFrameRange } from '../utils/useRallyBallData.js'
import { useRallyNavigation } from '../utils/useRallyNavigation.js'
import { useReviewQueue } from '../utils/useReviewQueue.js'


const buttonClass = 'h-6 px-2 rounded border border-zinc-700 bg-zinc-800 text-[11px] text-zinc-200 hover:bg-zinc-700 disabled:opacity-40 disabled:hover:bg-zinc-800 disabled:cursor-not-allowed shrink-0'


/**
 * Timeline 上方的 rally 完成列：顯示目前 rally 的待修格數與全體進度，
 * 可標記完成、撤銷，並跳到下一個還沒完成的 rally。
 * onNavigate(startSec) 是跳 rally 之後要做的事（時間軸把那段捲進畫面）。
 */
export default function RallyReviewBar({ currentRally, fps, onNavigate }) {
  const rallies = useAppStore(s => s.rallies)
  const reviews = useAppStore(s => s.rallyReviews.byRallyId)
  const markRallyDone = useAppStore(s => s.markRallyDone)
  const reopenRally = useAppStore(s => s.reopenRally)
  const queue = useReviewQueue(true)
  const { startFrame, endFrame } = useRallyFrameRange()
  const { goToRally } = useRallyNavigation(fps, onNavigate)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  if (!currentRally) return null

  const review = reviews.get(currentRally.id)
  const { done, total } = countDone(rallies, reviews)
  const next = findNextUndoneRally(rallies, reviews, currentRally.id)
  const allDone = total > 0 && done === total
  const dotColor = (RALLY_STYLES[rallyStyleKey(currentRally, reviews)] || RALLY_STYLES.default)[1]

  const remaining = queue.frames.filter(
    f => f >= currentRally.start_frame && f <= currentRally.end_frame,
  ).length
  const { ok, reason } = canMarkDone({
    rally: currentRally,
    rangeStart: startFrame,
    rangeEnd: endFrame,
    queueStatus: queue.status,
  })

  const run = async (action) => {
    setError(null)
    setBusy(true)
    try {
      await action()
    } catch (e) {
      setError(e?.message || '操作失敗')
    } finally {
      setBusy(false)
    }
  }

  const handleMarkDone = () => run(async () => {
    await markRallyDone(currentRally.id, remaining, queue.threshold)
    const nextRally = findNextUndoneRally(
      useAppStore.getState().rallies,
      useAppStore.getState().rallyReviews.byRallyId,
      currentRally.id,
    )
    if (nextRally) goToRally(nextRally.id)
  })

  const handleReopen = () => run(() => reopenRally(currentRally.id))

  return (
    <div className="hidden lg:flex items-center gap-2 h-7 px-2 rounded-md border border-zinc-800 bg-zinc-900 text-[11px] text-zinc-300 min-w-0 overflow-hidden whitespace-nowrap">
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: dotColor }} />
      <span className="shrink-0">
        {review ? '✓ ' : ''}R{currentRally.rally_index}
      </span>
      <span className="text-zinc-500 font-mono shrink-0">
        {((currentRally.end_frame - currentRally.start_frame) / fps).toFixed(1)}s
      </span>

      {review ? (
        <>
          <span className="shrink-0">
            已完成：剩 {review.remaining_frames} 格 @ {review.threshold_px} px
          </span>
          <button type="button" className={buttonClass} disabled={busy} onClick={handleReopen}>
            撤銷
          </button>
        </>
      ) : (
        <>
          <span className="shrink-0">
            待修 {remaining} 格（&gt; {queue.threshold} px）
          </span>
          <button
            type="button"
            className={buttonClass}
            disabled={busy || !ok}
            title={ok ? undefined : reason}
            onClick={handleMarkDone}
          >
            標記完成
          </button>
        </>
      )}

      {allDone ? (
        <span className="text-emerald-400 shrink-0">全部完成，可以匯出</span>
      ) : (
        <button
          type="button"
          className={buttonClass}
          disabled={busy || !next}
          onClick={() => next && goToRally(next.id)}
        >
          下一個未完成 ▶
        </button>
      )}

      <span className="text-zinc-500 font-mono shrink-0">進度 {done}/{total}</span>
      {error && <span className="text-red-400 truncate">{error}</span>}
    </div>
  )
}
