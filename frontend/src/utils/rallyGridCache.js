export function createRallyCache(fetchGrid, limit = 6, maxFrames = 4500) {
  const entries = new Map();
  let total = 0;
  function remove(key) {
    const found = entries.get(key);
    if (found) total -= found.frames;
    entries.delete(key);
  }
  function put(key,entry) {
    remove(key);
    entries.set(key,entry);
    total += entry.frames;
    while (entries.size > 1 && (entries.size > limit || total > maxFrames)) {
      remove(entries.keys().next().value);
    }
  }
  function request(match, first, last, source, compact = true) {
    const key = JSON.stringify([match,first,last,source,compact]);
    const found = entries.get(key);
    if (found) {
      put(key,found);
      return found.promise;
    }
    const entry = {frames:last-first+1};
    entry.promise = fetchGrid(match,first,last,source,compact).then(rows => {
      if (!Array.isArray(rows) || rows.length !== entry.frames ||
          rows.some((row,i) => Number(row.frame) !== first+i)) {
        throw new Error('回合影格資料不完整，請重新掃描');
      }
      return rows;
    }).catch(error => {
      if (entries.get(key) === entry) remove(key);
      throw error;
    });
    put(key,entry);
    return entry.promise;
  }
  return {request,clear() { entries.clear(); total = 0; }};
}

export function adjacentRallies(rallies,id) {
  const ordered = [...rallies].sort((a,b) => a.start_frame-b.start_frame);
  const index = ordered.findIndex(r => r.id === id);
  if (index < 0) return [];
  return [ordered[index+1],ordered[index-1]].filter(r => r &&
    r.start_frame <= r.end_frame && r.end_frame-r.start_frame < 1500);
}
