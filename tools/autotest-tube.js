"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const file = runtime.assets.builtinKolibriRoot.files.find(f => f.path === "/DEMOS/TUBE");
const hash = data => createHash("sha256").update(data).digest("hex");
// 590x390 BGR frames from the bundled TUBE main loop run in Unicorn x86-32
// (initial EBX=20, ECX=690300, FLDZ). Include the signed blur between frames.
const reference = [
  "6c32d9da27fb7499e7f03c6d8293e619598c9f4d82b2ce06b40051f808aa8128",
  "4bbfb9adf1d5e3feb1ee6451f2dc3f6a73db71be90538c5e4b4588fe28e93500",
  "099b2abd2f9b59dc729b5f51cd9c04b990a54a9221407a55576d379b272f3abd"
];

function sample(cpuBackend) {
  const image = runtime.parseKex(Uint8Array.from(Buffer.from(file.base64,"base64")).buffer,"TUBE");
  const surface = runtime.createHeadlessSurface(800,600);
  const logs = [];
  const e = new runtime.Emulator(surface, text => logs.push(text), {cpuBackend});
  const realNow = Date.now;
  const frames = [], states = [];
  let time = 1788000000000;
  try {
    Date.now = () => time;
    e.getWallClockMs = () => time;
    e.scheduleStep = () => {};
    e.load(image);
    e.run();
    e._perfCalibrated = true;
    e.maxInstructions = e.backgroundMaxInstructions = 500009;
    const draw = e.drawImageFromMemory;
    e.drawImageFromMemory = function(...args) {
      const [ptr, size, , depth] = args;
      assert.equal(size, (590 << 16) | 390);
      assert.equal(depth, 24);
      const bgr = this.cpu.mem.subarray(ptr, ptr + 590 * 390 * 3);
      assert.equal(hash(bgr), reference[frames.length], cpuBackend + " BGR frame " + frames.length);
      draw.apply(this,args);
      frames.push(hash(surface.buffer32));
    };
    const t = performance.now();
    for (let i=0;i<200 && frames.length<3;i++) {
      e.step();
      assert(e.running, logs.slice(-4).join("\n"));
      const c = e.cpu;
      states.push([...c.regs,...c.fpu,c.fpuTop,c.fpuSize,c.fpuStatusWord]);
      time += Math.max(20,e.yieldDelay);
    }
    const elapsed = performance.now()-t;
    console.log(cpuBackend, Math.round(elapsed)+" ms", e.wasmLoopIterations,"compiled iterations",
      frames.map(h=>h.slice(0,12)).join(" "));
    assert.equal(new Set(frames).size,3);
    return {frames,states,ram:hash(e.cpu.mem),iterations:e.wasmLoopIterations};
  } finally {
    Date.now = realNow;
    e.stop();
  }
}

const auto = sample("auto");
assert(auto.iterations>0);
const js = sample("js");
assert.deepEqual(auto.frames,js.frames);
assert.deepEqual(auto.states,js.states);
assert.equal(auto.ram,js.ram);
console.log("PASS TUBE x86 reference frames, slice boundaries, x87 stack and guest RAM");
