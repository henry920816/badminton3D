import Edit2DHistoryControls from './Edit2DHistoryControls.jsx';
import { problemFrames, findProblem, frameMap, selectionFor, canAlign } from '../utils/problemFrames.mjs';
import { refreshRange, replaceRange } from '../utils/reviewSync.mjs';
import { API_BASE } from '../config.js';
import { bands, bandColor, bandIndex } from '../utils/errorBands.mjs';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { useAppStore } from '../store.js';
import { PlaybackUI } from './TimelinePanel.jsx';
import CourtXYZPanel from './CourtXYZPanel.jsx';
import Ball2DTrackPanel from './Ball2DTrackPanel.jsx';
import { buildBall2DTrackRows } from '../utils/ball2DTrackDiagnostics.js';
import { buildCourtXYZData } from '../utils/courtXYZDiagnostics.js';
import { findBlueRun, isBlueCell } from '../utils/blueReviewSelection.js';
import { getQualityCameraRows, qualityGridHit } from '../utils/qualityCameraRows.js';
const ROW_HEIGHT_FALLBACK = 26;
const MIN_ROW_HEIGHT = 16;
const MIN_ZOOM_FRAMES = 10;
const BLUE_HOLD_MS = 600;
const POINTER_MOVE_LIMIT = 7;
const AVAILABLE_CAMERA_MIN = 3;
const MAX_CAMERA_GRID_FRAMES = 6000;
function usePanelSize(ref) {
  const [size, setSize] = useState({
    width: 0,
    height: 0
  });
  useEffect(() => {
    if (!ref.current) {
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      const {
        width,
        height
      } = entry.contentRect;
      setSize({
        width,
        height
      });
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
function findCurrentRally(rallies, currentFrame, activeItem) {
  const sorted = [...rallies].sort((first, second) => first.start_frame - second.start_frame);
  if (activeItem?.type === 'rally') {
    const active = sorted.find(rally => rally.id === activeItem.id);
    if (active) {
      return active;
    }
  }
  return sorted.find(rally => currentFrame <= rally.end_frame) || null;
}
export default function Quality2DPanel({ toolsRef, detailsRef, editorBusy, onBusyChange }) {
  const [historyBusy, setHistoryBusy] = useState(false);
  const setBall2DSource = useAppStore(state => state.setBall2DSource);
  const matchId = useAppStore(state => state.matchId);
  const fps = useAppStore(state => state.fps) || 50;

  // 依目前選的 2D 來源（原始 / 修正後）做2D標註檢查/修正
  const ball2DSource = useAppStore(state => state.ball2DSource);
  const ball2DCorrectionTick = useAppStore(state => state.ball2DCorrectionTick);
  const ball2DHistoryRevision = useAppStore(state => state.ball2DHistoryRevision);
  const currentFrame = useAppStore(state => state.currentFrame);
  const setCurrentFrame = useAppStore(state => state.setCurrentFrame);
  const setCurrentTime = useAppStore(state => state.setCurrentTime);
  const bottomView = useAppStore(state => state.bottomView);
  const setBottomView = useAppStore(state => state.setBottomView);
  const cameras = useAppStore(state => state.cameras) || [];
  const setActiveCamera = useAppStore(state => state.setActiveCamera);
  const setSceneCameraTarget = useAppStore(state => state.setSceneCameraTarget);
  const rallies = useAppStore(state => state.rallies) || [];
  const activeItem = useAppStore(state => state.activeItem);
  const setActiveItem = useAppStore(state => state.setActiveItem);
  const setSelectionRange = useAppStore(state => state.setSelectionRange);
  const setPlaying = useAppStore(state => state.setPlaying);
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const draggingRef = useRef(false);
  const pressRef = useRef(null);
  const suppressDoubleClickUntilRef = useRef(0);
  const hideBusyRef = useRef(false);
  const [hidingBlue, setHidingBlue] = useState(false);
  const [hideHint, setHideHint] = useState('');
  const size = usePanelSize(wrapRef);
  const [grid, setGrid] = useState([]);
  const [loadedRallyId, setLoadedRallyId] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [autoRepairing, setAutoRepairing] = useState(false);
  const [autoRepairResult, setAutoRepairResult] = useState(null);
  const [zoom, setZoom] = useState(null);
  const [extras, setExtras] = useState(false);
  const [showGuide, setShowGuide] = useState(false);

  const [showXYZ, setShowXYZ] = useState(false);
  const [show2DTrack, setShow2DTrack] = useState(false);
  const [trackCameraIndex, setTrackCameraIndex] = useState(null);
  const trajByFrame = useAppStore(state => state.trajByFrame);
  const currentRally = useMemo(() => findCurrentRally(rallies, currentFrame, activeItem), [rallies, currentFrame, activeItem]);
  const sortedCameras = useMemo(() => getQualityCameraRows(cameras), [cameras]);

  const lastScan = useRef(null);
  const [retry, setRetry] = useState(0);
  const start = currentRally?.start_frame;
  const end = currentRally?.end_frame;
  const rallyId = currentRally?.id;
  const tick = ball2DSource === 'corrected' && ball2DCorrectionTick?.matchId === matchId
    ? ball2DCorrectionTick : null;
  const scanKey = JSON.stringify([matchId, rallyId, start, end, ball2DSource, ball2DHistoryRevision, retry]);
  useEffect(() => {
    if (matchId == null || rallyId == null) {
      lastScan.current = null;
      setLoadedRallyId(null);
      setScanning(false);
      setGrid([]);
      return;
    }
    let cancelled = false;
    const previous = lastScan.current;
    const [first, last] = refreshRange(previous, scanKey, start, end, tick);
    const partial = first !== start || last !== end;
    setScanning(true);
    setScanError('');
    if (!partial) setGrid([]);
    const run = async () => {
      try {
        if (end - start + 1 > MAX_CAMERA_GRID_FRAMES) throw new Error('此 Rally 超過 6000 幀');
        const rows = await api.getTraj2DCameraGrid(matchId, first, last, ball2DSource);
        if (cancelled) return;
        const next = replaceRange(partial ? previous.rows : rows, rows, first, last);
        lastScan.current = {key: scanKey, seq: tick?.seq || 0, rows: next};
        setGrid(next);
        setLoadedRallyId(rallyId);
      } catch (error) {
        if (cancelled) return;
        lastScan.current = null;
        setScanError(error?.message || String(error));
        setGrid([]);
        setLoadedRallyId(null);
      } finally {
        if (!cancelled) setScanning(false);
      }
    };
    run();
    return () => { cancelled = true; };
  }, [scanKey, tick, matchId, rallyId, start, end, ball2DSource]);

  /*
   * 換 Rally 時，
   * 重設顯示範圍。
   */
  useEffect(() => {
    setAutoRepairResult(null);
    if (!currentRally) {
      setZoom(null);
      return;
    }
    setZoom({
      start: currentRally.start_frame,
      len: Math.max(1, currentRally.end_frame - currentRally.start_frame + 1)
    });
  }, [currentRally?.id]);

  // 色塊以實際的回投像素誤差為準；原始 3D 經其他相機驗證時優先。
  // 儲存完整條目，滑鼠移動時也能顯示誤差來源與精確數值。
  const qualityByFrame = useMemo(() => frameMap(grid), [grid]);
  const selectedTrackCamera = sortedCameras.some(camera => Number(camera.index) === trackCameraIndex) ? trackCameraIndex : Number(sortedCameras[0]?.index ?? 0);
  const trackPayloadSupported = grid.some(row => (row.cameras || []).some(camera => Object.prototype.hasOwnProperty.call(camera, 'track_observed_2d')));
  const trackRows = useMemo(() => show2DTrack ? buildBall2DTrackRows(grid, selectedTrackCamera) : [], [show2DTrack, grid, selectedTrackCamera]);
  const selectTrackCamera = cameraIndex => {
    setTrackCameraIndex(Number(cameraIndex));
    const camera = sortedCameras.find(item => Number(item.index) === Number(cameraIndex));
    if (camera) {
      setActiveCamera(camera.id);
      setSceneCameraTarget(camera.id);
    }
  };
  const xyzRows = useMemo(() => showXYZ && currentRally ? buildCourtXYZData(trajByFrame, grid, currentRally.start_frame, currentRally.end_frame) : [], [showXYZ, trajByFrame, grid, currentRally?.start_frame, currentRally?.end_frame]);
  // Warn explicitly when the backend has not been updated to return the
  // original-3D reprojection field. Otherwise "no field" looks like "no 3D".
  const missingProjectionApi = useMemo(() => grid.some(row => (row.cameras || []).some(entry => !Object.prototype.hasOwnProperty.call(entry, 'review_status'))), [grid]);
  const dataReady = Boolean(currentRally && loadedRallyId === currentRally.id && !scanning);
  const rallyFrameCount = currentRally ? Math.max(1, currentRally.end_frame - currentRally.start_frame + 1) : 1;
  const isZoomed = Boolean(zoom && currentRally && zoom.len < rallyFrameCount - 0.5);
  const viewStartFrame = currentRally ? Math.max(currentRally.start_frame, Math.floor(zoom?.start ?? currentRally.start_frame)) : 0;
  const viewFrameCount = currentRally ? Math.max(1, Math.min(rallyFrameCount, Math.round(zoom?.len ?? rallyFrameCount))) : 1;
  const viewEndFrame = currentRally ? Math.min(currentRally.end_frame, viewStartFrame + viewFrameCount - 1) : 0;
  const counts = useMemo(() => {
    const values = bands.map(() => 0);
    for (let f = viewStartFrame; f <= viewEndFrame; f++) {
      const row = qualityByFrame.get(f);
      if (!row) continue;
      for (const camera of sortedCameras) {
        const index = bandIndex(row.get(Number(camera.index))?.review_error_px);
        if (index >= 0) values[index]++;
      }
    }
    return values;
  }, [qualityByFrame, sortedCameras, viewStartFrame, viewEndFrame]);
  const rowCount = sortedCameras.length;
  const totalRows = rowCount;
  const rowHeight = size.height > 0 ? size.height / Math.max(1, totalRows) : ROW_HEIGHT_FALLBACK;
  const resetZoom = () => {
    if (!currentRally) {
      return;
    }
    setZoom({
      start: currentRally.start_frame,
      len: rallyFrameCount
    });
  };

  const activeId = useAppStore(state => state.activeCameraId);
  const active = sortedCameras.find(camera => camera.id === activeId);
  const [single, setSingle] = useState(false);
  const [aligning, setAligning] = useState(false);
  const problems = useMemo(() => problemFrames(qualityByFrame, sortedCameras), [qualityByFrame, sortedCameras]);
  const [finding, setFinding] = useState(false);
  const [navNote, setNavNote] = useState('');
  const navToken = useRef(0);
  useEffect(() => {
    setFinding(false);
    setNavNote('');
    return () => { navToken.current++; };
  }, [scanKey, currentFrame, tick, rallies, activeId]);
  const writing = aligning || autoRepairing || hidingBlue;
  const locked = writing || historyBusy || editorBusy;
  const busy = finding || locked || !dataReady;
  useEffect(() => {
    onBusyChange?.(writing || historyBusy || finding);
    return () => onBusyChange?.(false);
  }, [writing, historyBusy, finding, onBusyChange]);
  const row = qualityByFrame.get(currentFrame);
  const targetCount = row ? [...row.values()].filter(cell =>
    (!single || Number(cell.camera_index) === Number(active?.index)) && canAlign(cell, single)).length : 0;
  const jumpProblem = async direction => {
    if (busy || hideBusyRef.current) return;
    setPlaying(false);
    const token = ++navToken.current;
    const valid = () => {
      const state = useAppStore.getState();
      return token === navToken.current && state.matchId === matchId && !state.playing &&
        state.currentFrame === currentFrame && state.ball2DSource === ball2DSource &&
        state.ball2DHistoryRevision === ball2DHistoryRevision;
    };
    setFinding(true);
    setNavNote('');
    setAutoRepairResult(null);
    setHideHint('');
    try {
      const target = await findProblem(rallies, rallyId, problems, currentFrame, direction, async rally => {
        setNavNote(`檢查 Rally #${rally.rally_index}…`);
        const first = rally.start_frame, last = rally.end_frame;
        if (last - first + 1 > MAX_CAMERA_GRID_FRAMES) throw new Error(`Rally #${rally.rally_index} 超過 6000 幀`);
        const rows = await api.getTraj2DCameraGrid(matchId, first, last, ball2DSource);
        replaceRange([], rows, first, last);
        return problemFrames(frameMap(rows), sortedCameras);
      }, valid);
      if (!valid()) return;
      if (!target) {
        setNavNote(direction > 0 ? '後面沒有問題幀' : '前面沒有問題幀');
        return;
      }
      setNavNote('');
      useAppStore.setState(selectionFor(target, fps));
      selectTrackCamera(target.index);
      if (target.rally.id === rallyId && (target.frame < viewStartFrame || target.frame > viewEndFrame)) {
        setZoom({start: Math.max(start, Math.min(end - viewFrameCount + 1,
          target.frame - Math.floor(viewFrameCount / 2))), len: viewFrameCount});
      }
    } catch (error) {
      if (valid()) setNavNote('跳轉失敗 · ' + error.message);
    } finally {
      if (navToken.current === token) {
        setFinding(false);
        if (!valid()) setNavNote('');
      }
    }
  };
  useEffect(() => {
    const key = event => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey ||
          event.target?.closest?.('input,textarea,select,[contenteditable=true]')) return;
      if (!['[', ']'].includes(event.key) || busy) return;
      event.preventDefault();
      jumpProblem(event.key === '[' ? -1 : 1);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const alignFrame = async () => {
    if (busy || hideBusyRef.current || !targetCount || !row || (single && !active)) return;
    hideBusyRef.current = true;
    setPlaying(false);
    setAligning(true);
    setAutoRepairResult(null);
    setHideHint('');
    try {
      const params = new URLSearchParams({frame: String(currentFrame)});
      if (single) params.set('camera_index', String(active.index));
      const response = await fetch(`${API_BASE}/matches/${matchId}/traj2d/align-frame?${params}`, {method:'POST'});
      if (!response.ok) throw new Error(response.status === 404 ? '請確認已重啟 V8.2 後端' : '對齊失敗，請重新整理');
      const result = await response.json();
      const store = useAppStore.getState();
      if (store.matchId !== matchId) return;
      if (result.points) store.refreshAfter2DHistory();
      else if (store.ball2DSource !== 'corrected') store.setBall2DSource('corrected');
      else setRetry(n => n + 1);
      setAutoRepairResult({message: result.points
        ? `Frame ${result.frame} · 已對齊 ${result.points} 點，可按「上一步」復原`
        : `Frame ${result.frame} · 沒有可對齊的點，已保留既有修正`});
    } catch (error) {
      if (useAppStore.getState().matchId === matchId) setAutoRepairResult({error:error.message});
    } finally {
      hideBusyRef.current = false;
      setAligning(false);
    }
  };
  const repairOnce = async () => {
    if (!currentRally || matchId == null || hideBusyRef.current || autoRepairing || scanning) return;
    hideBusyRef.current = true;
    setPlaying(false);
    setAutoRepairing(true);
    setAutoRepairResult(null);
    setHideHint('');
    try {
      const response = await fetch(`${API_BASE}/matches/${matchId}/traj2d/repair-once`, { method: 'POST' });
      if (response.status === 404) throw new Error('請確認已重啟新版後端，且資料集存在');
      if (!response.ok) throw new Error('請重新載入以確認修正結果');
      const result = await response.json();
      const store = useAppStore.getState();
      if (store.matchId !== matchId) return;
      if (result.points) store.refreshAfter2DHistory();
      else if (store.ball2DSource !== 'corrected') store.setBall2DSource('corrected');
      else setRetry(n => n + 1);
      setAutoRepairResult({ message: result.points
        ? `已檢查全部 Rally · 修正 ${result.rallies} 個 Rally、${result.frames} 幀、${result.points} 個標註，可按「上一步」整批復原`
        : `已檢查全部 Rally · 沒有可自動修正的標註` });
    } catch (error) {
      if (useAppStore.getState().matchId === matchId) setAutoRepairResult({error: error.message});
    } finally {
      hideBusyRef.current = false;
      setAutoRepairing(false);
    }
  };
  // 點藍色只改該幀；長按取「逐格連續」的藍色，不用總覽的缺幀合併。
  const hideBlueFrames = async (cameraIndex, frames) => {
    if (!frames.length || !dataReady || hideBusyRef.current || autoRepairing || matchId == null) return;
    hideBusyRef.current = true;
    setHidingBlue(true);
    setHideHint('');
    setPlaying(false);
    try {
      const result = await api.hideBlue2DLabels(matchId, cameraIndex, frames);
      if (useAppStore.getState().matchId !== matchId) return;
      useAppStore.getState().refreshAfter2DHistory();
      setHideHint(`已移除 Cam ${cameraIndex} 的 ${result.hidden_points} 個 2D 標註（僅修正層，可復原）`);
      setAutoRepairResult(null);

    } catch (error) {
      setHideHint(`移除失敗：${error?.message || String(error)}`);
      console.error(error);
    } finally {
      hideBusyRef.current = false;
      setHidingBlue(false);
    }
  };

  /*
   * 畫品質 Grid。
   */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.width <= 0 || rowCount === 0 || !currentRally) {
      return;
    }
    canvas.title = '';
    const height = rowHeight * totalRows;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, size.width * scale);
    canvas.height = Math.max(1, height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const width = size.width;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, width, height);
    const startFrame = viewStartFrame;
    const endFrame = viewEndFrame;
    const pxPerFrame = width / viewFrameCount;
    const colorForCell = (cameraIndex, frame) =>
      bandColor(dataReady ? qualityByFrame.get(frame)?.get(cameraIndex)?.review_error_px : null);
    sortedCameras.forEach((camera, rowIndex) => {
      const cameraIndex = Number(camera.index);
      const rowTop = rowHeight * rowIndex;
      let camRunStartFrame = startFrame;
      let camRunColor = colorForCell(cameraIndex, startFrame);
      const flushRun = untilFrame => {
        const x = (camRunStartFrame - startFrame) * pxPerFrame;
        const rectWidth = Math.max(1, (untilFrame - camRunStartFrame) * pxPerFrame);
        ctx.fillStyle = camRunColor;
        ctx.fillRect(x, rowTop, rectWidth, rowHeight - 2);
      };
      for (let frame = startFrame + 1; frame <= endFrame + 1; frame += 1) {
        const color = frame <= endFrame ? colorForCell(cameraIndex, frame) : null;
        if (color !== camRunColor) {
          flushRun(frame);
          camRunStartFrame = frame;
          camRunColor = color;
        }
      }
    });
    ctx.strokeStyle = 'rgba(9,9,11,0.9)';
    ctx.lineWidth = 1;
    for (let rowIndex = 1; rowIndex < totalRows; rowIndex += 1) {
      const y = rowHeight * rowIndex;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
  }, [size.width, rowHeight, totalRows, sortedCameras, qualityByFrame, dataReady, currentRally, viewStartFrame, viewEndFrame, viewFrameCount, rowCount]);
  const cellAtPointer = (clientX, clientY) => {
    if (!currentRally) return null;
    const hit = qualityGridHit(clientX, clientY, canvasRef.current?.getBoundingClientRect(),
      sortedCameras.length, viewStartFrame, viewFrameCount);
    if (!hit) return null;
    const camera = sortedCameras[hit.rowIndex];
    const frame = hit.frame;
    const cameraIndex = Number(camera.index);
    return { frame, cameraIndex,
      blue: !busy && isBlueCell(qualityByFrame.get(frame)?.get(cameraIndex)) };
  };
  const clearPress = () => {
    if (pressRef.current?.timer) clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };
  useEffect(() => () => {
    if (pressRef.current?.timer) clearTimeout(pressRef.current.timer);
  }, []);
  const jumpToCanvasPoint = (clientX, clientY) => {
    const canvas = canvasRef.current;
    if (!canvas || !currentRally || sortedCameras.length === 0) {
      return;
    }
    const hit = qualityGridHit(clientX, clientY, canvas.getBoundingClientRect(),
      sortedCameras.length, viewStartFrame, viewFrameCount);
    if (!hit) return;
    setPlaying(false);
    const frame = hit.frame;
    const camera = sortedCameras[hit.rowIndex];
    setCurrentFrame(frame);
    if (camera) {
      setTrackCameraIndex(Number(camera.index));
      setActiveCamera(camera.id);
      setSceneCameraTarget(camera.id);
    }
  };
  const handlePointerDown = event => {
    if (event.button !== 0 || finding || locked || hideBusyRef.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const selected = cellAtPointer(event.clientX, event.clientY);
    draggingRef.current = true;
    jumpToCanvasPoint(event.clientX, event.clientY);
    clearPress();
    const press = {
      pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      selected, moved: false, held: false, timer: null,
    };
    pressRef.current = press;
    if (selected?.blue) {
      press.timer = setTimeout(() => {
        if (pressRef.current !== press || press.moved || hideBusyRef.current) return;
        press.held = true;
        suppressDoubleClickUntilRef.current = Date.now() + 850;
        const frames = findBlueRun(qualityByFrame, selected.cameraIndex,
          selected.frame, currentRally.start_frame, currentRally.end_frame);
        void hideBlueFrames(selected.cameraIndex, frames);
      }, BLUE_HOLD_MS);
    }
  };
  const handlePointerMove = event => {
    const hit = cellAtPointer(event.clientX, event.clientY);
    const entry = hit ? qualityByFrame.get(hit.frame)?.get(hit.cameraIndex) : null;
    const px = entry?.review_error_px;
    event.currentTarget.title = dataReady && hit && entry
      ? `Cam ${hit.cameraIndex} / Frame ${hit.frame} · ${bandIndex(px) === -2 ? '無有效誤差' : '誤差 ' + px + ' px'}` +
        (hit.blue ? ' · 雙擊移除單點，長按移除連續區段' : '')
      : '';
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > POINTER_MOVE_LIMIT) {
      press.moved = true;
      if (press.timer) clearTimeout(press.timer);
      press.timer = null;
    }
    // 長按成立後，放開滑鼠不再做第二次操作。
    if (draggingRef.current && press.moved && !press.held) {
      jumpToCanvasPoint(event.clientX, event.clientY);
    }
  };
  const stopDragging = event => {
    const press = pressRef.current;
    if (press && press.pointerId === event.pointerId) {
      clearPress();
    }
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  // 單擊只定位；雙擊才移除該格，避免調整時間軸時誤刪。
  const handleDoubleClick = event => {
    if (hideBusyRef.current || Date.now() < suppressDoubleClickUntilRef.current) return;
    const hit = cellAtPointer(event.clientX, event.clientY);
    if (hit?.blue) void hideBlueFrames(hit.cameraIndex, [hit.frame]);
  };
  const handleWheel = event => {
    if (!currentRally || !zoom) {
      return;
    }
    event.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const ratioX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const rallyStart = currentRally.start_frame;
    const rallyEnd = currentRally.end_frame;
    const maxLen = rallyEnd - rallyStart + 1;
    setZoom(previous => {
      const cursorFrame = previous.start + ratioX * previous.len;
      if (event.shiftKey) {
        const zoomFactor = event.deltaY > 0 ? 1.1 : 0.9;
        const nextLen = Math.min(maxLen, Math.max(MIN_ZOOM_FRAMES, previous.len * zoomFactor));
        let nextStart = cursorFrame - ratioX * nextLen;
        nextStart = Math.max(rallyStart, Math.min(nextStart, rallyEnd - nextLen + 1));
        return {
          start: nextStart,
          len: nextLen
        };
      }
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const panFrames = delta / Math.max(1, rect.width) * previous.len;
      let nextStart = previous.start + panFrames;
      nextStart = Math.max(rallyStart, Math.min(nextStart, rallyEnd - previous.len + 1));
      return {
        start: nextStart,
        len: previous.len
      };
    });
  };
  const goToRallyByIndex = targetIndex => {
    const sorted = [...rallies].sort((first, second) => first.start_frame - second.start_frame);
    if (sorted.length === 0) {
      return;
    }
    const index = Math.max(0, Math.min(sorted.length - 1, targetIndex));
    const rally = sorted[index];
    const startSec = rally.start_frame / fps;
    const endSec = rally.end_frame / fps;
    setSelectionRange(startSec, endSec);
    setCurrentTime(startSec);
    setActiveItem('rally', rally.id);
  };
  const goPrevRally = () => {
    const sorted = [...rallies].sort((first, second) => first.start_frame - second.start_frame);
    if (sorted.length === 0) {
      return;
    }
    if (activeItem?.type === 'rally') {
      const index = sorted.findIndex(rally => rally.id === activeItem.id);
      if (index > 0) {
        goToRallyByIndex(index - 1);
        return;
      }
    }
    let targetIndex = -1;
    for (let index = sorted.length - 1; index >= 0; index -= 1) {
      if (sorted[index].start_frame < currentFrame) {
        targetIndex = index;
        break;
      }
    }
    if (targetIndex === -1) {
      targetIndex = 0;
    }
    goToRallyByIndex(targetIndex);
  };
  const goNextRally = () => {
    const sorted = [...rallies].sort((first, second) => first.start_frame - second.start_frame);
    if (sorted.length === 0) {
      return;
    }
    if (activeItem?.type === 'rally') {
      const index = sorted.findIndex(rally => rally.id === activeItem.id);
      if (index !== -1 && index < sorted.length - 1) {
        goToRallyByIndex(index + 1);
        return;
      }
    }
    const targetIndex = sorted.findIndex(rally => rally.start_frame > currentFrame);
    goToRallyByIndex(targetIndex === -1 ? sorted.length - 1 : targetIndex);
  };
  return <div className="h-full w-full min-h-0 min-w-0 flex flex-col bg-zinc-950 overflow-y-auto">
      <div className="qc-head shrink-0 flex items-center gap-1.5 border-b border-zinc-800 bg-zinc-950 min-w-0 overflow-x-auto whitespace-nowrap">
        <div className="flex bg-zinc-900 border border-zinc-800 rounded-md overflow-hidden shrink-0">
          {[['timeline', 'TIMELINE'], ['quality2d', '2D標註檢查/修正'], ['projection2d', '3D/2D 比對']].map(([id, label]) => <button key={id} type="button" onClick={() => setBottomView(id)} className={`
                  px-3
                  py-1
                  text-xs
                  font-bold

                  transition-colors
                  ${bottomView === id ? 'bg-zinc-800 ' + 'text-zinc-100' : 'text-zinc-500 ' + 'hover:text-zinc-200 ' + 'hover:bg-zinc-800/70'}
                `}>
                {label}
              </button>)}
        </div>


        <span className="text-xs text-zinc-400" title={scanError || (currentRally ? [start,end].join('–') : '')}>
          {scanning ? '掃描中…' : scanError ? '掃描失敗' : currentRally ? 'Rally #'+currentRally.rally_index : '請選 Rally'}
        </span>
        <div ref={toolsRef} className="flex items-center gap-1 shrink-0" />
        <div role="group" aria-label="2D 標註來源" className="flex shrink-0 items-center rounded border border-zinc-700 bg-zinc-900 p-0.5 text-xs">
          {['original', 'corrected'].map(value => <button type="button" key={value} disabled={locked || finding}
            onClick={() => setBall2DSource(value)} aria-pressed={ball2DSource === value}
            className={`px-2 py-1 rounded ${ball2DSource === value ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:text-white'}`}>
            {value === 'original' ? '原始' : '修正後'}
          </button>)}
        </div>
        <Edit2DHistoryControls disabled={writing || editorBusy || finding} onBusyChange={setHistoryBusy} />

        {scanError && <button type="button" className="text-xs text-amber-300" onClick={() => setRetry(n => n + 1)}>重新掃描</button>}
        {currentRally && <fieldset disabled={finding || locked || scanning}
          className="flex items-center shrink-0 gap-2 text-xs">
          <button type="button" className="font-semibold bg-zinc-100 text-zinc-950 hover:bg-white px-3 py-1 rounded disabled:opacity-50"
            onClick={repairOnce} title="修正本資料集全部 Rally 的所有相機，可按一次上一步復原">
            {autoRepairing ? '全場修正中…' : '一鍵修正全部 Rally'}
          </button>
        </fieldset>}

        <div className="flex items-center gap-2 text-xs tabular-nums ml-auto" title="各色格數 · 黃 100 至未滿 200、橙 200 至未滿 300、紅 300 以上（px）">
          {bands.map((band, i) => <span key={band.min} className="inline-flex items-center gap-1" title={band.label+' px'}>
            <span className="w-2 h-2 rounded-sm" style={{backgroundColor:band.color}} />
            {dataReady ? counts[i] : '…'}
          </span>)}
        </div>
        <button type="button" className="rounded border border-zinc-700 px-2 py-1 text-xs hover:bg-zinc-800"
          aria-expanded={extras} aria-controls="quality-extras" onClick={() => {setExtras(v => !v); setShowGuide(false);}}>
          {extras ? '收起 ▴' : '更多 ▾'}
        </button>
        {isZoomed && <button type="button" onClick={resetZoom} className="shrink-0 px-2 py-1 text-xs rounded border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800" title="
              回到完整 rally 範圍
            ">
            重置縮放
          </button>}


      </div>
      {extras && <div id="quality-extras" className="flex items-center gap-2 px-2 py-1 border-b border-zinc-800 shrink-0 whitespace-nowrap overflow-x-auto">
        <button type="button" className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-800" onClick={() => setShowGuide(value => !value)} aria-expanded={showGuide} aria-controls="quality-operation-guide">{showGuide ? '收起操作說明' : '操作說明 ?'}</button>
        <div className="flex items-center gap-3 text-xs text-zinc-300 tabular-nums"
          title="目前顯示範圍內各誤差區間的標註數，滑鼠移到格子可查看實際誤差">
          <span>誤差 (px)</span>
          {bands.map((band, i) => <span key={band.min} className="inline-flex items-center gap-1">
            <span className="w-2.5 h-2.5 rounded-sm" style={{backgroundColor: band.color}} />
            {band.label} <b style={{color: band.color}}>{dataReady ? counts[i] : '…'}</b>
          </span>)}
        </div>

        {currentRally && <button type="button" onClick={() => setShow2DTrack(value => !value)} aria-expanded={show2DTrack} className={`shrink-0 px-2 py-1 rounded border text-xs font-semibold ${show2DTrack ? 'border-sky-700 bg-sky-950/50 text-sky-300' : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'}`} title="每台相機 2D X/Y 標註和原始 3D 投影的時間曲線；偵測連續偏離與疑似追蹤切換">
            2D 軌跡 {show2DTrack ? '收起' : '展開'}
          </button>}

        {currentRally && <button type="button" onClick={() => setShowXYZ(value => !value)} aria-expanded={showXYZ} className={`shrink-0 px-2 py-1 rounded border text-xs font-semibold ${showXYZ ? 'border-sky-700 bg-sky-950/50 text-sky-300' : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'}`} title="展開原始 3D 與雙視角暫時 3D 的 X/Y/Z 曲線；標出位置跳動與兩者分歧的影格">
            XYZ 軌跡 {showXYZ ? '收起' : '展開'}
          </button>}

        {currentRally && <span className="text-xs text-zinc-400">顯示 {viewStartFrame}–{viewEndFrame} ／ 全段 {start}–{end}</span>}
      </div>}
      <div className="qc-scroll shrink-0 min-w-0 overflow-x-auto border-b border-zinc-800" style={{containerType:'inline-size'}} role="group" aria-label="2D標註檢查/修正與播放控制">
        <style>{`
          .qc-head {margin-right:88px; padding:3px 8px; min-height:34px}
          .qc-head > *,.quality-controls > * {flex-shrink:0}
          .qc-head,.qc-scroll {scrollbar-width:thin}
          .qc-head button,.quality-controls button,.quality-controls select {padding:2px 6px; height:25px; line-height:16px; font-size:12px}
          .quality-controls {display:flex; align-items:center; gap:5px; min-width:max-content; white-space:nowrap; padding:3px 8px}
          .quality-controls .transport {margin-left:auto; padding-left:4px}
          .quality-controls .transport > div {gap:3px}
          .quality-controls .transport button {padding:1px 4px; height:26px; font-size:11px}
          .quality-controls .transport > div > button {width:26px}
          .quality-controls .scope-note {display:none}
          .qc-scroll:has(.qc-multi) .quality-controls {flex-wrap:wrap; min-width:0}
          .qc-scroll:has(.qc-multi) .qc-edit {order:5; flex-basis:100%; white-space:normal; max-height:115px; overflow:auto}
          @container (max-width: 1360px) {
            .quality-controls .nav-detail {display:none}
            .quality-controls {gap:3px; padding-inline:5px}
            .quality-controls button,.quality-controls select {padding-inline:4px}
          }
        `}</style>
        <div className="quality-controls text-xs text-zinc-300 tabular-nums">
        {currentRally && <>
        <button type="button" aria-label="上一個問題幀" title="上一個問題幀 [ " disabled={busy} onClick={() => jumpProblem(-1)}
          className="rounded border border-zinc-700 px-2 py-1 hover:bg-zinc-800 disabled:opacity-40">‹ 上一個<span className="nav-detail">問題幀</span></button>
        <span title="目前 Rally 中至少一台相機誤差達 100 px 的影格">{dataReady ? problems.length : '…'} 個問題幀</span>
        <button type="button" aria-label="下一個問題幀" title="下一個問題幀 ] " disabled={busy} onClick={() => jumpProblem(1)}
          className="rounded border border-zinc-700 px-2 py-1 hover:bg-zinc-800 disabled:opacity-40">下一個<span className="nav-detail">問題幀</span> ›</button>
        {navNote && <span role="status" title={navNote} className="max-w-[140px] truncate text-zinc-300">{navNote}</span>}
        {finding && <button type="button" onClick={() => { navToken.current++; setFinding(false); setNavNote(''); }}>停止搜尋</button>}
        <span className="ml-2">Frame {currentFrame}{active ? ` · Cam ${active.index}` : ''}</span>
        <select aria-label="對齊範圍" value={single ? 'one' : 'column'} disabled={busy}
          className="bg-zinc-900 rounded border border-zinc-700 px-2 py-1" onChange={e => setSingle(e.target.value === 'one')}>
          <option value="column">整欄</option>
          <option value="one">單鏡{active ? ` Cam ${active.index}` : ''}</option>
        </select>
        <button type="button" disabled={busy || !targetCount} onClick={alignFrame}
          title={single ? '將所選相機的可見 2D 點移到紅點，可覆蓋此點既有修正' : '對齊此幀所有可見且未修正的 2D 點，包含誤差低於 100 px 的點'}
          className="rounded bg-zinc-100 text-zinc-950 font-semibold px-3 py-1 disabled:opacity-40">{aligning ? '對齊中…' : '對齊紅點'}</button>
        <span className="scope-note text-zinc-400">{single ? '可更新已有修正' : '略過已修正點'}</span>
        </>}
        <div className="qc-edit" ref={detailsRef} />
        <div className="transport">
          <PlaybackUI goPrevRally={goPrevRally} goNextRally={goNextRally} />
        </div>
        </div>
      </div>

      {showGuide && <div id="quality-operation-guide" className="shrink-0 border-b border-sky-900/60 bg-sky-950/20 px-4 py-2 text-xs text-sky-100 leading-5" role="note">
        選「2D 修正」後在影片點球即可儲存。選「多視角修復」可從多台相機重建 3D，確認後會寫入 3D，請用「復原此次修復」還原。按 [ 或 ] 跨 Rally 跳轉問題幀，會自動選取影格和誤差最大的視角。對齊會把當前幀的可見 2D 點移到畫面內的 3D 投影，包含低於 100 px 的點，不更動 3D。色格顯示 2D 標註與 3D 投影的距離。低於 100 px 不標色，缺少有效誤差顯示深灰。按「一鍵修正全部 Rally」會處理目前資料集內所有回合及相機。按一次「上一步」可整批復原。切換「原始／修正後」可比對結果。單擊格子跳到對應影格，雙擊可移除的標註可刪除單點，長按可移除連續區段。Shift + 滾輪縮放，滾輪平移。
      </div>}
      <div className="flex-1 min-h-[115px] min-w-0 flex flex-col gap-1 px-2 py-1 bg-[#09090b] overflow-hidden">
        {!currentRally ? <div className="flex-1 flex items-center justify-center text-xs text-zinc-600">
                在 Timeline 點一個 Rally，
                或播放到 rally 內即可看到各視角的狀態
              </div> : <>
                <div className="flex-1 min-h-0 flex gap-2">
                  <div className="w-20 shrink-0 flex flex-col border border-zinc-800 rounded-l-md overflow-hidden bg-zinc-950">
                    {sortedCameras.map(camera => <div key={camera.id} className={`flex items-center px-2 text-[11px] border-b border-zinc-900 last:border-b-0 truncate ${activeId === camera.id ? 'bg-sky-950/70 text-sky-200' : 'text-zinc-400'}`} style={{
              height: rowHeight, minHeight: 0, flexShrink: 0, lineHeight: 1
            }}>
                          {`Cam ${Number(camera.index)}`}
                        </div>)}
                  </div>


                  <div ref={wrapRef} className="flex-1 min-w-0 relative border border-zinc-800 rounded-r-md overflow-hidden bg-zinc-950">
                    <canvas ref={canvasRef} className="absolute inset-0 w-full h-full block" onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={stopDragging} onPointerCancel={stopDragging} onDoubleClick={handleDoubleClick} onContextMenu={event => event.preventDefault()} onWheel={handleWheel} style={{
              cursor: 'crosshair',
              touchAction: 'none'
            }} />
                    {active && currentFrame >= viewStartFrame && currentFrame <= viewEndFrame &&
                      <div aria-hidden="true" className="pointer-events-none absolute border-2 border-white rounded-sm"
                        style={{top: sortedCameras.indexOf(active) * rowHeight, height: rowHeight,
                          left: `${(currentFrame - viewStartFrame + 0.5) / viewFrameCount * 100}%`,
                          width: `max(7px, ${100 / viewFrameCount}%)`, transform: 'translateX(-50%)'}} />}
                    {currentFrame >= viewStartFrame && currentFrame <= viewEndFrame && <div aria-hidden="true" className="pointer-events-none absolute top-0 bottom-0 w-[2px] bg-sky-400/90" style={{ left: `${(currentFrame - viewStartFrame) / viewFrameCount * 100}%` }} />}
                  </div>
                </div>

                {show2DTrack && dataReady && !trackPayloadSupported && <div className="shrink-0 rounded border border-amber-700/70 px-3 py-2 text-xs text-amber-300">
                    2D 軌跡需要新版後端：camera-grid 尚未回傳 track_observed_2d。
                    請同時套用更新包的 backend，重新建置 Docker，然後刷新頁面。
                  </div>}

                {show2DTrack && trackPayloadSupported && <Ball2DTrackPanel rows={trackRows} cameras={sortedCameras} selectedCamera={selectedTrackCamera} onCameraChange={selectTrackCamera} startFrame={currentRally.start_frame} endFrame={currentRally.end_frame} currentFrame={currentFrame} onSeek={frame => {
          setPlaying(false);
          setCurrentFrame(frame);
        }} />}

                {showXYZ && <CourtXYZPanel rows={xyzRows} startFrame={currentRally.start_frame} endFrame={currentRally.end_frame} currentFrame={currentFrame} onSeek={frame => {
          setPlaying(false);
          setCurrentFrame(frame);
        }} />}

                {(missingProjectionApi || hideHint || autoRepairResult) && <div role="status" aria-live="polite" className="shrink-0 text-xs px-2 py-1 rounded bg-zinc-900 border border-zinc-800 flex gap-3 flex-wrap">
                  {missingProjectionApi && <span className="text-amber-300">後端版本不相容：camera-grid 缺少 review_status，請重新建置後端。</span>}
                  {hideHint && <span className="text-sky-300">{hideHint}</span>}
                  {autoRepairResult && <span className={autoRepairResult.error ? 'text-red-400' : 'text-emerald-400'}>
                    {autoRepairResult.error ? `自動修正失敗：${autoRepairResult.error}` :
                      autoRepairResult.message}
                  </span>}
                </div>}
              </>}
      </div>
    </div>;
}

