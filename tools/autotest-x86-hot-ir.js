"use strict";

const assert=require("node:assert/strict");
const path=require("node:path");
const {loadKosRuntime,readTargetImage}=require("./ui-harness");
const runtime=loadKosRuntime();
const image=readTargetImage(path.join(__dirname,"..","temp_plasma.kex"));
const {Emulator,createHeadlessSurface}=runtime;
const compile=globalThis.KosEmu.emu.compileHotInteger;
const ROOT=0x1850;

function machine(mode,code,at=ROOT) {
  const emu=new Emulator(createHeadlessSurface(64,64),()=>{}, {cpuBackend:mode});
  emu.scheduleStep=()=>{};
  emu.load(image);
  emu.run();
  emu.cpu.mem.set(code,at);
  emu.cpu.regs.set([0xffff7f55,8,7,0x100,0x3500,0x7fff,0x4800,0x5100,at,0x203]);
  for(let i=0x4700;i<0x5800;i++) emu.cpu.mem[i]=(Math.imul(i,93)^(i>>>3))&255;
  return emu;
}
function equal(a,b) {
  assert.deepEqual(a.cpu.regs,b.cpu.regs);
  assert.equal(Buffer.compare(a.cpu.mem,b.cpu.mem),0,"guest memory mismatch");
}
function interpreted(emu,count) {
  for(let i=0;i<count;i++) assert(emu.executeBasicInstruction(emu.cpu.regs[8]));
}
function program(instructions,at=ROOT) {
  const entries=[];
  let pc=at;
  for(const bytes of instructions) {
    entries.push({addr:pc,next:pc+bytes.length});
    pc+=bytes.length;
  }
  return {entries,bytes:instructions.flat(),end:pc};
}
function pair(prog,at,configure,run) {
  const a=machine("auto",prog,at),b=machine("js",prog,at);
  try {
    configure?.(a,b);
    run(a,b);
  } finally { a.stop();b.stop(); }
}

// A different instruction mix on each trial, with live intermediate and
// final flags checked at each cut. Includes AH and 16-bit overlay writes.
const mixed=[
  [0x0f,0xbe,0x26], [0x88,0x67,1], [0x66,0x8b,0x07],
  [0x66,0x83,0xc0,0xff], [0x66,0x33,0x06], [0x04,0x80], [0xfe,0xcc],
  [0x84,0xe0], [0x66,0xff,0x07], [0x0f,0xbf,0x57,1],
  [0x8d,0x5c,0x8e,0x7f], [0x8b,0x1b], [0x09,0xd3],
  [0x66,0x89,0x5f,4], [0x66,0x3d,0,0x80], [0x83,0x6f,8,0x7f]
];
for(const flags of [0x202,0x613,0x8d7,0x216]) {
  for(let n=3;n<=mixed.length;n++){
    const p=program(mixed.slice(0,n));
    pair(p.bytes,ROOT,(a,b)=>{a.cpu.regs[9]=b.cpu.regs[9]=flags;},(a,b)=>{
      const fast=compile(a,ROOT,p.end,p.entries);
      assert(fast,"IR block refused");
      assert.equal(fast(n-1),0,"crossed instruction budget");
      equal(a,b);
      const count=fast(n);
      assert.equal(count,n);
      interpreted(b,count);
      equal(a,b);
    });
  }
}

// Eligibility uses the translated prefix, not the longer cached block.
// Do not install a short WASM prefix when the runtime requests eight ops.
{
  const p=program([[0x89,0xc0],[0x83,0xc0,1],[0x43],[0x0f,0x94,0xc2],
    [0x43],[0x43],[0x43],[0x43]]);
  pair(p.bytes,ROOT,null,(a,b)=>{
    assert.equal(compile(a,ROOT,p.end,p.entries,8),null);
    equal(a,b);
  });
}

// Carry survives INC and an unsupported side exit. The next ADC is
// executed by JS rather than accidentally folded into the compiled prefix.
{
  const p=program([[0x89,0xc0],[0x83,0xc0,1],[0x43],[0x0f,0x94,0xc2],[0x83,0xd1,0]]);
  pair(p.bytes,ROOT,(a,b)=>{a.cpu.regs[0]=b.cpu.regs[0]=0xffffffff;},(a,b)=>{
    const fast=compile(a,ROOT,p.end,p.entries);
    assert.equal(fast(3),3);
    interpreted(b,3);
    equal(a,b);
    assert.equal(a.cpu.regs[8],p.entries[3].addr);
    assert.equal(a.cpu.regs[9]&1,1);
    interpreted(a,2);
    interpreted(b,2);
    equal(a,b);
    assert.equal(a.cpu.regs[1],9);
  });
}
for(const width of [1,2,4]) for(const shift of [4,5,7]) for(const n of [1,3,width*8-1]) {
  const sh=[...(width===2?[0x66]:[]),width===1?0xc0:0xc1,0xc0|(shift<<3)|(width===1?4:0),n];
  const p=program([[0x89,0xc0],[0x83,0xd3,0],sh]);
  pair(p.bytes,ROOT,(a,b)=>{a.cpu.regs[0]=b.cpu.regs[0]=0x80008185;},(a,b)=>{
    const fast=compile(a,ROOT,p.end,p.entries);
    assert.equal(fast(3),3);
    interpreted(b,3);
    equal(a,b);
  });
}

// All condition encodings, both outcomes, with the branch immediately
// after the decoded cache span. The cache uses relative offsets.
for(const flags of [0x202,0xad7,0x882,0x206,0x246,0x282,0x203]) {
  for(let cc=0;cc<16;cc++){
    const at=ROOT+cc*64;
    const p=program([[0x89,0xd8],[0x66,0x89,0xc9],[0x8d,0x76,0x03]],at);
    pair([...p.bytes,0x70|cc,5,0x90,0x90,0x90,0x90,0x90,0x90],at,(a,b)=>{
      a.cpu.regs[9]=b.cpu.regs[9]=flags;
    },(a,b)=>{
      const fast=compile(a,at,p.end,p.entries);
      assert.equal(fast(4),4);
      interpreted(b,4);
      equal(a,b);
    });
  }
}

// Relocated cached module remains independent of other guest data.
{
  const instr=[[0xb8,4,0,0,0],[0x83,0xc0,1],[0x89,0x47,4]];
  const p=program(instr), first=machine("auto",p.bytes);
  const at=ROOT+0x800;
  const shifted=program(instr,at);
  const second=machine("auto",p.bytes,at);
  try {
    const runA=compile(first,ROOT,p.end,p.entries);
    const runB=compile(second,at,shifted.end,shifted.entries);
    assert(second.wasmCacheHits>0,"immutable translation not reused");
    second.cpu.regs[7]=0x5500;
    assert.equal(runA(3),3);
    assert.equal(runB(3),3);
    assert.equal(first.cpu.view.getUint32(0x5104,true),5);
    assert.equal(second.cpu.view.getUint32(0x5504,true),5);
    assert.notEqual(first.cpu.view.getUint32(0x5504,true),5);
  } finally {first.stop();second.stop();}
}

// Roll back two overlapping stores when a subsequent load traps. A
// host hook or code modification also forces a clean interpreter exit.
{
  const p=program([[0x89,0x07],[0x66,0x89,0x57,1],[0x8b,0x1e]]);
  pair(p.bytes,ROOT,(a,b)=>{a.cpu.regs[6]=b.cpu.regs[6]=a.cpu.mem.length-1;},(a,b)=>{
    const fast=compile(a,ROOT,p.end,p.entries);
    assert.equal(fast(3),0);
    equal(a,b);
  });
  for(const guard of ["syscall","self-write","changed-code"]) {
    pair(p.bytes,ROOT,(a,b)=>{
      if(guard==="syscall") a.syscallSiteSet.add(p.entries[1].addr);
      if(guard==="self-write") a.cpu.regs[7]=b.cpu.regs[7]=ROOT+1;
    },(a,b)=>{
      const fast=compile(a,ROOT,p.end,p.entries);
      if(guard==="changed-code") a.cpu.mem[ROOT]=b.cpu.mem[ROOT]=0x90;
      assert.equal(fast(3),0);
      equal(a,b);
    });
  }
}

// Run a loop with a forward early exit and a normal back edge. A hot loop
// is entered automatically by the same interpreter used in the browser.
const loop=program([
  [0x0f,0xbe,0x06], [0x84,0xc0], [0x74,0x07],
  [0x88,0x07], [0x46], [0x47], [0x49]
]);
const branches=[0x75,(ROOT-loop.end-2)&255,0x90,0xeb,0xfe];
for(const cut of [0,5,250]) {
  pair([...loop.bytes,...branches],ROOT,(a,b)=>{
    for(const emu of [a,b]) {
      emu.cpu.mem.fill(22,0x4800,0x4b00);
      if(cut) emu.cpu.mem[0x4800+cut]=0;
      emu.cpu.regs[1]=500;
    }
  },(a,b)=>{
    const fast=compile(a,ROOT,loop.end);
    assert(fast);
    const ran=fast(1900);
    assert(ran>0&&ran<=1900);
    interpreted(b,ran);
    equal(a,b);
  });
}
pair([...loop.bytes,...branches],ROOT,(a,b)=>{
  for(const emu of [a,b]){
    emu._perfCalibrated=true;
    emu.maxInstructions=emu.backgroundMaxInstructions=2500;
    emu.cpu.mem.fill(22,0x4800,0x4b00);
    emu.cpu.regs[1]=500;
  }
},(a,b)=>{
  a.step();b.step();
  assert(a.wasmIrInstructions>0,"hot-region dispatch never entered IR code");
  equal(a,b);
});
// Two in-region forward joins, with one path skipping an instruction
// that changes EFLAGS. The first jump reads TEST, the second reads ADD.
{
  const path=program([[0x8a,0x06],[0xa8,1],[0x74,5],[0x83,0xc3,9],[0xeb,3],
    [0x83,0xeb,1],[0x88,0x1f],[0x46],[0x47],[0x49]]);
  const code=[...path.bytes,0x75,(ROOT-path.end-2)&255];
  pair(code,ROOT,(a,b)=>{
    for(const emu of [a,b]) emu.cpu.regs[1]=130;
  },(a,b)=>{
    const fast=compile(a,ROOT,path.end);
    assert(fast);
    const ran=fast(1900);
    assert(ran>0&&ran<=1900);
    interpreted(b,ran);
    equal(a,b);
  });
}

// A non-WASM-backed CPU can still translate registers, but memory
// accesses must stay in the interpreter.
{
  const p=program([[0xb8,4,0,0,0],[0x83,0xc0,1],[0x8d,0x44,0x08,7]]);
  pair(p.bytes,ROOT,(a)=>{
    a.cpu.mem=a.cpu.mem.slice();
    a.cpu.view=new DataView(a.cpu.mem.buffer);
    a.cpu.u32=new Uint32Array(a.cpu.mem.buffer);
  },(a,b)=>{
    const fast=compile(a,ROOT,p.end,p.entries);
    assert.equal(fast(3),3);
    interpreted(b,3);
    equal(a,b);
    const q=program([[0x89,0x07],[0x66,0x89,0x57,1],[0x8b,0x1e]]);
    a.cpu.mem.set(q.bytes,ROOT);
    assert.equal(compile(a,ROOT,q.end,q.entries),null);
  });
}

// A hot JS path may batch register spills and the short leaf between
// CALL and RET without changing the stack, flags, or instruction budget.
{
  const p=program([[0x54],[0x58],[0x25,0xff,0xff,0xff,0],
    [0x0d,0,0,0,0x80],[0x35,0x20,0,0,0x80],[0xa9,1,0,0,0],
    [0x50],[0x8f,0x05,0x05,0x51,0,0],[0x54],[0x5c]]);
  for(let n=1;n<=p.entries.length;n++) {
    pair(p.bytes,ROOT,null,(a,b)=>{
      assert.equal(a.executeHotPath(ROOT,n),n);
      interpreted(b,n);
      equal(a,b);
    });
  }
  for(const [code,sp] of [
    [[0x50],3], [[0x58],0xffffffff],
    [[0x8f,0x05,0xff,0xff,0xff,0xff],0x3500]
  ]) pair(code,ROOT,(a,b)=>{a.cpu.regs[4]=b.cpu.regs[4]=sp;},(a,b)=>{
    assert.equal(a.executeHotPath(ROOT,1),0,"faulting stack operation must fall back");
    equal(a,b);
  });
}

console.log("PASS generic x86 IR: flags, branches, relocation, budgets, rollback and hot dispatch");
