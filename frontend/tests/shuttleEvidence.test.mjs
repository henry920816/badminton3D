import test from 'node:test'
import assert from 'node:assert/strict'
import {detect,classify} from '../src/utils/shuttleEvidence.mjs'

function frame(...dots){
  const a=new Uint8ClampedArray(55*55*4).fill(44)
  for(const [x,y,r=2] of dots)for(let u=x-r;u<=x+r;u++)for(let v=y-r;v<=y+r;v++){
    const k=((27+v)*55+27+u)*4
    a.fill(230,k,k+3)
  }
  return a
}
const hit=(...dots)=>detect([frame(),frame(...dots),frame()],55,1)
const good=hit([0,0]), absent=hit(), both=hit([-6,0],[6,0]), trail=[good,good,good]
test('static white point',()=>assert.equal(detect(Array(3).fill(frame([0,0])),55,1).best,null))
test('correct moving object',()=>assert.match(classify(trail,absent,true),/^建議/))
test('competing moving object',()=>assert.doesNotMatch(classify(trail,good,true),/^建議/))
test('two similar candidates',()=>assert.doesNotMatch(classify([good,both,good],absent,true),/^建議/))
test('missing central evidence',()=>assert.doesNotMatch(classify([good,absent,good],absent,true),/^建議/))
test('spurious flash',()=>assert.doesNotMatch(classify([absent,good,absent],absent,true),/^建議/))
test('geometry veto',()=>assert.doesNotMatch(classify(trail,absent,false),/^建議/))
test('drift',()=>assert.doesNotMatch(classify([hit([-12,0]),good,good],absent,true),/^建議/))
test('large object',()=>assert.equal(hit([0,0,10]).best,null))
