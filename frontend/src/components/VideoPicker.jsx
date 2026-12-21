import React, { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store.js';
import { API_BASE } from '../config.js';
import { cameraFiles, openVideos, recalled, remember, scopeFor, videoLinks } from '../utils/videoLinks.js';

export default function VideoPicker({matchId, onCamera}) {
  const scope = scopeFor(API_BASE, matchId);
  const cameras = useAppStore(s => s.cameras);
  const active = useAppStore(s => s.activeCameraId);
  const ready = cameras.length > 0;
  const input = useRef(null);
  const session = useRef(null);
  const [busy, setBusy] = useState(true);
  const [note, setNote] = useState('');
  const [count, setCount] = useState(0);
  const [locked, setLocked] = useState(0);
  const supported = typeof window.showOpenFilePicker === 'function';
  const live = s => s && session.current === s && useAppStore.getState().matchId === matchId;

  function publish(s, files, restore) {
    if (!live(s)) return;
    const state = useAppStore.getState();
    const ids = Object.keys(files);
    for (const id of ids) {
      if (s.urls[id]) URL.revokeObjectURL(s.urls[id]);
      s.urls[id] = URL.createObjectURL(files[id]);
    }
    state.setLocalVideoSrcMap({...s.urls});
    const preferred = recalled(scope + '.camera');
    const id = restore && s.urls[preferred] ? preferred : ids.sort()[0];
    if (id) {
      state.setPlaying(false);
      onCamera(id);
    }
    setCount(Object.keys(s.handles).length);
    setLocked(Object.keys(s.pending).length);
  }

  async function connect(s, handles, ask) {
    const result = await openVideos(handles, ask);
    if (!live(s)) return;
    s.pending = result.pending;
    publish(s, result.files, true);
    setNote(result.missing.length ? '請重選 ' + result.missing.join(', ') : '');
    setBusy(false);
  }

  useEffect(() => {
    if (!ready) return;
    remember('badminton.lastMatch.' + API_BASE, matchId);
    const s = {urls:{}, handles:{}, pending:{}};
    session.current = s;
    videoLinks(scope).then(handles => {
      if (!live(s)) return;
      s.handles = cameraFiles(Object.values(handles), cameras);
      return connect(s, s.handles, false);
    }).catch(() => {
      if (live(s)) {
        setBusy(false);
        setNote('無法記住影片');
      }
    });
    return () => {
      session.current = null;
      Object.values(s.urls).forEach(url => URL.revokeObjectURL(url));
    };
  }, [scope, ready]);

  useEffect(() => {
    if (!busy && session.current?.urls[active]) remember(scope + '.camera', active);
  }, [active, busy, scope]);

  async function select(files) {
    const s = session.current;
    if (!live(s)) return;
    setBusy(true);
    try {
      const handles = files ? null : await window.showOpenFilePicker({
        multiple:true, types:[{description:'MP4', accept:{'video/mp4':['.mp4']}}]
      });
      if (!live(s)) return;
      const mapped = cameraFiles(handles || files, cameras);
      if (!Object.keys(mapped).length) {
        setNote('請選 0–9.mp4');
        return;
      }
      const chosen = handles ? (await openVideos(mapped)).files : mapped;
      if (!live(s)) return;
      if (!Object.keys(chosen).length) {
        setNote('無法開啟，請重選');
        return;
      }
      for (const id of Object.keys(chosen)) {
        delete s.pending[id];
        if (handles) s.handles[id] = mapped[id];
        else delete s.handles[id];
      }
      publish(s, chosen, false);
      setNote(handles ? '記住中…' : '僅本次播放');
      try {
        await videoLinks(scope, s.handles);
        if (live(s) && handles) setNote(Object.keys(chosen).length === Object.keys(mapped).length ? '' : '部分影片無法開啟');
      } catch {
        if (live(s)) {
          setCount(0);
          setNote('無法儲存，僅本次播放');
        }
      }
    } catch (error) {
      if (live(s) && error.name !== 'AbortError') input.current?.click();
    } finally {
      if (live(s)) setBusy(false);
    }
  }

  async function forget() {
    const s = session.current;
    setBusy(true);
    try {
      await videoLinks(scope, null);
      if (!live(s)) return;
      s.handles = {};
      s.pending = {};
      setCount(0);
      setLocked(0);
      setNote('已忘記連結');
    } catch {
      if (live(s)) setNote('清除失敗');
    } finally {
      if (live(s)) setBusy(false);
    }
  }

  return <div className="flex items-center gap-2 shrink-0 text-xs">
    {note && <span role="status" className="text-amber-300">{note}</span>}
    {locked > 0 && <button disabled={busy} className="text-amber-300 underline"
      onClick={() => {setBusy(true); connect(session.current, session.current.pending, true);}}>重新授權 ({locked})</button>}
    {count > 0 && <span className="text-cyan-300">已記住 {count}<button disabled={busy} onClick={forget} aria-label="忘記此資料集的影片連結" title="忘記此資料集的本機影片連結，保留原檔和本次播放"
      className="px-1 hover:text-white">×</button></span>}
    <button type="button" disabled={busy} className="px-2 py-1 text-white bg-zinc-700 hover:bg-zinc-600 rounded disabled:opacity-50"
      title={supported ? '僅記住本機檔案連結，不上傳影片' : '此瀏覽器僅支援本次播放，請用 Chrome 或 Edge 開啟 localhost 或 HTTPS'}
      onClick={() => supported ? select() : input.current.click()}>選擇 0-9.mp4</button>
    <input ref={input} type="file" accept="video/*" multiple hidden onChange={event => {
      const files = Array.from(event.target.files);
      event.target.value = '';
      if (files.length) select(files);
    }} />
  </div>;
}
