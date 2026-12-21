import {test} from 'node:test'
import assert from 'node:assert/strict'
import {bandColor} from '../src/utils/errorBands.mjs'

test('thresholds are inclusive at the lower bound', () => {
  for (const [px, color] of [[0,'#111113'],[99.999,'#111113'],[100,'#facc15'],[199.999,'#facc15'],
    [200,'#f97316'],[299.999,'#f97316'],[300,'#ef4444'],[5000,'#ef4444']]) {
    assert.equal(bandColor(px),color)
  }
})
test('missing or invalid distances stay neutral', () => {
  for (const px of [null, undefined, NaN, Infinity, -1]) assert.equal(bandColor(px),'#27272a')
})
