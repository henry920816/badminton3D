import { useEffect } from 'react';
import { preloadPairs } from './usePairwiseBallPoints.js';
import { api } from '../api.js';
import { useAppStore } from '../store.js';
import { adjacentRallies, createRallyCache } from './rallyGridCache.js';

const cache = createRallyCache(api.getTraj2DCameraGrid);
let generation = 0;
export const readGrid = cache.request;
export function clearGrid() {
  generation++;
  cache.clear();
}

const affectingGrid = ['matchId','cameras','hits','rallies','trajByFrame','ball2DCorrectionTick',
  'ball2DHistoryRevision','pairwiseRevision'];
const unsubscribe = useAppStore.subscribe((next,prev) => {
  if (affectingGrid.some(field => next[field] !== prev[field])) clearGrid();
});
if (import.meta.hot) import.meta.hot.dispose(unsubscribe);

export function useNearbyGrids(matchId,rallies,id,source,ready) {
  useEffect(() => {
    if (!ready || matchId == null || id == null) return;
    const version = generation;
    let stopped = false;
    const timer = setTimeout(async () => {
      const nearby = adjacentRallies(rallies,id);
      for (const rally of nearby) {
        if (stopped || version !== generation || document.hidden) break;
        try {
          await readGrid(matchId,rally.start_frame,rally.end_frame,source);
        } catch {
          // 前景切到這個回合時會重試。
        }
      }
      const next = nearby[0];
      if (next && !stopped && version === generation && !document.hidden) {
        preloadPairs(matchId,next.start_frame,next.end_frame,source)?.catch(() => {});
      }
    },250);
    return () => { stopped = true; clearTimeout(timer); };
  },[matchId,rallies,id,source,ready]);
}
