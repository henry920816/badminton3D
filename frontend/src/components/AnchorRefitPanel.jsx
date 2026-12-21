import { flightsFor, flightAt, previewRisk } from '../utils/refitFlights.js';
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
    const detail = parsed?.detail || parsed?.message || parsed;
    return typeof detail === 'string' ? detail : raw;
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
  pairwisePoints, pairwiseStatus, locked = false, onBusyChange, onCommitted, pointRevision = 0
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

  const [writing, setWriting] = useState(false);
  const busy = writing || locked;
  const setBusy = value => {
    setWriting(value);
    onBusyChange?.(value);
  };
  const [previewing, setPreviewing] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const hits = useAppStore(s => s.hits);
  const rallies = useAppStore(s => s.rallies);
  const revision = useAppStore(s => s.pairwiseRevision);
  const rally = rallies.find(r => currentFrame >= r.start_frame && currentFrame <= r.end_frame);
  const flights = useMemo(() => flightsFor(hits, rally), [hits, rally]);
  const [retry, setRetry] = useState(0);
  const previewSeq = useRef(0);

  const range = normalizeRefitRange(trajRefit.startFrame, trajRefit.endFrame);
  const setupProblem = refitSetupProblem(range);
  const pairwiseFrames = useMemo(() => new Set((pairwisePoints || []).map(point => point.frame)), [pairwisePoints]);

  // 範圍、剔除或 2D 來源一改就自動重算預覽（store 會先清掉舊預覽）
  useEffect(() => {
    const seq = ++previewSeq.current;
    setTraj3DPreviewPoints([]);
    setTrajRefitPreviewMeta(null);
    setStatusText('');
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
    return () => { clearTimeout(timer); previewSeq.current += 1; };
    // range 是由 trajRefit 算出來的，跟著 trajRefit 變
  }, [matchId, trajRefit, ball2DSource, setupProblem, revision, retry, pointRevision]);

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
    if (!ready || matchId == null) return;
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
      onCommitted?.();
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
      previewSeq.current += 1;
      setTraj3DPreviewPoints([]);
      setTrajRefitPreviewMeta(null);
      setPreviewing(false);
      moveTrajRefitVersion('undo');
      if (res.hits_changed) await refreshTimeline();
      onCommitted?.();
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
      previewSeq.current += 1;
      setTraj3DPreviewPoints([]);
      setTrajRefitPreviewMeta(null);
      setPreviewing(false);
      moveTrajRefitVersion('redo');
      if (res.hits_changed) await refreshTimeline();
      onCommitted?.();
      setStatusText(`已重做 F${res.start_frame}–F${res.end_frame}`);
    } catch (err) {
      setErrorText(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const metrics = meta?.metrics;
  const active = flightAt(flights, currentFrame);
  const selected = flights.findIndex(f => f.startFrame === range?.startFrame && f.endFrame === range?.endFrame);
  const index = selected >= 0 ? selected : active;
  const outside = Boolean(range) && rallies.length > 0 && (!rally || range.startFrame < rally.start_frame || range.endFrame > rally.end_frame);
  const risk = outside ? '' : previewRisk(range, flights, metrics);
  const total = range ? range.endFrame - range.startFrame + 1 : 0;
  const choose = (i, jump) => {
    const f = flights[i];
    if (!f || busy) return;
    setPlaying(false);
    if (jump) seekFrame(Math.floor((f.startFrame + f.endFrame)/2));
    if (i === selected) { setRetry(n => n+1); return; }
    clearTrajRefit();
    setTrajRefitBound('start', f.startFrame);
    setTrajRefitBound('end', f.endFrame);
  };
  const inside = range && currentFrame >= range.startFrame && currentFrame <= range.endFrame;
  const endpoint = currentFrame === range?.startFrame ? 'start' : currentFrame === range?.endFrame ? 'end' : null;
  const pin = endpoint ? (endpoint === 'start' ? trajRefit.pinStart : trajRefit.pinEnd) : trajRefit.interiorPins[currentFrame];
  const excluded = trajRefit.excludedFrames.includes(currentFrame);
  const fix = source => {
    setPlaying(false);
    if (excluded) toggleTrajRefitExcluded(currentFrame);
    if (endpoint) setTrajRefitPin(endpoint, pin === source ? null : source);
    else setInteriorPin(currentFrame, pin === source ? null : source);
  };
  const hint = 'text-[11px] text-zinc-400 leading-4';
  const smallButton = 'px-2 py-1.5 rounded-md border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-100';
  const action = 'rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium px-2 py-1.5 disabled:opacity-40';
  const ready = inside && !outside && !setupProblem && !busy && !previewing && metrics && !errorText;

  return <div className="flex flex-col w-full h-full min-h-0 overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950/95 text-xs text-zinc-100 shadow-xl">
    <header className="shrink-0 flex justify-between items-center px-3 py-2 border-b border-zinc-800">
      <strong>整拍修正</strong>
      <span className="text-zinc-400">2D · {ball2DSource === 'corrected' ? '修正後' : '原始'}　<span className="text-sky-300 font-mono">F{currentFrame}</span></span>
    </header>
    <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2 [scrollbar-width:thin]">
      <section className="space-y-1.5">
        <div className="grid grid-cols-[1fr_1.6fr_1fr] gap-1">
          <button className={smallButton} disabled={busy || index <= 0} onClick={() => choose(index-1,true)}>‹ 上一拍</button>
          <button className={action} disabled={busy || !flights.length} onClick={() => choose(active >= 0 ? active : currentFrame < flights[0].startFrame ? 0 : flights.length-1, active < 0)}>
            {active < 0 && flights.length ? '選最近一拍' : selected >= 0 && active === selected ? '重新預覽' : '選目前這拍'}
          </button>
          <button className={smallButton} disabled={busy || index < 0 || index+1 >= flights.length} onClick={() => choose(index+1,true)}>下一拍 ›</button>
        </div>
        {!flights.length && <p className={hint}>目前沒有成對的擊球標記，請手動選範圍。</p>}
        {range ? <div className="flex items-center justify-between bg-zinc-900 rounded px-2 py-1">
          <button className="py-1 text-sky-300" onClick={() => seekFrame(range.startFrame)}>F{range.startFrame}</button>
          <span className={hint}>{selected >= 0 && `第 ${selected+1} 拍 · `}{total} 幀</span>
          <button className="py-1 text-sky-300" onClick={() => seekFrame(range.endFrame)}>F{range.endFrame}</button>
        </div> : <p className={hint}>{trajRefit.startFrame != null ? `起點 F${trajRefit.startFrame}，再選終點。` : '選一拍就會自動預覽。也可在 3D 點兩個紅點。'}</p>}
        <details open={!flights.length || undefined}>
          <summary className="cursor-pointer text-zinc-300 py-1">手動選範圍與固定端點</summary>
          <div className="flex gap-1 mb-1">
            {['start','end'].map(key => <button key={key} className={smallButton+' flex-1'} disabled={busy} onClick={() => { setPlaying(false); setTrajRefitBound(key,currentFrame); }}>
              {key === 'start' ? '設為起點' : '設為終點'} {trajRefit[key+'Frame'] != null && 'F'+trajRefit[key+'Frame']}
            </button>)}
          </div>
        {range && <div className="flex flex-col gap-1">
            {[['start', range.startFrame, trajRefit.pinStart, '起點'], ['end', range.endFrame, trajRefit.pinEnd, '終點']].map(([which, frame, pin, label]) => <label key={which} className="flex items-center gap-1.5 text-[11px] text-zinc-300">
                <span className="w-24 shrink-0">{label} F{frame} 必須經過</span>
                <select value={pin || ''} disabled={busy} onChange={event => { if (event.target.value && trajRefit.excludedFrames.includes(frame)) toggleTrajRefitExcluded(frame); setTrajRefitPin(which, event.target.value || null); }} className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-1 py-0.5 text-zinc-200">
                  <option value="">不固定</option>
                  <option value="pairwise" disabled={!pairwiseFrames.has(frame)}>2D 重建點{pairwiseFrames.has(frame) ? '' : '（這格沒有）'}</option>
                  <option value="traj" disabled={!trajByFrame.has(frame)}>原本的 3D 點{trajByFrame.has(frame) ? '' : '（這格沒有）'}</option>
                </select>
              </label>)}
          </div>}
        </details>
      </section>
      {outside && <button className={smallButton+' w-full'} onClick={() => seekFrame(range.startFrame)}>已離開選取的回合，返回 F{range.startFrame}</button>}
      {range && !outside && <section className="border-t border-zinc-800 pt-2 space-y-1.5">
        <div className="flex items-center justify-between">
          <strong>固定球的位置 <span className={hint}>選用</span></strong>
          <div className="flex items-center gap-1">
            <button className={smallButton} aria-label="上一幀" disabled={!inside || currentFrame <= range.startFrame} onClick={() => seekFrame(currentFrame-1)}>‹</button>
            <span className="font-mono">F{currentFrame}</span>
            <button className={smallButton} aria-label="下一幀" disabled={!inside || currentFrame >= range.endFrame} onClick={() => seekFrame(currentFrame+1)}>›</button>
          </div>
        </div>
        {!inside ? <button className={smallButton+' w-full'} onClick={() => seekFrame(Math.floor((range.startFrame+range.endFrame)/2))}>回到 F{range.startFrame}–F{range.endFrame} 才能套用</button> : <>
          <div className="grid grid-cols-2 gap-1">
            {[['traj','原 3D 點',trajByFrame.has(currentFrame)],['pairwise','2D 重建點',pairwiseFrames.has(currentFrame)]].map(([source,label,exists]) =>
              <button key={source} aria-pressed={pin === source} disabled={busy || (!exists && pin !== source)} className={pin === source ? action : smallButton}
                onClick={() => fix(source)}>{pin === source ? '✓ 取消固定' : '固定'}{label}</button>)}
          </div>
          <p className={hint}>{pairwiseStatus === 'loading' ? '正在載入重建點…' : pairwiseStatus === 'error' ? '重建點載入失敗。' : !pairwiseFrames.has(currentFrame) ? (trajByFrame.has(currentFrame) ? '這幀缺少 2D 重建點，可固定原 3D 點。' : '這幀沒有可固定的球點，請選相鄰影格。') : pin ? '綠線會通過固定點。再按一次可取消。' : '要讓綠線通過這一幀，請選擇可信的球點。'}</p>
          {pairwiseFrames.has(currentFrame) && !pin && <button disabled={busy} className="text-sky-300" onClick={() => toggleTrajRefitExcluded(currentFrame)}>{excluded ? '恢復這幀的 2D 重建點' : '排除這幀的 2D 重建點'}</button>}
        </>}
          <div className="flex flex-wrap gap-1">
            {Object.entries(trajRefit.interiorPins).map(([frame, source]) =>
              <FrameChip key={frame} frame={Number(frame)} label={source === 'pairwise' ? '固定 2D 重建' : '固定 3D'}
                tone="excluded" disabled={busy} onSeek={seekFrame} onRemove={value => setInteriorPin(value, null)} />)}
          </div>
        {trajRefit.excludedFrames.length > 0 && <div className="flex flex-wrap gap-1">
            {trajRefit.excludedFrames.map(frame => <FrameChip key={frame} frame={frame} label="剔除" tone="excluded" disabled={busy} onSeek={seekFrame} onRemove={toggleTrajRefitExcluded} />)}
          </div>}
      </section>}
      {setupProblem && range && <p className="text-amber-300">{setupProblem}</p>}
      {metrics && !previewing && <section className="rounded-md bg-zinc-900 p-2 space-y-1.5">
        <div className="flex justify-between"><strong className="text-emerald-300">綠線預覽</strong>
          <span>2D 觀測 {metrics.observation_count ?? '—'} / {total} 幀</span></div>
        <div className="h-1 rounded bg-zinc-700 overflow-hidden"><div className="h-full bg-sky-400" style={{width:Math.min(100,100*(metrics.observation_count || 0)/total)+'%'}} /></div>
        <div className="flex justify-between text-zinc-300"><span>推算 {metrics.filled_frames ?? '—'} 幀</span>
          <span>{metrics.rms_m == null ? '無法比對' : `擬合誤差 ${(metrics.rms_m*100).toFixed(1)} cm`}</span></div>
        <p className={hint}>套用後更新 {metrics.updated_frames ?? 0} 幀，新增 {metrics.created_frames ?? 0} 幀</p>
      </section>}
      {(meta?.warnings || []).map(text => <div key={text} className="rounded border border-amber-800/70 bg-amber-950/40 px-2 py-1 text-[11px] text-amber-200">
          {text}
        </div>)}
      {errorText && <div role="alert" className="rounded border border-rose-800/70 bg-rose-950/40 px-2 py-1 text-[11px] text-rose-300">
          {errorText}
        </div>}
      {statusText && !errorText && <div role="status" className="text-[11px] text-sky-300">{statusText}</div>}

      {errorText && <button className={smallButton} onClick={() => setRetry(n => n+1)}>重試預覽</button>}
    </div>
    <footer className="shrink-0 p-2 border-t border-zinc-700 bg-zinc-900 space-y-1.5">
      {range && !inside && !outside && <p className="text-sky-300 text-[11px]">目前影格在範圍外，請重新選拍或回到原範圍。</p>}
      {risk && inside && <p className="text-amber-300 text-[11px]" role="status">{risk}</p>}
      <div className="flex gap-1 whitespace-nowrap text-[11px]">
        <button className={smallButton} disabled={!undoStack.length || busy || previewing} onClick={undoRefit}>↶ 復原整拍</button>
        <button className={smallButton} disabled={!redoStack.length || busy || previewing} onClick={redoRefit}>↷ 重做整拍</button>
        <button className={smallButton} disabled={busy} onClick={() => {clearTrajRefit();setStatusText('');}}>清除</button>
        <button disabled={!ready} onClick={applyRefit} className="flex-1 bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 rounded-md text-white font-medium">
          {busy ? '處理中…' : previewing ? '預覽中…' : ready ? `套用 ${total} 幀` : '套用修正'}
        </button>
      </div>
    </footer>
  </div>;
}
