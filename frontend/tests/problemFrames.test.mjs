import {test} from 'node:test'
import assert from 'node:assert/strict'
import {problemFrames,neighbor,canAlign,findProblem,selectionFor} from '../src/utils/problemFrames.mjs'
const row=(...values)=>new Map(values.map((review_error_px,i)=>[i,{review_error_px}]))
const frames=problemFrames(new Map([[30,row(110,350)],[5,row(null,99.9)],[10,row(100,null)]]),[{index:0},{index:1}])
test('one entry per frame and worst camera',()=>assert.deepEqual(frames,[{frame:10,index:0,px:100},{frame:30,index:1,px:350}]))
test('bidirectional travel without wrap',()=>{
  assert.equal(neighbor(frames,11,-1).frame,10)
  assert.equal(neighbor(frames,10,1).frame,30)
  assert.equal(neighbor(frames,30,1),null)
  assert.equal(neighbor(frames,10,-1),null)
  assert.equal(neighbor([],10,-1),null)
})
test('align only visible points and protect previous edits in column',()=>{
 const c={review_projection_kind:'inside',review_observed_2d:{},review_projected_2d:{},review_error_px:12}
 assert.ok(canAlign(c,false))
 assert.ok(!canAlign({...c,review_manual_protected:true},false))
 assert.ok(canAlign({...c,review_manual_protected:true},true))
 assert.ok(!canAlign({...c,review_projection_kind:'outside'},true))
 assert.ok(!canAlign({...c,review_observed_2d:null},true))
})
const rallies=[3,1,2].map(id=>({id,start_frame:id*10,end_frame:id*10+9}))
const load=async r=>r.id===2?[]:[{frame:r.start_frame,index:3},{frame:r.end_frame,index:4}]
const find=(id,f,d)=>findProblem(rallies,id,[],f,d,load,()=>true)
test('skip clean rallies both ways and select only destination',async()=>{
 const next=await find(1,19,1)
 assert.equal(next.frame,30)
 assert.equal(next.rally.id,3)
 assert.equal(next.index,3)
 assert.deepEqual(selectionFor(next,50),{currentFrame:30,currentTime:.6,selectedTrajFrames:[30],activeItem:{type:'rally',id:3},playing:false,selection:{inTime:.6,outTime:.78}})
 assert.equal((await find(3,30,-1)).frame,19)
 assert.equal((await find(2,26,1)).frame,30)
 assert.equal(await find(3,39,1),null)
})
test('cancel stale response',async()=>{
 let valid=true
 assert.equal(await findProblem(rallies,2,[],25,1,r=>{valid=false;return load(r)},()=>valid),null)
})
