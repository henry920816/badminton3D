import test from 'node:test';
import assert from 'node:assert/strict';
import { createRallyCache, adjacentRallies } from '../src/utils/rallyGridCache.js';

const rows = (id,start,end) => Array.from({length:end-start+1},(_,i)=>({frame:start+i}));
test('shared pending and completed grids, independent versions', async () => {
  let calls = 0;
  const cache = createRallyCache(async (...args) => {calls++;return rows(...args);});
  const get = (...args) => cache.request(19,17413,17873,...args);
  const first = get('corrected');
  assert.equal(first,get('corrected'));
  await first;
  assert.equal(first,get('corrected'));
  await get('original');
  await get('corrected',false);
  await cache.request(20,17413,17873,'corrected');
  cache.clear();
  await get('corrected');
  assert.equal(calls,5);
});
test('invalidated in-flight requests cannot replace fresh data',async () => {
  let reject;
  let retry = false;
  const cache=createRallyCache((...args)=>retry ? Promise.resolve(rows(...args)) : new Promise((_,bad)=>{reject=bad;}));
  const old=cache.request(1,1,10,'corrected');
  retry=true;
  cache.clear();
  const fresh=cache.request(1,1,10,'corrected');
  reject(new Error('old'));
  await assert.rejects(old);
  assert.equal(fresh,cache.request(1,1,10,'corrected'));
  await fresh;
});
test('discard incomplete data and evict oldest used grid',async () => {
  let calls=0;
  const cache=createRallyCache(async (...args)=> ++calls===1 ? [] : rows(...args),2);
  const get=n=>cache.request(1,n,n,'original');
  await assert.rejects(get(1));
  await get(1);await get(2);await get(1);await get(3);await get(2);
  assert.equal(calls,5);
});
test('preload neighbors in frame order without wrapping around',()=>{
  const rallies=[3,1,2].map(id=>({id,start_frame:id*100,end_frame:id*100+90}));
  assert.deepEqual(adjacentRallies(rallies,2).map(r=>r.id),[3,1]);
  assert.deepEqual(adjacentRallies(rallies,1).map(r=>r.id),[2]);
  assert.deepEqual(adjacentRallies(rallies,0),[]);
});
