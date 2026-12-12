"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const file = runtime.assets.builtinKolibriRoot.files.find(f => f.path === "/DEMOS/BUDHBROT");
const image = runtime.parseKex(Uint8Array.from(Buffer.from(file.base64,"base64")).buffer,"BUDHBROT");
const hash = data => createHash("sha256").update(data).digest("hex");
const logs = [];
const e = new runtime.Emulator(runtime.createHeadlessSurface(800,600), s => logs.push(s), {cpuBackend:"auto"});
e.scheduleStep = () => {};
e.load(image);
e.run();
e._perfCalibrated = true;
e.maxInstructions = e.backgroundMaxInstructions = 10000000;
const {mem,regs} = e.cpu;
const cached = e.executeCachedBasicBlock;
let histogram;
e.executeCachedBasicBlock = function(pc,budget) {
  const count = cached.call(this,pc,budget);
  if (!histogram && (pc === 0x33e || regs[8] === 0x33e)) {
    histogram = hash(mem.subarray(0x670,0x670+600*600*4));
  }
  return count;
};
const frames = [];
const draw = e.drawImageFromMemory;
e.drawImageFromMemory = function(...args) {
  const [ptr,size,,depth] = args;
  assert.equal(size,(600<<16)|600);
  assert.equal(depth,24);
  frames.push(hash(mem.subarray(ptr,ptr+600*600*3)));
  return draw.apply(this,args);
};
const t = performance.now();
try {
  for (let i=0;i<4000 && e.running && e.yieldMode!=="wait";i++) {
    e.step();
    if (i===40) assert(histogram, "Nested WASM loop did not finish its first million samples");
  }
  assert(e.running,logs.slice(-3).join("\n"));
  // Unicorn x86-32, Main at 0x170 to 0x33e, ESP=0x160f6c, original RAM.
  assert.equal(histogram,"fc00bb52e4e58a558238158129aa7eea8a1721190e1770f5618ebef37018aa5a");
  assert.equal(e.yieldMode,"wait");
  assert(e.hasPolledEvents);
  assert.equal(frames.length,2);
  assert.equal(frames[0],hash(new Uint8Array(600*600*3)));
  assert.equal(frames[1],"d2f18d20470610fbf1da76b41d7cc92923c2ef3fd866c7831b5312711571a17d");
  e.queueSystemButtonEvent(1,1);
  e.step();
  assert(!e.running);
  assert.equal(e.lastStopReason,"terminated");
  console.log("PASS BUDHBROT x86 histogram, complete 600x600 image and guest close in",
    Math.round(performance.now()-t),"ms");
} finally {
  e.stop();
}
