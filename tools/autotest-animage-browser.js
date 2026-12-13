"use strict";

const assert=require("node:assert/strict");
const fs=require("node:fs");
const http=require("node:http");
const path=require("node:path");
const {chromium}=require("playwright");

const root=path.resolve(process.env.KOS_STATIC_ROOT || path.join(__dirname,".."));
const mime={".html":"text/html",".js":"text/javascript",".json":"application/json",".css":"text/css"};

function serve(req,res) {
  const relative=new URL(req.url,"http://localhost").pathname;
  const file=path.resolve(root,"."+decodeURIComponent(relative));
  if (!file.startsWith(root+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type",mime[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
}

async function draw(page,pid,from,to) {
  const box=await page.evaluate(({pid,from,to})=>{
    const p=window.__app.sessionManager.processByPid.get(pid),e=p.emulator;
    const rect=p.shellEl.getBoundingClientRect();
    const [x0,y0]=from, [x1,y1]=to;
    const present=e.surface.present, mouse=e.setMouseState;
    const expectedY=x=>Math.round(y0+(y1-y0)*(x-x0)/(x1-x0));
    const wasBlack=new Set();
    for(let x=x0;x<=x1;x++) for(let y=expectedY(x)-1;y<=expectedY(x)+1;y++){
      const index=y*e.surface.width+x;
      if((e.surface.buffer32[index]&0xffffff)===0) wasBlack.add(index);
    }
    const stats=window.__stroke={click:null,first:null,end:null,lastMove:null,pixels:0,loops:e.wasmLoopIterations};
    e.setMouseState=function(x,y,held,inside,pressed,released,...rest){
      if(pressed && x===x0 && y===y0) stats.click=performance.now();
      if(held && x===x1 && y===y1) stats.lastMove=performance.now();
      return mouse.call(this,x,y,held,inside,pressed,released,...rest);
    };
    e.surface.present=function(){
      const result=present.call(this);
      if(stats.click===null || stats.end!==null) return result;
      let pixels=0;
      for(let x=x0;x<=x1;x++){
        const expected=expectedY(x);
        for(let y=expected-1;y<=expected+1;y++){
          const index=y*this.width+x;
          if(!wasBlack.has(index) && (this.buffer32[index]&0xffffff)===0) {pixels++;break;}
        }
      }
      stats.pixels=pixels;
      if(pixels && stats.first===null) stats.first=performance.now();
      if(pixels===x1-x0+1 && stats.lastMove!==null) {
        stats.end=performance.now();
        stats.loops=e.wasmLoopIterations-stats.loops;
        e.setMouseState=mouse;
        this.present=present;
      }
      return result;
    };
    return [rect.x,rect.y];
  },{pid,from,to});
  const point=([x,y])=>[box[0]+x,box[1]+y];
  await page.mouse.move(...point(from));
  await page.mouse.down();
  await page.mouse.move(...point(to),{steps:30});
  await page.mouse.up();
  await page.waitForFunction(()=>window.__stroke.end!==null,null,{timeout:35000});
  const stats=await page.evaluate(()=>window.__stroke);
  assert.equal(stats.pixels,to[0]-from[0]+1);
  if(process.env.KOS_REQUIRE_WASM) assert(stats.loops>0,"painting never entered a compiled WASM loop");
  console.log("STROKE", JSON.stringify({columns:stats.pixels,firstMs:stats.first-stats.click,
    endMs:stats.end-stats.click,lastMoveMs:stats.end-stats.lastMove,wasmIterations:stats.loops}));
}

async function main() {
  const server=http.createServer(serve);
  let browser;
  try {
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const origin="http://127.0.0.1:"+server.address().port;
    browser=await chromium.launch({executablePath:process.env.KOS_CHROMIUM || undefined,
      args:["--no-sandbox","--enable-unsafe-swiftshader"]});
    const page=await browser.newPage({viewport:{width:1100,height:800}});
    await page.route("**/*",route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
    await page.goto(origin+"/launcher.html");
    await page.waitForFunction(()=>window.__app?.sessionManager?.processes
      ?.some(p=>p.displayReady && p.displayPath?.toUpperCase()==="/SYS/@TASKBAR"),null,{timeout:30000});
    const pid=await page.evaluate(async ()=>(await window.__app.sessionManager.launchPathAsync(
      "/sys/MEDIA/ANIMAGE",{activate:true})).pid);
    const pencil=await page.waitForFunction(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid);
      const b=p?.emulator.buttons.find(b=>b.id===10);
      if(!p?.displayReady || !b || !p.emulator.windowTitle.includes("ANIMAGE")) return null;
      const rect=p.shellEl.getBoundingClientRect();
      return [rect.x+p.emulator.windowClientOffsetX+b.x+b.width/2,
        rect.y+p.emulator.windowClientOffsetY+b.y+b.height/2];
    },pid,{timeout:20000}).then(h=>h.jsonValue());
    await page.mouse.click(...pencil);
    // Let the background desktop finish starting before a drawing sample.
    await page.waitForTimeout(3300);
    await draw(page,pid,[80,160],[440,160]);
    await draw(page,pid,[80,210],[440,306]);
    console.log("PASS both Animage pencil strokes reached every column");
  } finally {
    await browser?.close();
    await new Promise(resolve=>server.close(resolve));
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
