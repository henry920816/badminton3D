import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { gridWindow, wheelRange } from './gridRange.js';

const useView = create(() => ({key:null, zoom:null}));

export function useGridRange(canvas, matchId, rally) {
  const first = rally?.start_frame ?? 0;
  const last = rally?.end_frame ?? -1;
  const key = JSON.stringify([matchId,rally?.id,first,last]);
  const zoom = useView(state => state.key === key ? state.zoom : null);
  const setZoom = useCallback(next => useView.setState(state => ({
    key, zoom:typeof next === 'function' ? next(state.key === key ? state.zoom : null) : next
  })),[key]);

  useEffect(() => {
    if (useView.getState().key !== key) setZoom(null);
    const element = canvas.current;
    if (!element || last < first) return;
    const wheel = event => {
      const rect = element.getBoundingClientRect();
      if (!rect.width) return;
      event.preventDefault();
      const ratio = Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));
      const delta = Math.abs(event.deltaX)>Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      setZoom(previous => wheelRange(previous,first,last,ratio,rect.width,delta,event.shiftKey));
    };
    element.addEventListener('wheel',wheel,{passive:false});
    return () => element.removeEventListener('wheel',wheel);
  },[canvas,key,first,last,setZoom]);
  return {...gridWindow(first,last,zoom),setZoom,resetZoom:() => setZoom(null)};
}
