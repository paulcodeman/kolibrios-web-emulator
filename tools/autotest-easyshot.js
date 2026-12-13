"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {parsePngBuffer} = require("./surface-snapshot");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const files = new Map(runtime.assets.builtinKolibriRoot.files.map(f => [f.path.toUpperCase(), f]));
function read(path) {
  const file = files.get(path.toUpperCase().replace(/^\/SYS\//,"/"));
  return file ? Uint8Array.from(Buffer.from(file.base64,"base64")) : null;
}


const cpuBackend = process.argv.includes("--js") ? "js" : "auto";
const surface = runtime.createHeadlessSurface(96,64);
const emu = new runtime.Emulator(surface, () => {}, {cpuBackend});
const saved = new Map();
// Guest libimg and archiver output from the JS interpreter.
const expected = [
  "afe067ef7a0e5bd8e9d74fbbcbd08b1c1c121e0f72ed82ca892018de403fb260",
  "179ee6ec59d501d46c3bf3a0ef232f41cec901f032ef1d4d5b5e52a5b807eed1",
  "b64f06c441e5298760417b60726d108ec03408a5368b024587cbbbd82e461f92"
];
const realNow = Date.now;
let time = 1788000000000;
emu.scheduleStep = () => {};
emu.processPathOverride = "/sys/EASYSHOT";
emu.fileProvider = read;
emu.fileInfoProvider = path => {
  if (path === "/tmp0/1") return {exists:true,isDirectory:true,entries:[]};
  const data = saved.get(path) || read(path);
  return data ? {exists:true,isDirectory:false,size:data.length} : null;
};
emu.fileMutationProvider = (op,path,{data}) => {
  if (op !== "create-file" || saved.has(path)) return {ok:false};
  saved.set(path,Buffer.from(data));
  return {ok:true};
};
emu.getHostPixelColorAt = (x,y) => ((x+1)<<16) | ((y+2)<<8) | (saved.size+3);
function wait() {
  for (let i=0;i<200 && emu.running;i++) {
    emu.step();
    if (emu.yieldMode === "wait") return;
    time += Math.max(1,emu.yieldDelay);
  }
  assert.fail("EasyShot did not return to its event loop");
}
function check(index) {
  assert.equal(saved.size,index);
  const png = saved.get("/tmp0/1/scr_"+index+".png");
  parsePngBuffer(png,{expectWidth:96,expectHeight:64});
  assert.equal(createHash("sha256").update(png).digest("hex"),expected[index-1]);
}
try {
  Date.now = () => time;
  emu.getWallClockMs = () => time;
  emu.load(runtime.parseKex(read("/EASYSHOT").buffer,"EASYSHOT"));
  emu.run();
  wait();
  const ptr = 0x90000;
  assert(emu.copySurfaceRegion24(ptr,2,2,7,9));
  assert.deepEqual([...emu.cpu.mem.slice(ptr,ptr+12)],[3,11,8,3,11,9,3,12,8,3,12,9]);
  emu.queueSystemButtonEvent(10,1);
  wait();
  check(1);
  emu.queueSystemButtonEvent(11,1);
  wait();
  for (let i=2;i<=3;i++) {
    time += 1100;
    wait();
    check(i);
  }
  emu.queueSystemButtonEvent(11,1);
  wait();
  time += 1100;
  wait();
  assert.equal(saved.size,3);
  assert(emu.buttons.some(b=>b.id===10));
  console.log("PASS",cpuBackend,"EasyShot screen BGR, screenshot, two recorded PNGs and stop");
} finally {
  Date.now = realNow;
  emu.stop();
}
