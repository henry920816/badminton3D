export function gridWindow(first, last, zoom) {
  const total = Math.max(0, last-first+1);
  const count = Math.min(total, Math.max(1, Math.round(zoom?.len ?? total)));
  const start = Math.max(first, Math.min(last-count+1, Math.floor(zoom?.start ?? first)));
  return {start, end:start+count-1, count, isZoomed:count < total};
}

export function wheelRange(previous, first, last, ratio, width, delta, shift) {
  const total = last-first+1;
  if (total <= 0 || width <= 0 || !delta) return previous;
  const view = previous || {start:first, len:total};
  const len = shift ? Math.min(total, Math.max(10, view.len*(delta > 0 ? 1.1 : 0.9))) : view.len;
  const offset = shift ? ratio*(view.len-len) : delta/width*len;
  const start = Math.max(first, Math.min(last-len+1,view.start+offset));
  return {start,len};
}
