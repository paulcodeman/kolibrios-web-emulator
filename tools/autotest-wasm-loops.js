const assert = require("node:assert/strict");
const path = require("node:path");
const { loadKosRuntime, readTargetImage } = require("./ui-harness");
const { Emulator, createHeadlessSurface } = loadKosRuntime();
const image = readTargetImage(path.join(__dirname, "..", "temp_plasma.kex"));

function create(mode) {
  const emu = new Emulator(createHeadlessSurface(800, 600), () => {}, {cpuBackend: mode});
  emu.scheduleStep = () => {};
  // Keep the CPU usage field in syscall 9 deterministic across runs.
  emu.getWallClockMs = () => 1000;
  emu.load(image);
  emu.run();
  return emu;
}

function compare(js, auto) {
  assert.deepEqual(auto.cpu.regs, js.cpu.regs);
  assert.deepEqual(auto.cpu.fpu, js.cpu.fpu);
  assert.deepEqual(auto.cpu.xmm, js.cpu.xmm);
  assert.deepEqual(auto.cpu.mmx, js.cpu.mmx);
  for (const key of ["fpuTop", "fpuSize", "fpuStatusWord"]) assert.equal(auto.cpu[key], js.cpu[key]);
  assert.equal(Buffer.compare(js.cpu.mem, auto.cpu.mem), 0, "guest RAM differs");
  assert.deepEqual(auto.surface.buffer32, js.surface.buffer32);
}

function plasma(mode) {
  const emu = create(mode);
  const started = performance.now();
  for (let i = 0; i < 100 && emu.yieldMode !== "wait"; i++) emu.step();
  assert.equal(emu.yieldMode, "wait");
  console.log(mode, Math.round(performance.now() - started), "ms,", emu.wasmLoopIterations, "compiled iterations");
  return emu;
}

// Minimal guest snippets. Stop exactly at the budget, even in a partial loop.
function loop(mode, body, budget, flags = 0x203, setup) {
  const emu = create(mode);
  const addr = 0x1000;
  emu.cpu.mem.set([...body, 0x75, 256 - body.length - 2], addr);
  emu.cpu.regs.set([0xfffffff1, 2000, 0x80000007, 0, 0x1300, 0, 0, 0x4000, addr, flags]);
  emu._perfCalibrated = true;
  if (setup) setup(emu.cpu);
  emu.maxInstructions = budget;
  emu.backgroundMaxInstructions = budget;
  emu.step();
  assert(emu.running);
  return emu;
}

for (const [body, budget, flags] of [
  [[0x01,0xd0,0x49], 1453], // add eax,edx / dec ecx / jnz
  [[0x29,0xd0,0x49], 6000],
  [[0x31,0xd0,0x49], 3000],
  [[0x40,0xab,0x49], 4001],
  [[0xad,0x81,0xf0,0xff,0xff,0xff,0x00,0xab,0x49], 8000], // invert RGB
  [[0xac,0x83,0xc0,0xff,0xaa,0x49], 8000],
  [[0x40,0xaa,0x49], 4000, 0x603], // backward stores must stay interpreted
  [[0x40,0x83,0xf8,0x7f], 426],
  [[0x01,0xd0,0x83,0xe9,1], 3000], // sub ecx,1
  [[0x83,0xf9,0x7f,0x72,1,0x40,0x83,0xe9,1], 9874], // jb skips 126 increments
  [[0x89,0x07,0x83,0xc7,3,0x83,0xe9,1], 4001], // overlapping stores
  [[0x43,0x39,0xcb], 6000]
]) {
  const auto = loop("auto", body, budget, flags);
  const js = loop("js", body, budget, flags);
  compare(js, auto);
  if (flags & 0x400) assert.equal(auto.wasmLoopIterations, 0);
  else assert(auto.wasmLoopIterations > 0, body.join());
  auto.stop();
  js.stop();
}

// Signed inclusive fill using four distinct EBP locals. Use relocated
// bytes, partial instruction budgets and inputs that must remain interpreted.
for (const test of [
  {i:-42,last:722,budget:6301, bulk:true},
  {i:-160,last:24,budget:2107, bulk:true},
  {i:8,last:7,budget:25},
  {i:0x7ffffffe,last:0x7fffffff,budget:69, bulk:true},
  {i:0,last:200,ptr:0x4801,budget:169},
  {i:0,last:200,ptr:0x30f8,budget:30},
  {i:0,last:200,ptr:0xfffffff8,budget:91,bulk:true}
]) {
  const addr=0x1850, ebp=0x3100;
  const bytes=[0x8b,0x45,0xfc,0x8b,0x4d,0xf8,0x39,0xc8,0x7f,0x11,
    0x8b,0x45,0xf4,0x8b,0x4d,0xf0,0x89,0x01,0x83,0x45,0xf0,4,
    0xff,0x45,0xfc,0xeb,0xe5,0xeb,0xfe];
  function run(backend) {
    const emu=create(backend);
    const {mem,regs,view}=emu.cpu;
    mem.set(bytes,addr);
    regs.set([3,5,7,9,0x3500,ebp,15,17,addr,0x603]);
    for (const [off,value] of [[4,test.i],[8,test.last],[12,0xa1b2c3d4],[16,test.ptr??0x4800]]) {
      view.setUint32(ebp-off,value,true);
    }
    emu._perfCalibrated=true;
    emu.maxInstructions=emu.backgroundMaxInstructions=test.budget;
    emu.step();
    return emu;
  }
  const auto=run("auto"), js=run("js");
  compare(js,auto);
  assert.equal(!!auto.bulkFillIterations,!!test.bulk,JSON.stringify(test));
  auto.stop();
  js.stop();
}

// Some stack-based compilers place the increment before the body of an
// unsigned indexed fill. Match the entire region and preserve slice state.
for (const test of [
  {index:0,w:600,h:200,budget:6301, bulk:true},
  {index:6,w:12,h:2,budget:395,bulk:true}, // partial slice two instructions before next iteration
  {index:0,w:0,h:200,budget:325},
  {index:2,w:3,h:1,budget:97}, // one eligible iteration, don't batch
  {index:0,w:0x80000001,h:2,budget:115}, // low 32 bits of IMUL
  {index:0,w:20,h:6,budget:720,ptr:0x5801}, // unaligned
  {index:0,w:20,h:6,budget:60,ptr:0x3100}, // stack local alias
  {index:0,w:20,h:6,budget:54,ptr:0x3018}, // overwrite the data field
  {index:0,w:20,h:6,budget:46,ptr:0x1850}, // self-modifying loop
  {index:0x40000000,w:0x40000001,h:1,budget:71}, // index shift wraps
]) {
  const addr=0x1850, ebp=0x3100, object=0x3000;
  const bytes=[0x8b,0x45,0x0c,0x8b,0x4d,0x10,0x0f,0xaf,0xc1,0x8b,0x4d,0xfc,0x39,0xc1,
    0x0f,0x83,0x27,0,0,0,0xe9,0x0b,0,0,0,0x8b,0x45,0xfc,0x89,0xc1,0x40,0x89,0x45,0xfc,0xeb,0xdc,
    0x8b,0x45,0x08,0x83,0xc0,0x18,0x8b,0x4d,0xfc,0xc1,0xe1,2,0x8b,0x10,0x01,0xca,
    0x8b,0x45,0x14,0x89,0x02,0xeb,0xde,0xeb,0xfe];
  function run(backend) {
    const emu=create(backend);
    const {mem,regs,view}=emu.cpu;
    mem.set(bytes,addr);
    regs.set([3,5,7,9,0x3500,ebp,15,17,addr,0x603]);
    for (const [off,value] of [[-4,test.index],[8,object],[12,test.w],[16,test.h],[20,0xa1b2c3d4]]) {
      view.setUint32(ebp+off,value,true);
    }
    view.setUint32(object+0x18,test.ptr??0x5800,true);
    emu._perfCalibrated=true;
    emu.maxInstructions=emu.backgroundMaxInstructions=test.budget;
    emu.step();
    return emu;
  }
  const auto=run("auto"),js=run("js");
  compare(js,auto);
  assert.equal(!!auto.bulkFillIterations,!!test.bulk,JSON.stringify(test));
  auto.stop();
  js.stop();
}

// A short forward-exit loop clears one dword in each two-dword
// record. The first dword must remain unchanged, even across a batch exit.
for (const budget of [6121,9013,25013]) {
  const addr=0x1000, base=0x5800, ebp=0x3000;
  const bytes=[0x8b,0x45,0xf4,0x3d,0xff,0x03,0,0,0x7f,0x17,
    0x8b,0x45,0x10,0x8b,0x4d,0xf4,0x8d,0x04,0xc8,0x83,0xc0,4,
    0xc7,0,0,0,0,0,0xff,0x45,0xf4,0xeb,0xdf,0xeb,0xfe];
  function run(backend) {
    const emu=create(backend);
    const {mem,regs,view}=emu.cpu;
    mem.set(bytes,addr);
    mem.fill(0x5a,base,base+8192);
    regs.set([3,5,7,9,0x3500,ebp,15,17,addr,0x203]);
    view.setUint32(ebp-12,0,true);
    view.setUint32(ebp+16,base,true);
    emu._perfCalibrated=true;
    emu.maxInstructions=emu.backgroundMaxInstructions=budget;
    emu.step();
    return emu;
  }
  const auto=run("auto"), js=run("js");
  compare(js,auto);
  assert(auto.wasmLoopIterations>0,"short strided loop must use WASM");
  assert.equal(auto.cpu.view.getUint32(base,true),0x5a5a5a5a);
  assert.equal(auto.cpu.view.getUint32(base+4,true),0);
  auto.stop();
  js.stop();
}

// Chained short integer blocks as used by table lookups: check native
// flag and partial-register behavior at every possible slice boundary.
const fastIntegerBytes=[
  [0x8d,0x54,0x1e,5], [0x8a,0x22], [0x0f,0xb6,0xcc], [0x0f,0xb7,0x3a],
  [0x08,0xe0], [0x38,0xe0], [0x84,0xe0], [0x09,0xda], [0x85,0xda],
  [0xd1,0xe5], [0x83,0xd0,0], [0xd1,0xed], [0x83,0xd7,0]
];
for(const seed of [0,0x80000000,0xffffffff,0x10000001]) {
  const addr=0x1000;
  for(let n=1;n<=fastIntegerBytes.length;n++){
    const js=create("js"), auto=create("auto");
    for(const emu of [js,auto]){
      emu.cpu.mem.set(fastIntegerBytes.flat(),addr);
      emu.cpu.regs.set([0xffff7f55,8,7,0x100,0x3500,seed,0x2430,17,addr,0x6d7]);
      emu.cpu.view.setUint32(0x2535,0xa7fb80b7,true);
    }
    for(let i=0;i<n;i++) assert(js.executeBasicInstruction(js.cpu.regs[8]));
    assert.equal(auto.executeHotPath(addr,n),n);
    compare(js,auto);
    auto.stop();
    js.stop();
  }
}

// Copy packed BGR rows using a dword load and two narrow stores.
for (const test of [
  {src:0x4801,dst:0x6002,step:3,count:510,budget:2573,wasm:true},
  {src:0x4805,dst:0x4806,step:3,count:177,budget:1901,wasm:true},
  {src:0x5805,dst:0x6806,step:-3,count:211,budget:1832,wasm:true},
  {src:0x4805,step:3,count:5,budget:18,tail:true}
]) {
  const addr=0x1000;
  const bytes=[0x8b,0x08,0x89,0xcd,0xc1,0xe9,0x10,0x66,0x89,0x2b,0x88,0x4b,0x02,
    0x83,0xc3,test.step&255,0x83,0xc0,test.step&255,0x4e,0x75,0xea,0xeb,0xfe];
  function run(backend) {
    const emu=create(backend);
    const {mem,regs}=emu.cpu;
    for(let i=0x4000;i<0x7000;i++) mem[i]=(Math.imul(i,93)^(i>>>2))&255;
    mem.set(bytes,addr);
    regs.set([test.src,5,7,test.tail ? mem.length-2 : test.dst,0x3500,11,test.count,17,addr,0x613]);
    emu._perfCalibrated=true;
    emu.maxInstructions=emu.backgroundMaxInstructions=test.budget;
    emu.step();
    return emu;
  }
  const auto=run("auto"),js=run("js");
  compare(js,auto);
  assert.equal(!!auto.wasmLoopIterations,!!test.wasm,JSON.stringify(test));
  auto.stop();
  js.stop();
}

// Follow a mixed x87/integer path across a conditional branch. Exercise
// base-less SIB addressing, SAHF, a rounded integer store and a 64-bit store.
for (const value of [-2.5, 0, 3.5]) {
  const body = [
    0xdd,0x04,0xdd,0,0x30,0,0, // fld qword [ebx*8+0x3000]
    0xd9,0xe4,0xdf,0xe0,0x9e, // ftst / fnstsw ax / sahf
    0x73,2,0xd9,0xe0,         // jnc positive / fchs
    0xdb,0x17,0xdd,0x5f,8     // fist [edi] / fstp qword [edi+8]
  ];
  const setup = ({view, regs}) => {
    regs[3] = 2;
    view.setFloat64(0x3010,value,true);
  };
  const n = value < 0 ? 8 : 7;
  const js = loop("js", body, n, 0x203, setup);
  const auto = create("auto");
  auto.cpu.mem.set([...body,0x75,256-body.length-2],0x1000);
  auto.cpu.regs.set([0xfffffff1,2000,0x80000007,0,0x1300,0,0,0x4000,0x1000,0x203]);
  setup(auto.cpu);
  assert.equal(auto.executeHotPath(0x1000,n),n);
  compare(js,auto);
  assert.equal(auto.cpu.view.getFloat64(0x4008,true),Math.abs(value));
  js.stop();
  auto.stop();
}

// Shift every possible byte twice, covering both interpreted and compiled iterations.
for (const signed of [false, true]) {
  const body = [0xc0, signed ? 0x3e : 0x2e, 2, 0x46]; // sar/shr byte [esi],2 / inc esi
  const setup = ({regs,mem}) => {
    mem[0x1000 + body.length] = 0xe2; // loop
    regs[6] = 0x3000;
    regs[1] = 512;
    for (let i=0;i<512;i++) mem[0x3000+i] = i;
  };
  const auto = loop("auto", body, 512*3, 0x203, setup);
  const js = loop("js", body, 512*3, 0x203, setup);
  compare(js,auto);
  assert(auto.wasmLoopIterations > 0);
  for (let i=0;i<512;i++) {
    const byte = i & 255;
    const value = signed && byte >= 128 ? byte - 256 : byte;
    assert.equal(auto.cpu.mem[0x3000+i], Math.floor(value/4) & 255);
  }
  auto.stop();
  js.stop();
}

// A strided loop writes two bytes for each input byte. Reject the
// complete batch before touching RAM on an invalid read or write.
{
  const body = [0x0f,0xb6,0x16,0xc1,0xe2,3,0x66,0x89,0x17,0x83,0xc7,3,0x46,0x39,0xde];
  const setup = ({regs,mem}) => {
    regs[6]=0x2000;
    regs[3]=0x2800;
    for (let i=0;i<2048;i++) mem[0x2000+i]=i;
  };
  const auto = loop("auto",body,6006,0x203,setup);
  const js = loop("js",body,6006,0x203,setup);
  compare(js,auto);
  const batch = auto.basicBlockCache.get(0x1000).wasmLoop;
  assert(auto.wasmLoopIterations>0);
  const {mem,regs} = auto.cpu;
  for (const [src,dst] of [[mem.length-1,0x3000],[0x2000,mem.length-3],[0x2000,0x0ffd]]) {
    regs[6]=src;
    regs[7]=dst;
    const before = regs.slice(), bytes = mem.slice(dst,dst+32);
    assert.equal(batch(28),0);
    assert.deepEqual(regs,before);
    assert.deepEqual(mem.slice(dst,dst+32),bytes);
  }
  js.stop();
  auto.stop();
}

// All pairs of byte values, including opposing borrows in adjacent lanes.
{
  const guest = create("js");
  const mmx = guest.cpuHelperBackend;
  for (let a=0;a<256;a++) for (let b=0;b<256;b++) {
    const x = a | ((255-a)<<8) | (b<<16) | ((255-b)<<24);
    const y = b | ((255-b)<<8) | (a<<16) | ((255-a)<<24);
    const sub = mmx.psubusb32(x,y), avg = mmx.pavgb32(x,y);
    for (let shift=0;shift<32;shift+=8) {
      const left = (x>>>shift)&255, right = (y>>>shift)&255;
      assert.equal((sub>>>shift)&255,Math.max(0,left-right));
      assert.equal((avg>>>shift)&255,Math.ceil((left+right)/2));
    }
  }
  guest.stop();
}

// A word exchange preserves both high halves. A scalar MOVD store must
// leave the next dword intact. Test the reference decoder independently.
for (const mode of ["js","auto"]) {
  const guest = create(mode);
  const {mem,regs,xmm,view} = guest.cpu;
  regs[0] = 0x1234aaaa;
  regs[3] = 0xfedcbbbb;
  regs[7] = 0x4000;
  xmm[0] = 0x11223344;
  xmm[1] = 0x55667788;
  mem.set([0x66,0x93,0x66,0x0f,0x7e,0x07],0x1000);
  view.setUint32(0x4004,0xdeadbeef,true);
  assert(guest.executeBasicInstruction(0x1000));
  assert.equal(regs[0],0x1234bbbb);
  assert.equal(regs[3],0xfedcaaaa);
  assert(guest.executeBasicInstruction(0x1002));
  assert.equal(view.getUint32(0x4000,true),0x11223344);
  assert.equal(view.getUint32(0x4004,true),0xdeadbeef);
  guest.stop();
}

// Nested decrement loops must also yield within a partially executed row.
// A separate scalar SSE loop checks upper lanes and the journaled store.
for (const body of [
  [0xb2,0x05,0x40,0xfe,0xca,0x75,0xfb,0x49],
  [0x0f,0x28,0xd1,0xf3,0x0f,0x58,0xd0,0x66,0x0f,0x7e,0x17,0x49],
  [0x66,0x01,0xd0,0x66,0x93,0x49]
]) {
  const setup = ({xmm}) => xmm.set([0x3f800000,1,2,3,0x40000000,4,5,6]);
  const js = loop("js",body,5701,0x203,setup);
  const auto = loop("auto",body,5701,0x203,setup);
  compare(js,auto);
  assert(auto.wasmLoopIterations > 0);
  js.stop();
  auto.stop();
}

// Sum bytes into a register pair with a nonzero high addend. Also cover
// ADC reading the updated low byte (must not be folded into a word add).
for (const src of [0xe7,0xdf]) {
  const body = [0x02,0x1e,0x10,src,0x46,0x49]; // add bl,[esi] / adc bh,ah|bl / inc esi / dec ecx
  const setup = ({regs,mem}) => {
    regs[6]=0x3000;
    regs[3]=0x1234ffff;
    for (let i=0;i<2000;i++) mem[0x3000+i]=i;
  };
  const js = loop("js",body,10000,0x203,setup);
  const auto = loop("auto",body,10000,0x203,setup);
  compare(js,auto);
  assert(auto.wasmLoopIterations > 0);
  js.stop();
  auto.stop();
}

// Inline two guest calls. Check the stack contents left by CALL and PUSH,
// and CF from CMP surviving DEC through a taken near branch.
for (const [body, budget, setup] of [
  // A CALL at the back-edge target cannot rely on a preceding basic block.
  [[0xe8,0x7b,0,0,0,0x49], 10000, ({mem}) => mem.set([0x40,0xc3],0x1080)],
  // Shift and mask each packed pixel in place.
  [[0x8b,7,0xd1,0xe8,0x25,0x7f,0x7f,0x7f,0,0xab,0x49], 12000,
    ({mem}) => mem.fill(0x99,0x4000,0x6000)],
  // Walk a column in either direction with a register-supplied row pitch.
  ...[8,-8].map(pitch => [[0x89,7,0x01,0xd7,0x49], 4000, ({regs}) => {
    regs[2] = pitch;
    regs[1] = 1000;
  }]),
  [[0x8a,0x06,0xe8,0x79,0,0,0,0x49], 26000, ({mem}) => {
    mem.set([0x50,0xe8,0x1a,0,0,0,0x58,0xc3], 0x1080);
    mem.set([0x83,0xfb,0,0x0f,0x84,1,0,0,0,0x90,0x3c,0xff,0xc3], 0x10a0);
  }],
  // LODSB, OR AL,AL, JZ exit, CMP AL,10, JNZ. Exit on zero or newline.
  ...[0,10].map(byte => [[0xac,0x08,0xc0,0x74,4,0x3c,10], byte ? 5000 : 4998, ({regs,mem}) => {
    regs[6] = 0x3000;
    mem.fill(32,0x3000,0x3000+999);
    mem[0x3000+999] = byte;
  }])
]) {
  const auto = loop("auto", body, budget, 0x202, setup);
  const js = loop("js", body, budget, 0x202, setup);
  assert(auto.wasmLoopIterations > 0, body.join());
  if (body[0] === 0xe8) assert(auto.callLoopCache.has(0x1000));
  compare(js, auto);
  auto.stop();
  js.stop();
}

// A top-tested loop reserves room for the comparison after the last JMP.
// Exercise both widths of JMP, JAE rel32 and budgets inside the next pass.
function whileLoop(mode, body, budget, wide) {
  const size = 8 + body.length + (wide ? 5 : 2);
  const back = wide ? [0xe9, (-size)&255,255,255,255] : [0xeb,256-size];
  return loop(mode, [], budget, 0x202, ({mem,regs}) => {
    regs[2] = 0;
    mem.set([0x39,0xcb,0x0f,0x83,size-8,0,0,0,...body,...back], 0x1000);
  });
}
for (const [body,budget,wide] of [
  [[0x26,0x89,0x1f,0x8d,0x7f,4,0x43], 12002, false],
  [[0x43,0x89,0xd8,0x83,0xe0,1,0x74,2,0xd1,0xe8], 6143, true],
  [[0x43,0x89,0xd8,0x31,0xd2,0xf7,0xf1,0x92], 9266, true],
  // Return to the interpreter when the branch around PUSH/POP falls through.
  [[0x43,0x83,0xfb,0x7f,0x75,6,0x68,7,0,0,0,0x58], 4021, true]
]) {
  const auto = whileLoop(undefined,body,budget,wide);
  const js = whileLoop("js",body,budget,wide);
  assert(auto.wasmLoopIterations > 0);
  compare(js,auto);
  auto.stop();
  js.stop();
}

// A counted writer uses the carry from MUL even if EDX is reused before
// INC. Check zero/nonzero high products, full flags, memory and partial budgets.
for (const [seed, multiplier, extra] of [
  [0,0,[]], [0xffffffff,1,[]], [0x80000000,2,[0xba,0,0,0,0]], [0xfedcba98,1664525,[]]
]) {
  const body = [0xab,0xf7,0xe3,...extra,0x40]; // STOSD / MUL EBX / [MOV EDX,0] / INC EAX
  const setup = ({mem,regs}) => {
    mem[0x1000+body.length]=0xe2; // LOOP
    regs[0]=seed;
    regs[1]=3000;
    regs[3]=multiplier;
    regs[7]=0x4000;
  };
  for (const budget of [body.length===4 ? 12000 : 15000, 7819]) {
    const auto=loop("auto",body,budget,0x8d7,setup);
    const js=loop("js",body,budget,0x8d7,setup);
    assert(auto.wasmLoopIterations > 0, JSON.stringify({seed,multiplier,extra,budget, compiles:auto.wasmLoopCompiles, block:auto.basicBlockCache.get(0x1000)?.integerWarmup, esp:auto.cpu.regs[4], eip:auto.cpu.regs[8], ecx:auto.cpu.regs[1], memory:auto.cpu.mem.length}));
    compare(js,auto);
    auto.stop();
    js.stop();
  }
}

// Hot leaf blocks: sign extension, signed multiply with immediate followed
// by full flag overwrite, and the 32-bit shift's exact exit flags.
for (const mode of [4,5,7]) {
  for (const count of [0,1,16,31,32]) {
    const fn = [
      0x99, // CDQ
      0x69,0xc0,0xfd,0x43,3,0, // IMUL EAX,EAX,214013
      0x6b,0xc0,0xfd, // IMUL EAX,EAX,-3
      0x05,0xc3,0x9e,0x26,0, // ADD EAX,2531011
      0xc1,0xc0|(mode<<3),count,
      0xc3
    ];
    const setup = ({mem,view,regs}) => {
      regs[0]=0x80000000;
      regs[4]=0x3500;
      mem.set(fn,0x2800);
      for (let i=0;i<240;i++) {
        const pc=0x1000+i*5;
        mem[pc]=0xe8;
        view.setInt32(pc+1,0x2800-pc-5,true);
      }
    };
    const auto=loop("auto",[],240*7,0x8d7,setup);
    const js=loop("js",[],240*7,0x8d7,setup);
    assert(auto.wasmBlockRuns > 0, `mode=${mode} count=${count}`);
    compare(js,auto);
    auto.stop();
    js.stop();
  }
}

// Contiguous stack initialization must preserve flags and instruction
// budgets, and reject a wrapped or self-overlapping batch before any write.
for (const body of [[0x6a,0xff],[0x68,0x78,0x56,0x34,0x12]]) {
  const setup=({mem,regs})=>{
    mem[0x1000+body.length]=0xe2;
    regs[4]=0x10000;
    regs[1]=1000;
  };
  const auto=loop("auto",body,1601,0x8d7,setup);
  const js=loop("js",body,1601,0x8d7,setup);
  assert(auto.wasmLoopIterations>0);
  compare(js,auto);
  const batch=auto.basicBlockCache.get(0x1000).wasmLoop;
  for (const esp of [4,0x1010]) {
    const {regs,mem}=auto.cpu;
    regs[4]=esp;
    regs[1]=32;
    const before=regs.slice(), ram=mem.slice(0,0x1040);
    assert.equal(batch(64),0);
    assert.deepEqual(regs,before);
    assert.deepEqual(mem.slice(0,0x1040),ram);
  }
  auto.stop();
  js.stop();
}

// A CEdit-like leaf: SETcc uses the preceding compare/test's zero flag,
// and BSWAP, ROR and IMUL must leave exact architectural state.
for (const seed of [0,1,0x80000000,0xffffffff,0x00100200]) {
  const fn=[
    0x6a,0xff,0x5b, // PUSH -1; POP EBX
    0x0f,0xc8,0xc1,0xc8,8, // BSWAP EAX; ROR EAX,8
    0x39,0xd8,0x0f,0x94,0xc4, // CMP EAX,EBX; SETE AH
    0x85,0xc0,0x0f,0x95,0xc0, // TEST EAX,EAX; SETNE AL
    0x0f,0xaf,0xc3,0x05,1,0,0,0,0xc3 // IMUL EAX,EBX; ADD EAX,1; RET
  ];
  const setup=({mem,view,regs})=>{
    regs[0]=seed;
    regs[4]=0x3600;
    mem.set(fn,0x2800);
    for(let i=0;i<240;i++){
      const pc=0x1000+i*5;
      mem[pc]=0xe8;
      view.setInt32(pc+1,0x2800-pc-5,true);
    }
  };
  const auto=loop("auto",[],240*12,0x8d7,setup);
  const js=loop("js",[],240*12,0x8d7,setup);
  assert(auto.wasmBlockRuns>0);
  compare(js,auto);
  auto.stop();
  js.stop();
}
// A sequence of independent CALL sites, with no loop in caller or callee.
// A new process reuses the same function at another base, with its own RAM.
function repeatedCalls(mode, target, calls, increment, seed) {
  const fn = [
    0x83,0xc0,increment, 0x89,0x07, 0x83,0xc7,4, 0x89,0xc3,
    0x01,0xd3, 0x31,0xcb, 0x89,0x1f, 0x83,0xc7,4, 0x43, 0xc3
  ];
  return loop(mode, [], calls * 11, 0x203, ({mem,view,regs}) => {
    regs[0] = seed;
    regs[4] = 0x3500;
    mem.set(fn,target);
    for (let i=0;i<calls;i++) {
      const pc = 0x1000 + i*5;
      mem[pc] = 0xe8;
      view.setInt32(pc+1,target-pc-5,true);
    }
  });
}
const first = repeatedCalls(undefined,0x2000,200,7,5);
compare(repeatedCalls("js",0x2000,200,7,5),first);
assert(first.wasmBlockCompiles > 0 && first.wasmBlockRuns > 0);
assert.equal(first.wasmLoopIterations,0);
const firstRam = first.cpu.mem.slice();
const second = repeatedCalls(undefined,0x2400,12,7,0xfffffff0);
compare(repeatedCalls("js",0x2400,12,7,0xfffffff0),second);
assert(second.wasmCacheHits > 0 && second.wasmBlockRuns > 0);
assert.equal(second.wasmBlockCompiles,0);
assert.deepEqual(first.cpu.mem,firstRam);
const changed = repeatedCalls(undefined,0x2400,12,8,1);
compare(repeatedCalls("js",0x2400,12,8,1),changed);
assert.equal(changed.wasmCacheHits,0);
const cachedFn = second.basicBlockCache.get(0x2400).wasmBlock;
second.writeMem8(0x2402,9);
assert.equal(cachedFn(100),0);
assert(!second.basicBlockCache.has(0x2400));
for (const emu of [first,second,changed]) emu.stop();
console.log("PASS independent calls, relocated cache hit, changed code and process isolation");

const test = loop("auto", [0x40,0xaa,0x49], 4000);
const block = test.basicBlockCache.get(0x1000);
assert(block.wasmLoop);
assert.equal(block.wasmLoop(3), 0);
test.cpu.regs[7] = 0x1000;
assert.equal(block.wasmLoop(200), 0);
test.cpu.regs[7] = test.cpu.mem.length - 1;
assert.equal(block.wasmLoop(200), 0);
test.cpu.regs[7] = 0x4000;
test.writeMem8(block.end, 0x74);
assert.equal(block.wasmLoop(200), 0);
test.writeMem8(block.start, 0x90);
assert(!test.basicBlockCache.has(block.start));
test.stop();

const journal = loop("auto", [0x89,0x07,0x83,0xc7,3,0x83,0xe9,1], 4000);
const runBatch = journal.basicBlockCache.get(0x1000).wasmLoop;
journal.cpu.regs[7] = journal.cpu.mem.length - 4;
const before = journal.cpu.regs.slice();
const tail = journal.cpu.mem.slice(-4);
assert.equal(runBatch(200), 0);
assert.deepEqual(journal.cpu.regs, before);
assert.deepEqual(journal.cpu.mem.slice(-4), tail);
journal.stop();

// MOVD + CVTSS2SI, then a short row of stores inside an outer loop.
if (WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,5,5,2,0,1,0,1]))) {
  const body = [
    0x66,0x0f,0x6e,0xc6,0xf3,0x0f,0x2d,0xc0,0x31,0xd2,
    0x89,7,0x83,0xc7,4,0x42,0x83,0xfa,4,0x72,0xf5,
    0x43,0x39,0xcb
  ];
  const setup = ({regs,xmm}) => {
    regs[6] = 0x40200000; // 2.5, ties to even
    xmm.fill(0xffffffff);
  };
  const auto = loop("auto",body,32693,0x203,setup);
  const js = loop("js",body,32693,0x203,setup);
  compare(js,auto);
  assert.equal(auto.cpu.view.getUint32(0x4000,true),2);
  const run = auto.basicBlockCache.get(0x1000).wasmLoop;
  assert(run);
  const {mem,regs,xmm} = auto.cpu;
  regs[8] = 0x1000;
  regs[7] = mem.length-9; // Two unaligned stores succeed before the third traps.
  const snapshot = [mem.slice(),regs.slice(),xmm.slice()];
  assert.equal(run(20000),0);
  assert.equal(Buffer.compare(snapshot[0],mem),0);
  assert.deepEqual(regs,snapshot[1]);
  assert.deepEqual(xmm,snapshot[2]);
  auto.stop();
  js.stop();
}

// A counted loop with overlapping 128-bit stores. Cut the batch at
// both odd and even ECX values, then force a partially journaled store.
if (WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,5,5,2,0,1,0,1]))) {
  const body = [
    0x0f,0x28,0xc1,       // movaps xmm0,xmm1
    0x0f,0x59,0xc1,       // mulps xmm0,xmm1
    0xf2,0x0f,0x7c,0xc0,  // haddps xmm0,xmm0
    0x0f,0x11,0x07,       // movups [edi],xmm0
    0x83,0xc7,0x0c        // add edi,12
  ];
  const setup = ({mem,xmmF}) => {
    mem[0x1000+body.length]=0xe2; // LOOP
    xmmF.set([1,-3,5,2],4);
  };
  for (const budget of [9877,9883]) {
    const js = loop("js",body,budget,0x203,setup);
    const auto = loop("auto",body,budget,0x203,setup);
    compare(js,auto);
    assert(auto.wasmLoopIterations>0);
    const {mem,regs,xmm} = auto.cpu;
    regs[8]=0x1000;
    regs[7]=mem.length-23;
    const before=[mem.slice(-23),regs.slice(),xmm.slice()];
    assert.equal(auto.basicBlockCache.get(0x1000).wasmLoop(20000),0);
    assert.deepEqual([mem.slice(-23),regs,xmm],before);
    js.stop();
    auto.stop();
  }
}

// A common bitmap expansion: each source bit selects an 8-bit value.
{
  const addr = 0x1600, source = 0x3000, dest = 0x4400, rows = 96;
  const body = [0x8b, 0x0a]; // mov ecx,[edx]
  for (let bit = 0; bit < 8; bit++) {
    body.push(0xd1, 0xe9); // shr ecx,1
    // Both encodings of SBB EAX,EAX must consume the shift's carry.
    body.push(bit % 2 ? 0x1b : 0x19, 0xc0, 0x21, 0xd8, 0x01, 0xe8);
    body.push(0x88, 0x47, bit); // mov [edi+bit],al
  }
  body.push(0x83,0xc7,16, 0x83,0xc2,4, 0x81,0xfa);
  const limit = source + 4*rows;
  body.push(limit&255, limit>>>8, 0, 0);
  const end = addr + body.length;
  body.push(0x72, 256-body.length-2, 0xeb, 0xfe);

  function bitmap(backend, budget) {
    const emu = create(backend);
    const {mem,regs,view} = emu.cpu;
    for (let i=0;i<rows;i++) view.setUint32(source+4*i, ((i*613)^(i<<31))>>>0,true);
    mem.fill(0xcc,dest,dest+16*rows);
    mem.set(body,addr);
    regs.set([3,5,source,0xffffffda,0x5100,0x129,0,dest,addr,0xad7]);
    emu._perfCalibrated = true;
    emu.maxInstructions = emu.backgroundMaxInstructions = budget;
    emu.step();
    assert(emu.running);
    return emu;
  }
  for (const budget of [4096, 4523, 4250, 5333, 9400]) {
    const js = bitmap("js",budget), auto = bitmap("auto",budget);
    compare(js,auto);
    assert(auto.basicBlockCache.get(addr)?.wasmLoop, "bit expansion should compile as a loop");
    if (budget===9400) {
      assert(auto.wasmLoopIterations>0,"compiled bit expansion should actually execute");
      for (let row=0;row<rows;row++) {
        const word = auto.cpu.view.getUint32(source+4*row,true);
        const expected = Uint8Array.from({length:16},(_,col)=>col>7 ? 0xcc : (word>>>col)&1 ? 3 : 0x29);
        assert.deepEqual(auto.cpu.mem.slice(dest+16*row,dest+16*(row+1)),expected);
      }
      const {mem,regs}=auto.cpu;
      const run=auto.basicBlockCache.get(addr).wasmLoop;
      regs[8]=addr; regs[2]=source; regs[7]=mem.length-23;
      const before=mem.slice(-23), beforeRegs=regs.slice();
      assert.equal(run(20000),0,"fault must fall back with no partial writes");
      assert.deepEqual(mem.slice(-23),before);
      assert.deepEqual(regs,beforeRegs);
    }
    js.stop();
    auto.stop();
  }
}

console.log("PASS carry-mask bitmap loops: guest registers, palette bytes, budgets and rollback");

const grown = loop("auto", [0x40,0x49], 1500);
assert(grown.wasmLoopIterations > 0);
const oldLoop = grown.basicBlockCache.get(0x1000).wasmLoop;
assert(grown.ensureMemoryCapacity(grown.cpu.mem.length + 4096));
assert.equal(oldLoop(100), 0);
assert(!grown.basicBlockCache.has(0x1000));
grown.stop();

const backend = globalThis.KosEmu.emu.createWasmCpuBackend;
try {
  globalThis.KosEmu.emu.createWasmCpuBackend = () => { throw Error("WASM blocked"); };
  const fallback = loop(undefined, [0x40,0x49], 1500);
  assert.equal(fallback.cpuBackend, "js");
  assert.equal(fallback.wasmLoopIterations, 0);
  compare(loop("js", [0x40,0x49], 1500), fallback);
} finally {
  globalThis.KosEmu.emu.createWasmCpuBackend = backend;
}

const accelerated = plasma("auto");
assert(accelerated.wasmLoopIterations > 0);
compare(plasma("js"), accelerated);
console.log("PASS guest registers, FPU, RAM, frame, instruction budgets and write guards");
