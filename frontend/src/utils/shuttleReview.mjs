import {scanCamera} from './shuttleScan.mjs'
import {API_BASE} from '../config.js'

export function openShuttleReview(store,rally){
  const state=store.getState(), id=state.matchId
  const start=rally.start_frame, end=rally.end_frame
  const cameras=state.cameras.filter(c=>state.localVideoSrcMap[c.id])
  state.setPlaying(false)
  const panel=document.createElement('dialog')
  panel.id='shuttle-local'
  panel.innerHTML=`<style>
  #shuttle-local{margin:auto;width:min(960px,94vw);max-height:90vh;overflow:auto;background:#101819;color:#e2edee;border:1px solid #3e5153;border-radius:13px;padding:18px;font:14px/1.6 system-ui}
  #shuttle-local::backdrop{background:#000a}
  #shuttle-local .bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
  #shuttle-local button,#shuttle-local select{background:#233336;color:inherit;border:1px solid #40565a;border-radius:6px;padding:5px 10px;cursor:pointer}
  #shuttle-local button:disabled{opacity:.45;cursor:default}
  #shuttle-local .go{background:#116759}
  #shuttle-local .list{overflow:auto;max-height:51vh}
  #shuttle-local .entry{display:grid;grid-template-columns:24px 115px 88px 88px minmax(120px,1fr);align-items:center;gap:12px;padding:7px;border-bottom:1px solid #314245;min-width:530px}
  #shuttle-local .tile{position:relative}
  #shuttle-local img{width:88px;height:88px;image-rendering:pixelated}
  #shuttle-local .tile:after{content:'';position:absolute;inset:38%;border:1px solid #63f5dd;border-radius:50%}
  #shuttle-local .tile:nth-child(4):after{border-color:#ff7474}
  #shuttle-local small{color:#a8c1c1}
  </style>
  <div class="bar"><strong style="font-size:17px">影片白點檢查</strong><span class="range"></span><button style="margin-left:auto" class="close">關閉</button></div>
  <div class="bar"><select aria-label="相機"></select><button class="scan go">掃描本 Rally</button><button class="cancel" disabled>停止</button><small>使用修正後資料，影片僅在本機解碼</small></div>
  <div class="status" role="status"></div>
  <div class="bar"><button class="all" disabled>勾選全部建議</button><button class="clear" disabled>清除勾選</button><button class="apply go" disabled>套用已選</button><small>寫入原始 3D 投影，可整批復原</small></div>
  <div class="entry"><span></span><span>點擊跳轉</span><span>原 2D</span><span>3D 投影</span><span>影像判斷</span></div><div class="list"></div>`
  const $=s=>panel.querySelector(s), info=$('.status'), list=$('.list'), select=$('select')
  $('.range').textContent='Frame '+start+' – '+end
  for(const cam of cameras)select.add(new Option('Cam '+cam.index,cam.id,false,cam.id===state.activeCameraId))
  if(cameras.length>1)select.add(new Option('已載入的全部視角','*'))
  let task=null,saving=false,rows=[],selected=new Set()
  function update(){
    const busy=!!task||saving
    $('.scan').disabled=busy||!cameras.length
    select.disabled=busy
    $('.close').disabled=saving
    $('.cancel').disabled=!task
    $('.apply').disabled=busy||!selected.size||selected.size>6000
    $('.apply').textContent='套用已選 ('+selected.size+')'
    $('.clear').disabled=busy||!selected.size
    $('.all').disabled=busy||!rows.some(r=>r.suggest)
    list.inert=busy
  }
  function close(){if(!saving){task?.abort();panel.close();panel.remove()}}
  $('.close').onclick=close
  panel.oncancel=e=>{e.preventDefault();close()}
  panel.onkeydown=e=>e.stopPropagation()
  $('.cancel').onclick=()=>task?.abort()
  function reset(){
    rows=[];selected.clear();list.replaceChildren()
    info.textContent=cameras.length?'只檢查畫面內偏差超過 20 px 的未修正點，跳過擊球前後 5 格。請先核對相機與場次。':'請先在影片區載入本場次 MP4。'
    update()
  }
  select.onchange=reset
  function render(){
    list.replaceChildren()
    for(const r of rows){
      const line=document.createElement('div')
      line.className='entry'
      line.innerHTML='<input type="checkbox"><button></button><div></div><div></div><span></span>'
      const [box,go,old,proj,label]=line.children
      box.setAttribute('aria-label','選取 Cam '+r.idx+' Frame '+r.f)
      box.disabled=!r.suggest;box.checked=selected.has(r)
      box.onchange=()=>{if(box.checked)selected.add(r);else selected.delete(r);update()}
      go.textContent='Cam '+r.idx+' · '+r.f
      go.onclick=()=>{
        const s=store.getState()
        if(s.matchId!==id)return close()
        const cam=cameras.find(x=>x.index===r.idx)
        s.setPlaying(false);s.setBall2DSource('corrected');s.setActiveCamera(cam.id);s.setSceneCameraTarget(cam.id)
        s.setCurrentFrame(r.f);s.setCurrentTime(r.f/(s.fps||50));close()
      }
      for(const [i,tile] of [old,proj].entries()){
        if(!r.images){tile.textContent='—';continue}
        tile.className='tile'
        const img=new Image();img.src=r.images[i];tile.append(img)
      }
      label.textContent=r.reason+' · '+r.c.review_error_px+' px'
      if(r.suggest)label.style.color='#6fe4c0'
      list.append(line)
    }
    update()
  }
  $('.all').onclick=()=>{selected=new Set(rows.filter(r=>r.suggest));render()}
  $('.clear').onclick=()=>{selected.clear();render()}
  $('.scan').onclick=async()=>{
    reset();task=new AbortController();update()
    const signal=task.signal
    try{
      info.textContent='讀取本 Rally 的修正後標註…'
      const response=await fetch(API_BASE+'/matches/'+id+'/traj2d/visual-review?start_frame='+start+'&end_frame='+end,{signal,cache:'no-store'})
      if(!response.ok)throw Error('讀取失敗，請確認後端已更新、Rally 不超過 6000 幀')
      const grid=await response.json()
      signal.throwIfAborted()
      if(!grid.some(r=>r.cameras.some(c=>'visual_eligible' in c)))throw Error('請更新後端並重新啟動，或確認此 Rally 有相機資料')
      const found=[]
      for(const cam of cameras.filter(c=>select.value==='*'||select.value===c.id)){
        const result=await scanCamera(state.localVideoSrcMap[cam.id],{...cam,fps:cam.fps||state.fps||50},grid,signal,
          (n,total)=>{info.textContent='Cam '+cam.index+' · '+n+' / '+total+' 個偏離點'})
        found.push(...result)
      }
      signal.throwIfAborted()
      rows=found.sort((a,b)=>Number(b.suggest)-Number(a.suggest)||a.f-b.f)
      info.textContent='檢查 '+rows.length+' 點，建議 '+rows.filter(r=>r.suggest).length+' 點。請核對兩張裁圖，跳轉會關閉清單。'
      render()
    }catch(e){info.textContent=signal.aborted?'已停止，未寫入資料。':e.message}
    finally{task=null;update()}
  }
  $('.apply').onclick=async()=>{
    if(!selected.size||saving)return
    const s=store.getState()
    if(s.matchId!==id || cameras.some(c=>s.localVideoSrcMap[c.id]!==state.localVideoSrcMap[c.id])){
      info.textContent='場次或影片已變更，請關閉重開。';return
    }
    saving=true;update()
    try{
      const picks=[...selected].map(({f,idx,c})=>({frame:f,camera_index:idx,x:c.review_observed_2d.x,y:c.review_observed_2d.y,px:c.review_projected_2d.x,py:c.review_projected_2d.y}))
      const res=await fetch(API_BASE+'/matches/'+id+'/traj2d/visual-review',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({start_frame:start,end_frame:end,selected:picks})})
      const data=await res.json()
      if(!res.ok)throw Error(typeof data.detail==='string'?data.detail:'套用失敗，請重新掃描')
      if(store.getState().matchId===id)store.getState().refreshAfter2DHistory()
      reset();info.textContent='已修正 '+data.repaired_2d_points+' 點，可用上一步整批復原。'
    }catch(e){info.textContent=e.message}finally{saving=false;update()}
  }
  document.body.append(panel);panel.showModal();reset()
}
