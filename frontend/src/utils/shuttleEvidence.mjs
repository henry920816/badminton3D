// A patch is a fixed window across three video frames, centered at one hypothesis.
export function detect([before, now, after], size, scale) {
  const n=size*size, center=(size-1)/2, mask=new Uint8Array(n), score=new Float32Array(n)
  const r=Math.max(3,Math.round(7*scale)), search=14*scale
  let movingArea=0
  for(let y=r;y<size-r;y++) for(let x=r;x<size-r;x++){
    const k=y*size+x, b=k*4
    const low=Math.min(now[b],now[b+1],now[b+2]), high=Math.max(now[b],now[b+1],now[b+2])
    if(low<92 || high-low>88) continue
    const luma=(a,i)=>(a[i*4]+2*a[i*4+1]+a[i*4+2])/4
    const brightness=luma(now,k)
    const motion=Math.min(brightness-luma(before,k),brightness-luma(after,k))
    if(motion<16) continue
    movingArea++
    const ring=[-r,r,-r*size,r*size,-r*size-r,-r*size+r,r*size-r,r*size+r].map(d=>luma(now,k+d)).sort((a,b)=>a-b)
    const contrast=brightness-ring[4]
    if(contrast<24) continue
    mask[k]=1
    score[k]=Math.min(1,motion/65)*.55+Math.min(1,contrast/85)*.45
  }
  if(movingArea>270*scale*scale) return {best:null,ambiguous:true}
  const found=[]
  for(let i=0;i<n;i++){
    if(!mask[i]) continue
    const queue=[i]; mask[i]=0
    let sx=0,sy=0,w=0,x0=size,y0=size,x1=0,y1=0
    for(let j=0;j<queue.length;j++){
      const k=queue[j],x=k%size,y=Math.floor(k/size)
      sx+=x*score[k]; sy+=y*score[k]; w+=score[k]
      x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y)
      for(const d of [-1,1,-size,size,-size-1,-size+1,size-1,size+1]) if(mask[k+d]){
        mask[k+d]=0; queue.push(k+d)
      }
    }
    const area=queue.length, span=Math.max(x1-x0+1,y1-y0+1)
    if(area<Math.max(2,3*scale*scale)||area>240*scale*scale||span>26*scale||area/(span*span)<.09) continue
    const dx=(sx/w-center)/scale,dy=(sy/w-center)/scale,dist=Math.hypot(dx,dy)
    if(dist>search/scale) continue
    const strength=(w/area)*Math.min(1,area/(5*scale*scale))*(1-.35*dist/14)
    found.push({dx,dy,strength})
  }
  found.sort((a,b)=>b.strength-a.strength)
  return {best:found[0]||null, ambiguous:found.length>1 && found[1].strength>=found[0].strength*.7}
}

export function classify(track, original, eligible) {
  const mid=track[1].best
  if(!mid || mid.strength<.52) return '投影附近缺少移動證據'
  if(track.some(t=>t.ambiguous)||original.ambiguous) return '多個白點，需辨認'
  if(original.best?.strength>=.3) return '原標註附近也有移動物體'
  if(![track[0],track[2]].every(t=>t.best?.strength>=.36 &&
      Math.hypot(t.best.dx-mid.dx,t.best.dy-mid.dy)<=8)) return '前後影格證據不足'
  return eligible ? '建議移到 3D 投影' : '影像支持投影，需人工核對幾何'
}
