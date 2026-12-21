import {detect,classify} from './shuttleEvidence.mjs'

function wait(video,event,signal,change){
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted()
    const finish=err=>{
      clearTimeout(timer)
      video.removeEventListener(event,ok)
      video.removeEventListener('error',fail)
      signal.removeEventListener('abort',abort)
      err ? reject(err) : resolve()
    }
    const ok=()=>finish(),fail=()=>finish(new Error('影片解碼失敗或逾時，請確認本機 MP4')),abort=()=>finish(signal.reason)
    const timer=setTimeout(fail,10000)
    signal.addEventListener('abort',abort,{once:true})
    video.addEventListener('error',fail,{once:true})
    video.addEventListener(event,ok,{once:true})
    try{change()}catch(e){finish(e)}
  })
}

export async function scanCamera(source,camera,grid,signal,progress){
  const video=document.createElement('video')
  video.muted=true; video.preload='auto'
  const cells=new Map(grid.map(row=>[row.frame,row.cameras.find(c=>c.camera_index===Number(camera.index))]))
  const candidates=[...cells].filter(([,c])=>c?.review_projection_kind==='inside' && c.review_observed_2d &&
    c.review_error_px>20 && !c.review_manual_protected && !c.review_hit_guard)
  const results=[]
  if(!candidates.length) return results
  try{
    await wait(video,'loadeddata',signal,()=>{video.src=source})
    const width=camera.projection?.imageWidth||1920,height=camera.projection?.imageHeight||1200
    const scale=video.videoWidth/width, fps=Number(camera.fps), offset=Number(camera.offset_frame||0)
    if(!(fps>0)||!Number.isFinite(offset)||Math.abs(video.videoHeight/height/scale-1)>.005)
      throw new Error('影片比例或 FPS 與標定不相符')
    const radius=Math.ceil(27*scale), size=radius*2+1
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=size
    const ctx=canvas.getContext('2d',{willReadFrequently:true})
    const cache=new Map()
    function crop(p){
      const x=Math.round(p.x*scale)-radius,y=Math.round(p.y*scale)-radius
      if(x<0||y<0||x+size>video.videoWidth||y+size>video.videoHeight) return null
      ctx.drawImage(video,x,y,size,size,0,0,size,size)
      return ctx.getImageData(0,0,size,size).data
    }
    for(const [f,c] of candidates){
      signal.throwIfAborted()
      progress(results.length+1,candidates.length)
      const row={f,c,idx:camera.index,reason:'邊界或影格資料不足',suggest:false}
      results.push(row)
      if(![-2,-1,0,1,2].every(d=>cells.has(f+d)) ||
         ![-1,0,1].every(d=>cells.get(f+d)?.review_projection_kind==='inside')) continue
      if(f+offset-2<0 || (f+offset+2.5)/fps>=video.duration) continue
      for(const key of cache.keys()) if(key<f-2) cache.delete(key)
      // Cache only the local crops needed by nearby candidates, never full frames.
      for(let t=f-2;t<=f+2;t++){
        if(cache.has(t)) continue
        await wait(video,'seeked',signal,()=>{video.currentTime=(t+offset+.5)/fps})
        const patches=new Map()
        for(let j=t-1;j<=t+1;j++){
          const a=cells.get(j)
          if(a?.review_projected_2d) patches.set(j,crop(a.review_projected_2d))
          if(a?.review_observed_2d && a.review_error_px>20) patches.set('o'+j,crop(a.review_observed_2d))
        }
        cache.set(t,patches)
      }
      const patch=(j,key)=>[-1,0,1].map(d=>cache.get(j+d).get(key))
      const groups=[patch(f-1,f-1),patch(f,f),patch(f+1,f+1),patch(f,'o'+f)]
      if(groups.some(g=>g.some(p=>!p))) continue
      const hits=groups.map(g=>detect(g,size,scale))
      row.reason=classify(hits.slice(0,3),hits[3],c.visual_eligible)
      row.suggest=row.reason==='建議移到 3D 投影'
      row.images=[3,1].map(i=>{
        ctx.putImageData(new ImageData(groups[i][1],size,size),0,0)
        return canvas.toDataURL('image/png')
      })
    }
    return results
  }finally{video.removeAttribute('src');video.load()}
}
