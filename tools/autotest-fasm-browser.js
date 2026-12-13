"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const {chromium} = require("playwright");

const root = path.resolve(process.env.KOS_STATIC_ROOT || path.join(__dirname, ".."));
const mime = {".html":"text/html", ".js":"text/javascript", ".json":"application/json", ".css":"text/css"};
// Native FASM assembles the bundled EXAMPLE.ASM with its unmodified
// MACROS.INC and STRUCT.INC to these exact bytes.
const nativeExample = "e111e0b9044ae18f6e63ac98126a6c77fd7d1fad63547a0e5afb424b69927246";
const proofSource = "use32\norg 0\ndb 'MENUET01'\ndd 1,start,halt,4096,4096,0,0\nstart:\nmov eax,-1\nint 40h\nhalt:\n";
const proofImage = Buffer.from("4d454e554554303101000000240000002b00000000100000001000000000000000000000b8ffffffffcd40", "hex");

function serve(req,res) {
  const relative = new URL(req.url,"http://localhost").pathname;
  const file = path.resolve(root,"."+decodeURIComponent(relative));
  if (!file.startsWith(root+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type",mime[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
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
      "/sys/DEVELOP/FASM",{activate:true})).pid);
    await page.waitForFunction(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid);
      return p?.displayReady && p.emulator.buttons.some(b=>b.id===2);
    },pid,{timeout:20000});

    const at=await page.evaluate(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid),e=p.emulator;
      const button=e.buttons.find(b=>b.id===2);
      const box=p.shellEl.getBoundingClientRect();
      const stats=window.__fasmTest={writes:[]};
      p.shellEl.addEventListener("mousedown",()=>{stats.pressedAt=performance.now();},true);
      const write=e.fileMutationProvider;
      e.fileMutationProvider=function(...args){
        const result=write.apply(this,args);
        if (args[0]==="create-file" && String(args[1]).toUpperCase()==="/SYS/EXAMPLE" && result?.errorCode===0) {
          stats.writes.push(performance.now()-stats.pressedAt);
        }
        return result;
      };
      return {x:box.x+e.windowClientOffsetX+button.x+button.width/2,
        y:box.y+e.windowClientOffsetY+button.y+button.height/2};
    },pid);

    async function assemble(index) {
      await page.mouse.click(at.x,at.y);
      await page.waitForFunction(index=>window.__fasmTest.writes.length>index,index,{timeout:20000});
      await page.waitForFunction(pid=>window.__app.sessionManager.processByPid.get(pid)?.emulator.yieldMode==="wait",
        pid,{timeout:10000});
      const result=await page.evaluate(index=>{
        const bytes=window.__app.browserFsRoot.fileProvider("/sys/EXAMPLE");
        return {bytes:[...bytes],elapsed:window.__fasmTest.writes[index]};
      },index);
      console.log(index+1,Math.round(result.elapsed),"ms");
      return Buffer.from(result.bytes);
    }

    for(let i=0;i<2;i++){
      const bytes=await assemble(i);
      assert.equal(createHash("sha256").update(bytes).digest("hex"),nativeExample);
    }
    await page.evaluate(source=>{
      const r=window.__app.browserFsRoot.mutationProvider("create-file","/sys/EXAMPLE.ASM",{
        data:new TextEncoder().encode(source)
      });
      if(r?.errorCode!==0) throw new Error("Could not replace the input in the test session.");
    },proofSource);
    assert.deepEqual(await assemble(2),proofImage,"recompile did not replace the previous binary");
    console.log("PASS bundled FASM and fresh recompile match native bytes");
  } finally {
    await browser?.close();
    await new Promise(resolve=>server.close(resolve));
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
