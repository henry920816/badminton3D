import React, { useEffect, useMemo, useRef } from 'react'

import { useAppStore } from '../store.js'
import { project3DToImage } from '../utils/cameraProjection.js'
import { getCameraVideoTime } from '../utils/useVideoClock.js'


/*
 * 全場畫面：兩台各拍半場的相機並排，同步播放。
 *
 * 近半場那台是播放時鐘（VideoPanel 把它的 <video> 接到 useVideoClock，和
 * 單一相機時一樣）；遠半場那台跟著走：播放 / 暫停 / 速度照 store，偏離
 * 太多才 seek（見 useFollowerVideo）。
 *
 * match 69 的相機：8、7 在同一條邊線（x ≈ −11.3 m）、位置對稱，各自斜看
 * 對面半場，各涵蓋約 70%，兩個畫面左右方向一致；5、2 是另一條邊線的
 * 同一種組合。
 */


// 播放中遠半場的影片離目標時間超過這麼多秒才 seek（約 3 格）；停著時
// 每次拖動都對齊
const FOLLOW_TOLERANCE_PLAYING = 0.06
const FOLLOW_TOLERANCE_PAUSED = 0.015

// 球網中間、離地約 1.5 m 的點：用來判斷球網在畫面的左邊還是右邊
const NET_CENTER = [0, -1, 0]


/**
 * 跟著播放時鐘走的影片：播放 / 暫停 / 速度照 store，目前這格對應的影片
 * 時間和實際時間差太多就 seek。
 */
function useFollowerVideo(videoRef, camera, source) {
  const currentFrame = useAppStore(state => state.currentFrame)
  const playing = useAppStore(state => state.playing)
  const playbackRate = useAppStore(state => state.playbackRate)
  const fps = useAppStore(state => state.fps) || 50

  useEffect(
    () => {
      const video = videoRef.current
      if (!video || !source) return

      try {
        video.playbackRate = playbackRate
      } catch {
        // 不支援的速度就照原速
      }

      if (playing) {
        video.play()?.catch?.(() => {})
      } else {
        video.pause()
      }
    },
    [videoRef, source, playing, playbackRate],
  )

  useEffect(
    () => {
      const video = videoRef.current
      if (!video || !camera || !source) return

      const target = getCameraVideoTime(currentFrame, fps, camera)
      const tolerance = playing ? FOLLOW_TOLERANCE_PLAYING : FOLLOW_TOLERANCE_PAUSED

      if (Number.isFinite(target) && Math.abs(video.currentTime - target) > tolerance) {
        try {
          video.currentTime = target
        } catch {
          // 還沒載入好，loadedmetadata 時再對齊
        }
      }
    },
    [videoRef, camera, source, currentFrame, fps, playing],
  )
}


// 球網在這台相機畫面裡的水平位置（0 左、1 右），算不出來回傳 null
function netSide(camera) {
  const params = camera?.projection
  if (!params?.intrinsic || !params?.extrinsic) return null

  const q = project3DToImage(NET_CENTER, params)
  const width = Number(params.imageWidth) || 1920

  return q ? q.u / width : null
}


function VideoHalf({ camera, source, role, videoRef, onTimeUpdate, onLoadedMetadata, onClick, muted = false }) {
  return (
    <div className="relative flex-1 min-w-0 h-full flex items-center justify-center overflow-hidden bg-black">
      {source ? (
        <video
          ref={videoRef}
          key={`${camera?.id}|${source}`}
          src={source}
          className="block w-full h-full object-contain"
          onTimeUpdate={onTimeUpdate}
          onLoadedMetadata={onLoadedMetadata}
          onClick={onClick}
          preload="auto"
          playsInline
          muted={muted}
        />
      ) : (
        <div className="px-4 text-center text-sm leading-7 text-zinc-400">
          目前沒有載入
          {' '}
          {camera?.label || `cam ${camera?.index ?? '?'}`}
          {' '}
          的影片
        </div>
      )}

      <span className="pointer-events-none absolute top-2 left-2 rounded bg-zinc-950/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
        {camera ? `cam ${camera.index}` : '沒有這台相機'}
        <span className="ml-1 text-zinc-500">{role}</span>
      </span>
    </div>
  )
}


/**
 * near / far：{ camera, source }。clockVideoRef 接到近半場的 <video>，
 * 由 VideoPanel 的 useVideoClock 當播放時鐘；onTimeUpdate 是它的
 * handleTimeUpdate。onClick 點影片切換播放。
 */
export default function FullCourtVideos({ near, far, clockVideoRef, onTimeUpdate, onClick }) {
  const followerRef = useRef(null)
  const fps = useAppStore(state => state.fps) || 50

  useFollowerVideo(followerRef, far.camera, far.source)

  // 球網放在中間：球網在畫面右邊的那台放左邊
  const nearOnLeft = useMemo(
    () => {
      const nearSide = netSide(near.camera)
      const farSide = netSide(far.camera)
      if (nearSide == null && farSide == null) return true
      if (nearSide == null) return farSide < 0.5
      if (farSide == null) return nearSide >= 0.5
      return nearSide >= farSide
    },
    [near.camera, far.camera],
  )

  // 載入好時對齊到目前這格；播放中就接著播
  const alignOnLoad = (videoRef, camera) => () => {
    const video = videoRef.current
    if (!video || !camera) return

    try {
      video.playbackRate = useAppStore.getState().playbackRate
      video.currentTime = getCameraVideoTime(useAppStore.getState().currentFrame, fps, camera)
    } catch {
      // 對不齊就等下一次 seek
    }

    if (useAppStore.getState().playing) {
      video.play()?.catch?.(() => {
        // 時鐘那台被擋掉播放時改由 3D 場景推進時間（同 useVideoClock）
        if (videoRef === clockVideoRef) useAppStore.getState().setVideoClockActive(false)
      })
    }
  }

  const nearHalf = (
    <VideoHalf
      key="near"
      camera={near.camera}
      source={near.source}
      role="近半場"
      videoRef={clockVideoRef}
      onTimeUpdate={onTimeUpdate}
      onLoadedMetadata={alignOnLoad(clockVideoRef, near.camera)}
      onClick={onClick}
    />
  )

  const farHalf = (
    <VideoHalf
      key="far"
      camera={far.camera}
      source={far.source}
      role="遠半場"
      videoRef={followerRef}
      onLoadedMetadata={alignOnLoad(followerRef, far.camera)}
      onClick={onClick}
      // 聲音只留時鐘那台，免得兩支影片的聲音疊在一起
      muted
    />
  )

  return (
    <div className="flex w-full h-full gap-px bg-zinc-800">
      {nearOnLeft ? nearHalf : farHalf}
      {nearOnLeft ? farHalf : nearHalf}
    </div>
  )
}
