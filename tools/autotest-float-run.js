"use strict";

const assert=require("node:assert/strict");
const path=require("node:path");
const {loadKosRuntime,readTargetImage}=require("./ui-harness");
const {Emulator,createHeadlessSurface}=loadKosRuntime();
const image=readTargetImage(path.join(__dirname,"..","temp_plasma.kex"));
const ROOT=0x1850;

function machine(backend,code) {
  const emu=new Emulator(createHeadlessSurface(64,64),()=>{}, {cpuBackend:backend});
  emu.scheduleStep=()=>{};
  emu.load(image);
  emu.run();
  const cpu=emu.cpu;
  cpu.mem.set(code,ROOT);
  cpu.regs.set([0xffff7f55,8,7,0x5101,0x3500,0x7fff,0x4800,0x5100,ROOT,0x813]);
  cpu.xmm.set([0x80000000,0x7fc23456,0xff800000,0x00000001,0x7f800012,0x12345678,9,10]);
  cpu.fpu.set([0.25,-2,7,-0,NaN,Infinity,-5,1.25]);
  cpu.fpuTop=7;
  cpu.fpuSize=6;
  cpu.fpuStatusWord=0x4500;
  cpu.view.setUint32(0x5101,0xffc23456,true);
  cpu.view.setUint32(0x5105,0x80000000,true);
  cpu.view.setUint32(0x5109,0x00000001,true);
  cpu.view.setUint32(0x510d,0x7fc10000,true);
  return emu;
}
function same(a,b){
  for(const key of ["regs","xmm","fpu","fpuTop","fpuSize","fpuStatusWord"]) assert.deepEqual(a.cpu[key],b.cpu[key],key);
  assert.equal(Buffer.compare(a.cpu.mem,b.cpu.mem),0,"guest memory");
}
function paired(ops,check){
  let pc=ROOT;
  const entries=ops.map(op=>{const addr=pc;pc+=op.length;return {addr,next:pc};});
  const a=machine("auto",ops.flat()),b=machine("js",ops.flat());
  try{check(a,b,entries);}finally{a.stop();b.stop();}
}
function comparePrefixes(ops){
  for(let n=1;n<=ops.length;n++) for(const cached of [false,true]){
    paired(ops,(a,b,entries)=>{
      assert.equal(a.executeFloatRun(cached?entries:null,0,n,ROOT),n);
      for(let i=0;i<n;i++) assert(b.executeBasicInstruction(b.cpu.regs[8]));
      same(a,b);
    });
  }
}

comparePrefixes([[0xdd,0xc0],[0xd9,0xf7],[0xd9,0xf6],[0xdf,0xe0],[0xdb,0xe3],
  [0xd9,0xe8],[0xd9,0xc0],[0xd8,0xc1]]);
comparePrefixes([
  [0xf3,0x0f,0x7e,0x03],                  // load unaligned stack of bits at [ebx]
  [0x66,0x0f,0xd6,0x43,8],                // store [ebx+disp8]
  [0xf3,0x0f,0x7e,0x4c,0x4b,0xf8],       // [ebx+ecx*2-8]
  [0x66,0x0f,0xd6,0xc2],                  // register store zeroes the high lanes
  [0xf3,0x0f,0x7e,0x05,1,0x51,0,0],      // absolute load
  [0x66,0x0f,0xd6,0x83,0x08,0,0,0],      // disp32 store
  [0xf3,0x0f,0x7e,0xc0],                  // self-copy zeroes high lanes
]);

// Finite and exceptional inputs, including signed zeros and raw NaNs.
// Packed ops must preserve each lane's bit pattern; scalar keeps 3 lanes.
for(const cmd of [0x58,0x59,0x5c,0x5e]) for(const prefix of [[],[0xf3]]) {
  for(const src of [0xc1,0xc0]) for(const words of [
    [0x3f800001,0x80000000,0x00000000,0x7f7fffff,0x40000000,0x80000000,0x00000000,0x40000000],
    [0x7f801234,0x7f800000,0xff800000,0x00000001,0x7fc05678,0xff800000,0x7f800000,0x80000001],
    [0x80000000,0x3f000000,0x00000000,0x7fc12345,0x00000000,0x00000001,0x80000000,0x12345678],
  ]) paired([[...prefix,0x0f,cmd,src]],(a,b,entries)=>{
    a.cpu.xmm.set(words);b.cpu.xmm.set(words);
    assert.equal(a.executeFloatRun(entries,0,1),1);
    assert(b.executeBasicInstruction(ROOT));
    same(a,b);
  });
}

for(const guard of ["memory","address","segment","syscall","host"]){
  paired([[0xf3,0x0f,0x7e,0x03]],(a,b)=>{
    if(guard==="memory")a.cpu.regs[3]=b.cpu.regs[3]=a.cpu.mem.length-7;
    if(guard==="address")a.addrSizeOverride=16;
    if(guard==="segment")a.segOverride="fs";
    if(guard==="syscall"){
      a.syscallSiteSet.add(ROOT);
      a.syscallSiteFilter[ROOT&4095]=1;
    }
    if(guard==="host")a.hostCallStubs.set(ROOT,()=>{});
    assert.equal(a.executeFloatRun(null,0,1,ROOT),0,guard);
    same(a,b);
  });
}

// A store to translated code must invalidate it before the next dispatch.
paired([[0x66,0x0f,0xd6,0x03]],(a,b)=>{
  const at=0x4180;
  a.cpu.regs[3]=b.cpu.regs[3]=at;
  a.cpu.mem.set([0x40,0x41,0xc3],at);
  b.cpu.mem.set([0x40,0x41,0xc3],at);
  assert(a.cacheBasicBlock([{addr:at,next:at+1},{addr:at+1,next:at+2}]));
  assert(a.basicBlockCache.has(at));
  assert.equal(a.executeFloatRun(null,0,1,ROOT),1);
  assert(b.executeBasicInstruction(ROOT));
  assert(!a.basicBlockCache.has(at));
  same(a,b);
});
console.log("PASS x87 batch state, SSE2 MOVQ bits, side exits and code invalidation");
