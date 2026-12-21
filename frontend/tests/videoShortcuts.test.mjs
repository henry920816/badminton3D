import test from 'node:test';
import assert from 'node:assert/strict';
import { cameraFiles, openVideos, scopeFor } from '../src/utils/videoLinks.js';
import { handleShortcut, issueDirection } from '../src/utils/shortcuts.js';
import { useAppStore as store } from '../src/store.js';

test('scope isolates API and match, partial changes retain other cameras', () => {
  assert.notEqual(scopeFor('a',1),scopeFor('a',2));
  assert.notEqual(scopeFor('a',1),scopeFor('b',1));
  const cams = [{id:'cam0'},{id:'cam2'}];
  const first = cameraFiles([{name:'0.mp4'},{name:'cam2.mp4'},{name:'8.mp4'}],cams);
  const updated = {...first,...cameraFiles([{name:'Camera_2.MP4'}],cams)};
  assert.deepEqual(updated,{cam0:{name:'0.mp4'},cam2:{name:'Camera_2.MP4'}});
  store.getState().setMatchId(1);
  store.getState().setLocalVideoSrcMap({cam2:'blob:x'});
  store.getState().setMatchId(2);
  assert.deepEqual(store.getState().localVideoSrcMap,{});
});

test('restore without prompting, retry denied links only on click, tolerate moved files',async () => {
  let prompts = 0;
  const handle = {queryPermission:async ()=>'granted', getFile:async ()=>'ok'};
  const result = await openVideos({cam0:handle, cam1:{...handle,queryPermission:async ()=>'prompt',
    requestPermission:async ()=>{prompts++;return 'granted'}},cam2:{...handle,getFile:async ()=>{throw Error('missing')}}});
  assert.deepEqual(result.files,{cam0:'ok'});
  assert.deepEqual(result.missing,['cam2']);
  assert.equal(prompts,0);
  assert.deepEqual((await openVideos(result.pending,true)).files,{cam1:'ok'});
  assert.equal(prompts,1);
});

const press = (key,extra={}) => handleShortcut({key,preventDefault(){},...extra},store.getState(),store.getState().setActiveCamera,false);
for (const bottomView of ['timeline','quality2d','projection2d']) {
  test(bottomView+' shared keys',()=>{
    store.setState({bottomView, currentFrame:10,currentTime:0.2,fps:50,playing:false,activeItem:null,cameras:[{id:'cam2'}],activeCameraId:null});
    press(' '); assert.equal(store.getState().playing,true);
    press(' ',{repeat:true}); assert.equal(store.getState().playing,true);
    press('i'); press('ArrowRight'); press('ArrowRight',{repeat:true}); press('o');
    assert.deepEqual(store.getState().selection,{inTime:0.2,outTime:0.24});
    press('ArrowLeft'); assert.equal(store.getState().currentFrame,11);
    press('2'); assert.equal(store.getState().activeCameraId,'cam2');
    press('Escape'); assert.equal(store.getState().selection.inTime,null);
    press('ArrowRight',{target:{closest:()=>true}}); press('ArrowLeft',{ctrlKey:true}); press('ArrowLeft',{isComposing:true});
    assert.equal(store.getState().currentFrame,11);
  });
}
test('only timeline arrows edit selected hit',()=>{
  store.setState({hits:[{id:1,hit_frame:10}],currentFrame:10,activeItem:{type:'hit',id:1}});
  for(const bottomView of ['quality2d','projection2d']){
    store.setState({bottomView});
    press('ArrowRight');
    assert.equal(store.getState().hits[0].new_hit_frame,undefined);
  }
  store.setState({bottomView:'timeline'});
  press('ArrowRight');
  assert.equal(store.getState().hits[0].new_hit_frame,11);
});
test('problem shortcuts and timeline anomaly navigation',()=>{
  assert.equal(issueDirection({key:'['}),-1);
  assert.equal(issueDirection({key:']'}),1);
  store.setState({bottomView:'timeline',currentFrame:10,anomalies:[{id:4,start_frame:20},{id:2,start_frame:8}]});
  press('N',{shiftKey:true}); assert.equal(store.getState().currentFrame,20);
  press('P',{shiftKey:true}); assert.equal(store.getState().currentFrame,8);
});
