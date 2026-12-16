"use strict";
const assert=require("node:assert/strict");
const path=require("node:path");
const {loadKosRuntime,readTargetImage}=require("./ui-harness");
const {Emulator,createHeadlessSurface}=loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const image=readTargetImage(path.join(__dirname,"..","temp_plasma.kex"));
const packed=Buffer.from(globalThis.KosEmu.assets.builtinKolibriRoot.files
  .find(x=>x.path.toLowerCase()==="/lib/libimg.obj").base64,"base64");

function run(mode,kind) {
  const emu=new Emulator(createHeadlessSurface(64,64),()=>{}, {cpuBackend:mode});
  emu.scheduleStep=()=>{};
  emu.getWallClockMs=()=>1000;
  emu.load(image);
  emu.run();
  const raw=Uint8Array.from(packed);
  emu.fileProvider=p=>p.toLowerCase()==="/sys/lib/libimg.obj"?raw:null;
  const library=emu.loadCoffLibrary("/sys/lib/libimg.obj");
  assert(library);
  const target=emu.findHostDllExport(library.exportPtr,"img_blend")>>>0;
  assert(target);
  const {mem,view,regs}=emu.cpu;
  const b=emu.heapAllocInternal(48),t=emu.heapAllocInternal(48);
  const bottom=emu.heapAllocInternal(24*20*4),top=emu.heapAllocInternal(22*18*4);
  const args=emu.heapAllocInternal(1024)+768,end=emu.heapAllocInternal(16);
  const dst=kind==="overlap"?top:bottom;
  for(const [ptr,w,h,data] of [[b,24,20,dst],[t,22,18,top]]) {
    view.setUint32(ptr+4,w,true);view.setUint32(ptr+8,h,true);
    view.setUint32(ptr+20,3,true);view.setUint32(ptr+24,data,true);
  }
  for(let i=0;i<24*20;i++)view.setUint32(bottom+4*i,(kind==="transparent-dst"?0x40000000:0xff000000)|((i*0x3f79)&0xffffff),true);
  for(let i=0;i<22*18;i++)view.setUint32(top+4*i,((kind==="mixed"?96:i&1?255:0)<<24)|((0xffffff-i*0x0dde)&0xffffff),true);
  const words=[end,b,t,3,2,4,3,15,12];
  words.forEach((v,i)=>view.setUint32(args+i*4,v,true));
  mem.set([0xeb,0xfe],end);
  regs.set([3,5,7,9,args,0x3100,15,17,target,0x203]);
  const stub=emu.hostCallStubs.get(target);
  let fast=false;
  if(stub) {
    const handler=stub.handler;
    stub.handler=function(c){const result=handler.call(this,c);fast=result?.eip===undefined;return result;};
  }
  for(let i=0;i<17000 && regs[8]!==end;i++)assert(emu.invokeHostCallStub(regs[8]) || emu.executeBasicInstruction(regs[8]), regs[8].toString(16));
  assert.equal(regs[8],end,"stdcall return missing");
  const out={fast,mem:Buffer.from(mem.slice(bottom,bottom+24*20*4)),other:Buffer.from(mem.slice(top,top+22*18*4)),
    result:[regs[0]===b,regs[3],regs[4]-args,regs[5],regs[6],regs[7]]};
  emu.stop();
  return out;
}

for(const kind of ["binary","mixed","transparent-dst","overlap"]) {
  const baseline=run("js",kind), candidate=run("auto",kind);
  assert.equal(candidate.fast,kind==="binary",kind);
  assert.equal(baseline.fast,false,kind);
  assert.deepEqual(candidate.mem,baseline.mem,kind);
  assert.deepEqual(candidate.other,baseline.other,kind);
  assert.deepEqual(candidate.result,baseline.result,kind);
}
console.log("PASS libimg opaque-mask pixels, callee-saved registers, stdcall, and native fallbacks");
