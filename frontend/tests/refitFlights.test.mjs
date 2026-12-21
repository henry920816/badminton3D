import test from 'node:test';
import assert from 'node:assert/strict';
import { flightsFor, flightAt, previewRisk } from '../src/utils/refitFlights.js';

const rally = {start_frame:3162, end_frame:3778};
const hits = [4100,3490,3423,3364,3364,3200,1300].map(hit_frame => ({hit_frame}));
const flights = flightsFor(hits,rally);
test('select F3428 without crossing rallies', () => {
  assert.equal(flights.length,3);
  assert.deepEqual(flights[flightAt(flights,3428)],{startFrame:3423,endFrame:3490});
});
test('use corrected hit and ignore duplicate hits', () => {
  assert.equal(flightsFor([{hit_frame:3420,new_hit_frame:3423},{hit_frame:3490}],rally)[0].startFrame,3423);
});
test('exact hit starts the next flight except at the last hit', () => {
  assert.equal(flightAt(flights,3364),1);
  assert.equal(flightAt(flights,3490),2);
  assert.equal(flightAt(flights,3491),-1);
});
test('missing hits leave manual controls available', () => {
  assert.deepEqual(flightsFor([],rally),[]);
  assert.deepEqual(flightsFor(hits,null),[]);
  assert.equal(flightAt([],3428),-1);
});
test('warn about sparse data and interior hits', () => {
  assert.ok(previewRisk(flights[2],flights,{filled_frames:59}));
  assert.equal(previewRisk(flights[2],flights,{filled_frames:34}),'');
  assert.ok(previewRisk({startFrame:3200,endFrame:3490},flights,null));
});
