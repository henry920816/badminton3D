import {test} from 'node:test'
import assert from 'node:assert/strict'
import {refreshRange,replaceRange,purpleCounts} from '../src/utils/reviewSync.mjs'
import {reviewPeaks} from '../src/utils/reviewPeaks.mjs'

test('history, skipped events, source and rally changes require complete rows',()=>{
 const old={key:'a',seq:3}
 for(const [key,seq] of [['b',4],['a',5],['a',3]])
   assert.deepEqual(refreshRange(old,key,1,12,{seq,frame:5}),[1,12])
 assert.deepEqual(refreshRange(old,'a',1,12,{seq:4,frame:2}),[1,4])
})
test('replace a purple peak, regroup, undo, redo',()=>{
 const row=(frame,error)=>({frame,cameras:[{review_error_px:error,review_status:error?'manual_review':'normal'}]})
 const original=[row(1,111),row(2,160),row(3,123)]
 const fixed=replaceRange(original,[row(2,0)],2,2)
 for(const rows of [original,fixed,original,fixed]){
   const map=new Map(rows.map(r=>[r.frame,new Map([[0,r.cameras[0]]])]))
   const ranges=reviewPeaks(map,1,3,true,()=>false)
   const counts=purpleCounts(map,[{index:0}],1,3,'peak',ranges,true,()=>false)
   assert.deepEqual(counts,rows===fixed?{total:2,visible:2}:{total:3,visible:1})
   assert.equal(ranges.has(rows[1].cameras[0]),rows===original)
 }
})
test('incomplete updates never preserve a stale point',()=>{
 assert.throws(()=>replaceRange([{frame:1}],[],1,1))
})
