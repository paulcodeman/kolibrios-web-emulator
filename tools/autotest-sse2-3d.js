"use strict";
const assert = require("node:assert/strict");
const {loadKosRuntime} = require("./ui-harness");
const runtime = loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const cube = runtime.assets.builtinKolibriRoot.files.find(f => f.path === "/3D/3DCUBE2");
const image = runtime.parseKex(Uint8Array.from(Buffer.from(cube.base64,"base64")).buffer,"3DCUBE2");

for (const cpuBackend of ["js","auto"]) {
  const emu = new runtime.Emulator(runtime.createHeadlessSurface(320,200), () => {}, {cpuBackend});
  emu.scheduleStep = () => {};
  emu.load(image);
  emu.run();
  const {mem,regs,xmm,mmx} = emu.cpu;
  const floats = new Float32Array(xmm.buffer,xmm.byteOffset,xmm.length);
  mmx.fill(0x12345678);
  const expectedMmx = mmx.slice();
  let pc = 0x1000;
  function instruction(bytes) {
    mem.set(bytes,pc);
    regs[8] = pc;
    const flags = regs[9];
    assert(emu.executeBasicInstruction(pc));
    pc += bytes.length;
    assert.equal(regs[8],pc);
    assert.equal(regs[9],flags);
    assert.deepEqual(mmx,expectedMmx);
  }
  try {
    xmm.set([0x80000000,0x7fff0001,0x0000ffff,0xffff0000,0xffff0001,0x00010002,0xffff0001,0xfffe0001]);
    instruction([0x66,0x0f,0xf9,0xc1]); // PSUBW, borrow stays within each word
    assert.deepEqual([...xmm.slice(0,4)],[0x8001ffff,0x7ffeffff,0x0001fffe,0x0001ffff]);
    instruction([0xf2,0x0f,0x70,0xc0,0x1b]); // PSHUFLW, reverse low words in place
    assert.deepEqual([...xmm.slice(0,4)],[0xffff7ffe,0xffff8001,0x0001fffe,0x0001ffff]);
    xmm[0]=0x8000ffff;
    instruction([0x66,0x0f,0xe5,0xc1]); // PMULHW, signed high products
    assert.equal(xmm[0],0x0000ffff);
    instruction([0x66,0x0f,0x75,0xc0]); // PCMPEQW xmm0,xmm0
    assert(xmm.slice(0,4).every(word => word === 0xffffffff));
    regs[0]=42;
    expectedMmx.set([42,0]);
    instruction([0x0f,0x6e,0xc0]); // MOVD mm0,eax
    instruction([0x0f,0x7e,0xc2]); // MOVD edx,mm0
    assert.equal(regs[2],42);
    assert(xmm.slice(0,4).every(word => word === 0xffffffff));
    expectedMmx.set([0,0]);
    instruction([0x0f,0xfa,0xc0]); // PSUBD mm0,mm0
    assert(xmm.slice(0,4).every(word => word === 0xffffffff));
    floats.set([-Infinity,2,3,4,0,9,10,11]);
    instruction([0xf3,0x0f,0xc2,0xc1,5]); // CMPNLTSS -inf, 0
    assert.deepEqual([...floats.slice(0,4)],[0,2,3,4]);
    floats[0]=NaN;
    instruction([0xf3,0x0f,0xc2,0xc1,5]);
    assert.equal(xmm[0],0xffffffff);
    floats[4]=9;
    instruction([0xf3,0x0f,0x51,0xc1]); // SQRTSS xmm0,xmm1
    assert.deepEqual([...floats.slice(0,4)],[3,2,3,4]);
    regs[0]=0xffffaaaa;
    instruction([0x66,0x0f,0xb6,0xc4]); // MOVZX ax,ah
    assert.equal(regs[0],0xffff00aa);
    floats.set([2.5,-1.5,3.5,-2.5],12);
    instruction([0x66,0x0f,0x5b,0xdb]); // cvtps2dq xmm3,xmm3
    assert.deepEqual(Array.from(xmm.slice(12,16),v=>v|0),[2,-2,4,-2]);
    regs[6] = 0x2000;
    new Float32Array(mem.buffer,regs[6],4).set([NaN,Infinity,2147483648,2147483520]);
    instruction([0x66,0x0f,0x5b,0x06]); // cvtps2dq xmm0,[esi]
    assert.deepEqual([...xmm.slice(0,4)],[0x80000000,0x80000000,0x80000000,0x7fffff80]);
    xmm.set([0xffff,0x80008000,0xffffffff,0xef010203]);
    new Uint32Array(mem.buffer,regs[6],4).set([1,0x80008000,0x10001,0x10203]);
    instruction([0x66,0x0f,0xfd,0x06]); // paddw xmm0,[esi]
    assert.deepEqual([...xmm.slice(0,4)],[0,0,0,0xef020406]);
    for (const [index,value] of [[6,0x0406],[255,0xef02]]) {
      regs[2] = 0xffffffff;
      instruction([0x66,0x0f,0xc5,0xd0,index]); // pextrw edx,xmm0,imm8
      assert.equal(regs[2],value);
    }
    // Build two vertex/index pairs as in the VIEW3DS chunk table.
    const words = new Uint32Array(mem.buffer,regs[6],4);
    words.set([11,22,33,44]);
    xmm.fill(0xffffffff);
    regs[1] = 77;
    instruction([0x66,0x0f,0x6e,0xc9]); // movd xmm1,ecx
    instruction([0xf3,0x0f,0x7e,0x06]); // movq xmm0,[esi]
    assert.deepEqual([...xmm.slice(0,4)],[11,22,0,0]);
    instruction([0x66,0x0f,0x70,0xc9,0]); // pshufd xmm1,xmm1,0
    instruction([0x66,0x0f,0x62,0xc1]); // punpckldq xmm0,xmm1
    assert.deepEqual([...xmm.slice(0,4)],[11,77,22,77]);
    instruction([0x66,0x0f,0x70,0x16,0x1b]); // pshufd xmm2,[esi],reverse
    assert.deepEqual([...xmm.slice(8,12)],[44,33,22,11]);
    instruction([0x66,0x0f,0xd6,0xd1]); // movq xmm1,xmm2
    assert.deepEqual([...xmm.slice(4,8)],[44,33,0,0]);
    instruction([0x66,0x0f,0xd6,0x06]); // movq [esi],xmm0
    assert.deepEqual([...words],[11,77,33,44]);
    console.log("PASS",cpuBackend,"scalar SSE, packed arithmetic, shuffles, moves and MMX/XMM isolation");
  } finally {
    emu.stop();
  }
}
