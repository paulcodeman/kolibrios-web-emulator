"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const file = runtime.assets.builtinKolibriRoot.files.find(f => f.path === "/DEMOS/UNVWATER");

// SHA-256 of the indexed pixels from the bundled x86 loop run in Unicorn
// at 590x400. The initial buffer is zero except for the first byte (1).
const reference = [
  "c6d4ba1d62b7fbc1a9114676de8a691539f4ea5d25b4adf135f4695ffb54dae6",
  "1762a9c5438369ab2c4e4ae8714a30ec50f2ae8390fa970656dd4705bf4a03c0",
  "08e6cffda0d70c0f2dbced6fb17b5541086f8001254181ebdca8f4292a6ee53c",
  "698b1d107629651ae72496b8f77ef462b546f4ed19b1d1932644ec8952cb62a0",
  "25932d20b8c6cc4988ee7147fcb55cc92fc7292dce60dbb981f90d6126582b37"
];

function run(mhz, delay, budget) {
  const image = runtime.parseKex(Uint8Array.from(Buffer.from(file.base64,"base64")).buffer,"UNVWATER");
  const e = new runtime.Emulator(runtime.createHeadlessSurface(800,600), () => {}, {cpuBackend:"auto"});
  e.scheduleStep = () => {};
  e.load(image);
  if (mhz) e.cpuFreqHz = mhz * 1e6;
  e.run();
  e._perfCalibrated = true;
  e.maxInstructions = e.backgroundMaxInstructions = budget;
  let frames = 0, sleeps = 0;
  const draw = e.drawImageFromMemory;
  e.drawImageFromMemory = function(ptr, size, pos, depth, palette, stride) {
    assert.equal(size, (590 << 16) | 400);
    assert.equal(depth, 8);
    const data = this.cpu.mem.subarray(ptr, ptr+590*400);
    assert.equal(createHash("sha256").update(data).digest("hex"),reference[frames], "frame "+frames);
    frames++;
    return draw.call(this,ptr,size,pos,depth,palette,stride);
  };
  try {
    for (let i=0;i<500 && frames<reference.length;i++) {
      e.step();
      assert(e.running);
      if (e.yieldMode === "sleep") {
        assert.equal(e.yieldDelay,delay);
        sleeps++;
      }
    }
    assert.equal(frames,reference.length);
    assert.equal(sleeps,delay ? frames : 0);
    assert(e.wasmLoopIterations > 0);
    console.log("PASS UNVWATER",e.getReportedCpuFrequencyHz()/1e6,"MHz,",frames,"x86 frames,",sleeps,"sleeps");
  } finally { e.stop(); }
}

run(null,80,500009);
run(200,0,2000003);
