import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAppStore } from '../store.js';

// 球資料可分別選原始、標註後；3D 的 mask 會跟著球軌跡一起匯出。
const BALL_DATA = [
  ['ball-2d', '2D 羽球位置', 'CSV；標註後包含 2D 修正與 2D 修復。', ['ball-2d']],
  ['ball-3d', '3D 球軌跡', 'NPY（含 Mask）；標註後就是 3D 畫面上目前的軌跡。', ['ball', 'ball-mask']],
];
const VERSIONS = [
  ['original', '原始'],
  ['annotated', '標註後'],
];
// 其他類別沒有標註版本，直接匯出上傳的原檔。
const OTHER_CATEGORIES = [
  ['cameras', '相機參數', '原始 .npy'],
  ['rally-data', 'Rally 與擊球標註', '原始 CSV，不含系統裡改過的擊球標註'],
  ['human-racket', '人體與球拍重建', '原始 .pth／.npz／gender.csv'],
];
const ALL_CHOICES = [
  ...BALL_DATA.flatMap(([key]) => VERSIONS.map(([version]) => `${key}:${version}`)),
  ...OTHER_CATEGORIES.map(([key]) => key),
];

function SourceCount({ sources, keys }) {
  if (!sources) return null;
  const count = keys.reduce((sum, key) => sum + (sources.counts?.[key] || 0), 0);
  return <span className={`ml-1 text-[11px] ${count ? 'text-emerald-400' : 'text-amber-400'}`}>（原始檔 {count} 個）</span>;
}

export default function DatasetExportButton() {
  const matchId = useAppStore(state => state.matchId);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(['ball-2d:annotated', 'ball-3d:annotated']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sources, setSources] = useState(null);

  useEffect(() => {
    if (!open || matchId == null) return;
    let cancelled = false;
    api.getDatasetSourceStatus(matchId)
      .then(value => { if (!cancelled) setSources(value); })
      .catch(() => { if (!cancelled) setSources(null); });
    return () => { cancelled = true; };
  }, [open, matchId]);

  const toggle = category => {
    setSelected(previous => previous.includes(category)
      ? previous.filter(item => item !== category)
      : [...previous, category]);
  };

  const exportSelected = async () => {
    if (busy || matchId == null || selected.length === 0) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(api.exportDatasetCategoriesUrl(matchId, selected));
      if (!response.ok) {
        const body = await response.text();
        let message = body;
        try { message = JSON.parse(body)?.detail || body; } catch { /* 後端可能回傳純文字 */ }
        throw new Error(`HTTP ${response.status}：${message}`);
      }
      const content = await response.blob();
      const blobUrl = URL.createObjectURL(content);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `badminton_dataset_${matchId}.zip`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
      setOpen(false);
    } catch (reason) {
      setError(reason?.message || String(reason));
    } finally {
      setBusy(false);
    }
  };

  if (matchId == null) return null;
  return <>
    <button type="button" onClick={() => { setOpen(true); setError(''); }}
      className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800">
      匯出資料集
    </button>
    {open && <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4">
      <div role="dialog" aria-modal="true" aria-label="匯出資料集" className="w-full max-w-2xl max-h-[92vh] overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-950 p-5 shadow-2xl text-zinc-200">
        <div className="flex justify-between gap-3">
          <div>
            <h2 className="font-semibold">匯出資料集</h2>
            <p className="mt-1 text-xs text-zinc-400">2D、3D 可以分別選原始或標註後，也可以都選。檔名、格式與欄位和上傳時相同。</p>
          </div>
          <button disabled={busy} type="button" onClick={() => setOpen(false)}>✕</button>
        </div>
        <div className="mt-4 flex gap-2 text-xs">
          <button type="button" disabled={busy} onClick={() => setSelected(ALL_CHOICES)}
            className="rounded border border-zinc-700 px-2 py-1">全選</button>
          <button type="button" disabled={busy} onClick={() => setSelected([])}
            className="rounded border border-zinc-700 px-2 py-1">清除選取</button>
        </div>
        {sources && !sources.has_originals && <p className="mt-3 rounded border border-amber-700 bg-amber-950/30 p-2 text-xs text-amber-300">
          這份資料集匯入時沒有保存原始檔。請到「管理資料集」選取這份資料集，按「更新資料集」補傳原始檔。
        </p>}
        <div className="mt-3 grid gap-2">
          {BALL_DATA.map(([key, title, note, sourceKeys]) => <div key={key} role="group" aria-label={title}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
            <div className="min-w-0 flex-1">
              <span className="text-sm text-zinc-200">{title}</span>
              <SourceCount sources={sources} keys={sourceKeys} />
              <span className="block mt-1 text-xs leading-5 text-zinc-400">{note}</span>
            </div>
            {VERSIONS.map(([version, label]) => <label key={version}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm">
              <input type="checkbox" checked={selected.includes(`${key}:${version}`)}
                disabled={busy} onChange={() => toggle(`${key}:${version}`)} />
              {label}
            </label>)}
          </div>)}
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {OTHER_CATEGORIES.map(([key, title, note]) => <label key={key}
            className="flex cursor-pointer gap-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
            <input type="checkbox" className="mt-1 shrink-0 self-start" checked={selected.includes(key)}
              disabled={busy} onChange={() => toggle(key)} />
            <span className="min-w-0">
              <span className="text-sm text-zinc-200">{title}</span>
              <SourceCount sources={sources} keys={[key]} />
              <span className="block mt-1 text-xs leading-5 text-zinc-400">{note}</span>
            </span>
          </label>)}
        </div>
        <p className="mt-3 text-xs leading-5 text-zinc-400">
          ZIP 內保留 original（原始）與 annotated（標註後）資料夾。勾選「標註後」的項目會各自附上修改紀錄，列出影格與修改前後的座標。
          {selected.includes('ball-2d:annotated') && <div>2D 羽球位置 · changed_frames_2D.csv</div>}
          {selected.includes('ball-3d:annotated') && <div>3D 球軌跡 · changed_frames_3D.csv</div>}
        </p>
        {error && <p role="alert" className="mt-3 whitespace-pre-wrap rounded bg-red-950/50 p-2 text-xs text-red-300">{error}</p>}
        <div className="mt-3 text-xs text-zinc-400" role="status">已選擇 {selected.length} 項{sources ? '；沒有原始檔的資料可能無法匯出' : ''}。</div>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={() => setOpen(false)}
            className="rounded border border-zinc-700 px-3 py-2 text-xs">取消</button>
          <button type="button" disabled={busy || selected.length === 0} onClick={exportSelected}
            className="rounded bg-indigo-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40">
            {busy ? '正在打包…' : `匯出所選 ${selected.length} 項（ZIP）`}
          </button>
        </div>
      </div>
    </div>}
  </>;
}

