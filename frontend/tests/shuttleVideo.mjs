import {execFileSync} from 'node:child_process'
import {detect,classify} from '../src/utils/shuttleEvidence.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const dir=mkdtempSync(join(tmpdir(),'shuttle-'))
const file=join(dir,'test.mp4')
try{
for(const scale of [2/3,1]){
 const width=1920*scale,height=1200*scale,bytes=width*height*4,rad=Math.ceil(27*scale),size=rad*2+1
 const frameData=Buffer.alloc(bytes*5,42)
 function draw(f,x,y){
   const r=Math.round(3*scale)
   for(let i=-r;i<=r;i++)for(let j=-r;j<=r;j++){
     const off=f*bytes+4*((y+i)*width+x+j)
     frameData.fill(244,off,off+4)
   }
 }
 for(let f=0;f<5;f++){draw(f,scale*(450+15*f),scale*450);draw(f,scale*600,scale*450)}
 const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args],{input:args.includes('pipe:0')?frameData:undefined,maxBuffer:100000000})
 ff('-y','-f','rawvideo','-pixel_format','rgba','-s',width+'x'+height,'-r','50','-i','pipe:0','-pix_fmt','yuv420p','-c:v','libx264','-bf','0','-crf','20',file)
 const decoded=ff('-i',file,'-f','rawvideo','-pix_fmt','rgba','pipe:1')
 function evidence(f,x){
   const patches=[-1,0,1].map(t=>{
     const patch=Buffer.alloc(size*size*4)
     for(let j=0;j<size;j++){
       let start=(f+t)*bytes+4*((450*scale-rad+j)*width+x*scale-rad)
       decoded.copy(patch,j*size*4,start,start+size*4)
     }
     return patch
   })
   return detect(patches,size,scale)
 }
 const result=classify([1,2,3].map(f=>evidence(f,450+15*f)),evidence(2,600),true)
 console.log(width,height,result);assert.match(result,/^建議/)
}

}finally{rmSync(dir,{recursive:true,force:true})}
