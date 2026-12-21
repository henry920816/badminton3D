import test from 'node:test';
import assert from 'node:assert/strict';
import {gridWindow, wheelRange} from '../src/utils/gridRange.js';
import {buildProjectionIssues} from '../src/utils/projectionReview.js';
import {bandIndex} from '../src/utils/errorBands.mjs';
import {qualityGridHit} from '../src/utils/qualityCameraRows.js';

test('inclusive error boundaries match 2D bands',()=>{
  const rows=[99.99,100,199.99,200,299.99,300].map((px,i)=>({frame:i,cameras:[{
    camera_index:0, review_observed_2d:{},review_projected_2d:{},review_error_px:px
  }]}));
  const items=buildProjectionIssues(rows,100,true).sort((a,b)=>a.frame-b.frame);
  assert.deepEqual(items.map(x=>bandIndex(x.error)),[0,0,1,1,2]);
});
test('zoom around the cursor and reset exactly',()=>{
  const z=wheelRange(null,3162,3778,0.4,1000,-120,true);
  assert.ok(Math.abs(z.start+0.4*z.len-(3162+617*0.4))<1e-8);
  assert.deepEqual(gridWindow(3162,3778,null),{start:3162,end:3778,count:617,isZoomed:false});
});
test('clamp to both ends and handle very short rallies',()=>{
  const z={start:3400,len:10};
  assert.equal(wheelRange(z,3162,3778,0.4,100,-120,true).len,10);
  assert.equal(wheelRange(z,3162,3778,0.4,100,-9000,false).start,3162);
  assert.equal(wheelRange(z,3162,3778,0.4,100,9000,false).start,3769);
  assert.equal(wheelRange(null,1,4,0.4,100,-90,true).len,4);
});
test('zoomed grid maps both edges to the displayed frames',()=>{
  const {start,count,end}=gridWindow(3162,3778,{start:3423,len:68});
  const rect={left:0,top:0,width:420,height:160};
  assert.equal(qualityGridHit(0,0,rect,10,start,count).frame,3423);
  assert.deepEqual(qualityGridHit(419.9,159,rect,10,start,count),{rowIndex:9,frame:end});
  assert.equal(end,3490);
});
