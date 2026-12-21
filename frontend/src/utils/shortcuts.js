export function shortcutAllowed(e) {
  return !(e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey ||
    e.target?.isContentEditable || e.target?.closest?.('input,textarea,select,[role="textbox"]') ||
    globalThis.document?.querySelector('[aria-modal="true"],dialog[open],.fixed.inset-0'));
}

export function issueDirection(e) {
  if (e.key === '[' || (e.shiftKey && e.key.toLowerCase() === 'p')) return -1;
  if (e.key === ']' || (e.shiftKey && e.key.toLowerCase() === 'n')) return 1;
  return 0;
}

export function moveCursor(state, delta) {
  state.setPlaying(false);
  const item = state.bottomView === 'timeline' ? state.activeItem : null;
  if (item?.type === 'rally') {
    const rallies = [...state.rallies].sort((a,b) => a.start_frame - b.start_frame);
    const index = rallies.findIndex(r => r.id === item.id);
    if (index >= 0) {
      const next = rallies[index + delta];
      if (!next) return;
      state.setSelectionRange(next.start_frame / state.fps, next.end_frame / state.fps);
      state.setCurrentFrame(next.start_frame);
      state.setActiveItem('rally', next.id);
      return;
    }
  }
  if (item?.type === 'hit') {
    const hit = state.hits.find(h => h.id === item.id);
    if (hit) {
      const frame = Math.max(0, (hit.new_hit_frame ?? hit.hit_frame) + delta);
      state.updateHit(hit.id, {new_hit_frame: frame});
      state.setCurrentFrame(frame);
      return;
    }
  }
  state.setCurrentFrame(state.currentFrame + delta);
}

export function handleShortcut(e, state, switchCamera, repairing) {
  if (!shortcutAllowed(e)) return;
  const key = e.key.toLowerCase();
  const direction = issueDirection(e);
  if (direction) {
    if (state.bottomView !== 'timeline') return;
    const items = state.anomalies.filter(a => (a.start_frame - state.currentFrame) * direction > 0)
      .sort((a,b) => direction * (a.start_frame - b.start_frame));
    if (items.length && !e.repeat) {
      state.setPlaying(false);
      state.setCurrentFrame(items[0].start_frame);
      state.setActiveItem('anomaly', items[0].id);
    }
  } else if (key === 'arrowleft' || key === 'arrowright') {
    moveCursor(state, key === 'arrowright' ? 1 : -1);
  } else if (key === 'i') state.setSelectionIn();
  else if (key === 'o') state.setSelectionOut();
  else if (key === 'escape') {
    state.clearSelection();
    state.clearActiveItem();
  } else if (e.code === 'Space' || key === ' ') {
    if (!e.repeat && !repairing) state.togglePlaying();
  } else if (/^[0-9]$/.test(key)) {
    const camera = state.cameras.find(c => c.id === 'cam' + key || c.index === Number(key));
    if (!camera) return;
    switchCamera(camera.id);
  } else return;
  e.preventDefault();
}
