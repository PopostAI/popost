import { afterAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { createDiskRuntime } from '../../src/testing/disk';
import { findChromium } from '../../src/render/browser';
import { startPreview } from '../../src/video/preview/index';
import { hasFfmpeg, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { serverProcesses } from './make-fixtures';

const rt=await createDiskRuntime({processes:serverProcesses});afterAll(()=>rt.cleanup());
const chrome=findChromium(process.env), ffmpeg=await hasFfmpeg(rt);
describe.skipIf(!chrome||!ffmpeg)('native preview transport',()=>{
 it('decodes video continuously while playing, avoids per-frame PNG requests and restores exact paused frames',async()=>{
  const dir=rt.path.join(rt.cwd,'native-preview');await rt.fs.mkdir(dir);
  await runFfmpegOk(rt,['-y','-loglevel','error','-f','lavfi','-i','testsrc2=size=180x320:rate=30:duration=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',rt.path.join(dir,'clip.mp4')]);
  await rt.fs.writeFile(rt.path.join(dir,'video.json'),JSON.stringify({version:1,canvas:{width:180,height:320,fps:30},materials:[{id:'clip',kind:'video',file:'clip.mp4'}],segments:[{id:'a',frames:30,base:{material:'clip'}},{id:'b',frames:30,base:{material:'clip',in:30}},{id:'c',frames:30,base:{material:'clip',in:60}}],tracks:[]}));
  const server=await startPreview(rt,{projectDir:dir,edit:true});
  const browser=await chromium.launch({executablePath:chrome!,headless:true});
  try{
   const page=await browser.newPage(), pictures:string[]=[];
   page.on('request',req=>{if(/\.cache\/.*\.png/.test(req.url()))pictures.push(req.url());});
   await page.goto(server.url);await page.waitForSelector('body[data-ready="1"]');
   const frame=page.frames().find(f=>new URL(f.url()).pathname==='/page')!;
   await frame.waitForFunction(()=>Array.from(document.querySelectorAll('video[data-preview-video]')).length===3&&Array.from(document.querySelectorAll<HTMLVideoElement>('video[data-preview-video]')).every(v=>v.readyState>=2&&!v.seeking));
   expect(await frame.locator('[data-segment="b"] video').evaluate(v=>(v as HTMLVideoElement).currentTime)).toBeCloseTo(1,1);
   expect(await frame.locator('[data-segment="c"] video').evaluate(v=>(v as HTMLVideoElement).currentTime)).toBeCloseTo(2,1);
   await frame.evaluate(()=>{document.body.dataset.playWaits='0';document.addEventListener('waiting',e=>{if(e.target instanceof HTMLVideoElement)document.body.dataset.playWaits=String(Number(document.body.dataset.playWaits)+1);},true);});
   pictures.length=0;await page.locator('#play').click();
   await frame.waitForSelector('video[data-preview-video]');
   await page.waitForFunction(()=>Number(document.querySelector<HTMLInputElement>('#slider')?.value)>45);
   const decoded=await frame.locator('[data-segment="b"] video').evaluate(v=>(v as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);
   expect(await frame.locator('body').getAttribute('data-play-waits')).toBe('0');
   expect(decoded).toBeGreaterThan(10);expect(pictures.length).toBeLessThan(3);
   await page.evaluate(()=>{const play=document.querySelector<HTMLButtonElement>('#play');if(play&&/Pause|暂停/.test(play.title))play.click();});
   const n=await page.locator('#slider').inputValue();await page.waitForSelector('body[data-applied="'+n+'"]');
   expect(await frame.locator('video').evaluateAll(videos=>videos.every(v=>(v as HTMLVideoElement).paused&&(v as HTMLElement).style.display==='none'))).toBe(true);
   const current=Number(n)>=60?'c':Number(n)>=30?'b':'a';
   expect(await frame.locator('[data-segment="'+current+'"] > img').getAttribute('src')).toMatch(/\.png$/);
  }finally{await browser.close();await server.close();}
 });
});
