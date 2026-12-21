import {reviewPeaks} from '../src/utils/reviewPeaks.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
const cell=(e,kind=null,state='manual_review')=>({review_error_px:e,review_issue_kind:kind,review_status:state})
function peaks(rows,start=0,end=rows.length-1,missing=false){
  const grid=new Map(rows.map((r,i)=>[i,new Map(r.map((c,j)=>[j,c]))]))
  const ranges=reviewPeaks(grid,start,end,missing,c=>c.review_issue_kind==='missing_2d')
  return rows.flatMap((r,i)=>r.flatMap((c,j)=>ranges.get(c)?.peak===i?[[i,j]]:[]))
}
test('peak per camera',()=>assert.deepEqual(peaks([[cell(125),cell(180)],[cell(178),cell(119)],[cell(110),cell(116)]]),[[0,1],[1,0]]))
test('split at gaps and actions',()=>assert.deepEqual(peaks([[cell(120)],[],[cell(110)],[cell(200,null,'auto_fix')],[cell(130)],[cell(400,null,'outside_view')]]),[[0,0],[2,0],[4,0]]))
test('split at issue change',()=>assert.deepEqual(peaks([[cell(120,'a')],[cell(121,'b')]]),[[0,0],[1,0]]))
test('visible interval',()=>assert.deepEqual(peaks([[cell(250)],[cell(110)],[cell(140)]],1,2),[[2,0]]))
test('missing optional',()=>{const rows=[[cell(null,'missing_2d')],[cell(null,'missing_2d')]];assert.deepEqual(peaks(rows),[]);assert.deepEqual(peaks(rows,0,1,true),[[0,0]])})
test('one marker in long run',()=>assert.deepEqual(peaks(Array.from({length:100},(_,i)=>[cell(i+101)])),[[99,0]]))
