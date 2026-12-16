import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { useAppStore } from '../store.js';
import { buildRefitPayload, normalizeRefitRange, refitSetupProblem } from '../utils/trajAnchorRefit.js';

// 設定改了之後等一下再算，連點好幾個點時不要每一下都打後端
const PREVIEW_DEBOUNCE_MS = 350;

function formatApiError(err) {
  const raw = err?.message || String(err || '發生未知錯誤');
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : parsed?.detail || parsed?.message || raw;
  } catch {
    return raw;
  }
}

// 寫回 trajByFrame 的欄位和 /traj 回傳的一樣，不要把預覽用的欄位帶進去
function toTrajRow(point, fps) {
  return {
    frame: point.frame,
    t_sec: point.frame / fps,
    x: point.x,
    y: point.y,
    z: point.z,
    speed: point.speed ?? null,
    confidence: point.confidence ?? 0.6
  };
}

function FrameChip({
  frame,
  label,
  tone,
  onSeek,
  onRemove,
  disabled
}) {
  const tones = {
    excluded: 'border-zinc-700 bg-zinc-900 text-zinc-300'
  };
  return <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${tones[tone]}`}>
      <button type="button" onClick={() => onSeek(frame)} className="font-mono hover:text-sky-300" title="跳到這一格">
        F{frame}
      </button>
      {label && <span className="text-[10px] opacity-75">{label}</span>}
      <button type="button" disabled={disabled} onClick={() => onRemove(frame)} className="opacity-60 hover:opacity-100 hover:text-rose-300" title="移除">
        ×
      </button>
    </span>;
}

export default function AnchorRefitPanel({
  pairwisePoints
}) {
  const matchId = useAppStore(s => s.matchId);
  const fps = useAppStore(s => s.fps) || 50;
  const currentFrame = useAppStore(s => s.currentFrame);
  const setCurrentFrame = useAppStore(s => s.setCurrentFrame);
  const setCurrentTime = useAppStore(s => s.setCurrentTime);
  const setPlaying = useAppStore(s => s.setPlaying);
  const ball2DSource = useAppStore(s => s.ball2DSource);
  const trajRefit = useAppStore(s => s.trajRefit);
  const setTrajRefitBound = useAppStore(s => s.setTrajRefitBound);
  const toggleTrajRefitExcluded = useAppStore(s => s.toggleTrajRefitExcluded);
  const setTrajRefitPin = useAppStore(s => s.setTrajRefitPin);
  const setInteriorPin = useAppStore(s => s.setTrajRefitInteriorPin);
  const trajByFrame = useAppStore(s => s.trajByFrame);
  const clearTrajRefit = useAppStore(s => s.clearTrajRefit);
  const meta = useAppStore(s => s.trajRefitPreviewMeta);
  const setTraj3DPreviewPoints = useAppStore(s => s.setTraj3DPreviewPoints);
  const setTrajRefitPreviewMeta = useAppStore(s => s.setTrajRefitPreviewMeta);
  const undoStack = useAppStore(s => s.trajRefitUndoStack);
  const redoStack = useAppStore(s => s.trajRefitRedoStack);
  const pushTrajRefitVersion = useAppStore(s => s.pushTrajRefitVersion);
  const moveTrajRefitVersion = useAppStore(s => s.moveTrajRefitVersion);
  const upsertTrajPoints = useAppStore(s => s.upsertTrajPoints);
  const removeTrajFrames = useAppStore(s => s.removeTrajFrames);
  const setTimelineData = useAppStore(s => s.setTimelineData);

  const [busy, setBusy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const previewSeq = useRef(0);

  const range = normalizeRefitRange(trajRefit.startFrame, trajRefit.endFrame);
  const setupProblem = refitSetupProblem(range);
  const pairwiseFrames = useMemo(() => new Set((pairwisePoints || []).map(point => point.frame)), [pairwisePoints]);

  // 範圍、剔除或 2D 來源一改就自動重算預覽（store 會先清掉舊預覽）
  useEffect(() => {
    const seq = ++previewSeq.current;
    setErrorText('');
    if (matchId == null || !range || setupProblem) {
      setPreviewing(false);
      return undefined;
    }
    setPreviewing(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.refitTraj3DByAnchors(matchId, buildRefitPayload({
          range,
          excludedFrames: trajRefit.excludedFrames,
          pinStart: trajRefit.pinStart,
          pinEnd: trajRefit.pinEnd,
          interiorPins: trajRefit.interiorPins,
          source: ball2DSource,
          mode: 'preview'
        }));
        if (seq !== previewSeq.current) return;
        setTraj3DPreviewPoints(res.points || []);
        setTrajRefitPreviewMeta({
          startFrame: res.start_frame,
          endFrame: res.end_frame,
          metrics: res.metrics,
          segments: res.segments,
          observations: res.observations || [],
          warnings: res.warnings || []
        });
      } catch (err) {
        if (seq === previewSeq.current) setErrorText(formatApiError(err));
      } finally {
        if (seq === previewSeq.current) setPreviewing(false);
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // range 是由 trajRefit 算出來的，跟著 trajRefit 變
  }, [matchId, trajRefit, ball2DSource, setupProblem]);

  const refreshTimeline = async () => {
    if (matchId == null) return;
    try {
      setTimelineData(await api.getTimeline(matchId));
    } catch {
      // 時間軸沒刷新不影響已寫入的 3D 軌跡
    }
  };

  const seekFrame = frame => {
    setPlaying(false);
    setCurrentFrame(frame);
    setCurrentTime(frame / fps);
  };

  const applyRefit = async () => {
    if (!range || setupProblem || busy || matchId == null) return;
    setBusy(true);
    setErrorText('');
    setStatusText('正在套用…');
    try {
      const res = await api.refitTraj3DByAnchors(matchId, buildRefitPayload({
        range,
        excludedFrames: trajRefit.excludedFrames,
        pinStart: trajRefit.pinStart,
        pinEnd: trajRefit.pinEnd,
        interiorPins: trajRefit.interiorPins,
        source: ball2DSource,
        mode: 'apply'
      }));
      previewSeq.current += 1;
      upsertTrajPoints((res.points || []).map(point => toTrajRow(point, fps)));
      setTraj3DPreviewPoints([]);
      setTrajRefitPreviewMeta(null);
      pushTrajRefitVersion(res.version_id);
      setStatusText(`已寫入 F${res.start_frame}–F${res.end_frame}（更新 ${res.metrics?.updated_frames || 0} 幀、補 ${res.metrics?.created_frames || 0} 幀）`);
    } catch (err) {
      setErrorText(formatApiError(err));
      setStatusText('');
    } finally {
      setBusy(false);
    }
  };

  const undoRefit = async () => {
    const versionId = undoStack[undoStack.length - 1];
    if (versionId == null || busy || matchId == null) return;
    setBusy(true);
    setErrorText('');
    try {
      const res = await api.undoTraj3DAnchorRefit(matchId, versionId);
      if (res.restored_points?.length) upsertTrajPoints(res.restored_points.map(point => toTrajRow(point, fps)));
      if (res.deleted_frames?.length) removeTrajFrames(res.deleted_frames);
      moveTrajRefitVersion('undo');
      if (res.hits_changed) await refreshTimeline();
      setStatusText(`已復原 F${res.start_frame}–F${res.end_frame}`);
    } catch (err) {
      setErrorText(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const redoRefit = async () => {
    const versionId = redoStack[redoStack.length - 1];
    if (versionId == null || busy || matchId == null) return;
    setBusy(true);
    setErrorText('');
    try {
      const res = await api.redoTraj3DAnchorRefit(matchId, versionId);
      if (res.points?.length) upsertTrajPoints(res.points.map(point => toTrajRow(point, fps)));
      moveTrajRefitVersion('redo');
      if (res.hits_changed) await refreshTimeline();
      setStatusText(`已重做 F${res.start_frame}–F${res.end_frame}`);
    } catch (err) {
      setErrorText(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const metrics = meta?.metrics;
  const step = 'text-[11px] font-semibold text-zinc-300';
  const hint = 'text-[11px] text-zinc-500 leading-4';
  const smallButton = 'px-2 py-1 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35 text-zinc-200';

  return <div className="bg-zinc-900/90 border border-zinc-800 rounded p-3 text-xs shadow-xl flex flex-col gap-2.5 w-80 min-h-0 shrink overflow-y-auto [scrollbar-width:thin] [scrollbar-color:#52525b_transparent] backdrop-blur-md">
      <div className="flex items-center justify-between gap-2">
        <span className="text-zinc-100 font-semibold">3D 物理修復</span>
        <span className="text-[11px] text-zinc-400">{range ? `F${range.startFrame}–F${range.endFrame}` : '未設定範圍'}</span>
      </div>

      <section className="flex flex-col gap-1">
        <div className={step}>1. 範圍：兩次擊球之間的一段飛行</div>
        <div className="flex gap-1.5">
          <button type="button" disabled={busy} onClick={() => setTrajRefitBound('start', currentFrame)} className={`flex-1 ${smallButton}`} title="把目前播放的這一格設為起點">
            起點 {trajRefit.startFrame != null ? `F${trajRefit.startFrame}` : '—'} ← F{currentFrame}
          </button>
          <button type="button" disabled={busy} onClick={() => setTrajRefitBound('end', currentFrame)} className={`flex-1 ${smallButton}`} title="把目前播放的這一格設為終點">
            終點 {trajRefit.endFrame != null ? `F${trajRefit.endFrame}` : '—'} ← F{currentFrame}
          </button>
        </div>
        <p className={hint}>頭尾可以是擊球那一格，只改寫這段範圍。{!range && '也可以在 3D 依序點兩個紅點當起點與終點。'}</p>
        {range && <div className="flex flex-col gap-1">
            {[['start', range.startFrame, trajRefit.pinStart, '起點'], ['end', range.endFrame, trajRefit.pinEnd, '終點']].map(([which, frame, pin, label]) => <label key={which} className="flex items-center gap-1.5 text-[11px] text-zinc-300">
                <span className="w-24 shrink-0">{label} F{frame} 必須經過</span>
                <select value={pin || ''} disabled={busy} onChange={event => setTrajRefitPin(which, event.target.value || null)} className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-1 py-0.5 text-zinc-200">
                  <option value="">不固定</option>
                  <option value="pairwise" disabled={!pairwiseFrames.has(frame)}>2D 重建點{pairwiseFrames.has(frame) ? '' : '（這格沒有）'}</option>
                  <option value="traj" disabled={!trajByFrame.has(frame)}>原本的 3D 點{trajByFrame.has(frame) ? '' : '（這格沒有）'}</option>
                </select>
              </label>)}
          </div>}
      </section>

      <section className="flex flex-col gap-1">
        <div className={step}>2. 2D 重建點 拿來擬合</div>
        <p className={hint}>2D 球心有誤時先在影片修正。若 3D 也有誤，切到「修正後」的 2D 來源再預覽。</p>
        {range && <>
          <label className="flex items-center gap-2">
            <span>中間固定點 F{currentFrame}</span>
            <select aria-label="目前影格的固定點來源" className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-1 py-0.5"
              value={trajRefit.interiorPins[currentFrame] || ''}
              disabled={busy || currentFrame <= range.startFrame || currentFrame >= range.endFrame}
              onChange={event => setInteriorPin(currentFrame, event.target.value)}>
              <option value="">不固定</option>
              <option value="pairwise" disabled={!pairwiseFrames.has(currentFrame)}>2D 重建點</option>
              <option value="traj" disabled={!trajByFrame.has(currentFrame)}>原本的 3D 點</option>
            </select>
          </label>
          <div className="flex flex-wrap gap-1">
            {Object.entries(trajRefit.interiorPins).map(([frame, source]) =>
              <FrameChip key={frame} frame={Number(frame)} label={source === 'pairwise' ? '固定 2D 重建' : '固定 3D'}
                tone="excluded" disabled={busy} onSeek={seekFrame} onRemove={value => setInteriorPin(value, null)} />)}
          </div>
        </>}
        {trajRefit.excludedFrames.length > 0 && <div className="flex flex-wrap gap-1">
            {trajRefit.excludedFrames.map(frame => <FrameChip key={frame} frame={frame} label="剔除" tone="excluded" disabled={busy} onSeek={seekFrame} onRemove={toggleTrajRefitExcluded} />)}
          </div>}
      </section>

      {range && setupProblem && <div className="text-[11px] text-amber-300">{setupProblem}</div>}
      {previewing && <div className="text-[11px] text-sky-300">計算預覽中…</div>}
      {metrics && !previewing && <div className="rounded border border-emerald-800/60 bg-emerald-950/30 px-2 py-1 text-[11px] text-emerald-200">
          綠線是預覽：
          {metrics.rms_m != null ? `和 2D 點平均差 ${(metrics.rms_m * 100).toFixed(1)} cm；` : '沒有 2D 點可比對；'}
          {metrics.filled_frames ? `${metrics.filled_frames} 幀沒有 2D 點，${metrics.method === 'interpolation' ? '用內插 / 外插' : '用物理弧線'}補上；` : ''}
          套用會改寫 {metrics.updated_frames} 幀、新增 {metrics.created_frames} 幀
        </div>}
      {(meta?.warnings || []).map(text => <div key={text} className="rounded border border-amber-800/70 bg-amber-950/40 px-2 py-1 text-[11px] text-amber-200">
          {text}
        </div>)}
      {errorText && <div role="alert" className="rounded border border-rose-800/70 bg-rose-950/40 px-2 py-1 text-[11px] text-rose-300">
          {errorText}
        </div>}
      {statusText && !errorText && <div role="status" className="text-[11px] text-sky-300">{statusText}</div>}

      <section className="flex flex-col gap-1.5">
        <div className={step}>3. 套用</div>
        <button type="button" onClick={applyRefit} disabled={!range || Boolean(setupProblem) || busy || previewing || !metrics || Boolean(errorText)} className="bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white rounded px-2.5 py-1.5 font-medium transition-colors">
          {busy ? '處理中…' : '套用修復'}
        </button>
      </section>

      <div className="flex items-center gap-1.5">
        <button type="button" onClick={undoRefit} disabled={!undoStack.length || busy} className={smallButton} title="復原最近一次套用（含刪除補上的格子）">
          ↶ 上一步
        </button>
        <button type="button" onClick={redoRefit} disabled={!redoStack.length || busy} className={smallButton} title="重做剛才復原的修復">
          ↷ 下一步
        </button>
        <button type="button" onClick={() => {
        clearTrajRefit();
        setStatusText('');
      }} disabled={busy} className="ml-auto px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-35 text-zinc-300">
          清除設定
        </button>
      </div>
    </div>;
}
