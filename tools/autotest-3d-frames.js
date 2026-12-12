"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const files = runtime.assets.builtinKolibriRoot.files;
const read = path => {
  const name = path.toUpperCase().replace(/^\/SYS\//,"/");
  const file = files.find(item => item.path.toUpperCase() === name);
  return file ? Uint8Array.from(Buffer.from(file.base64,"base64")) : null;
};

// Full unscaled BGR buffers, before WebGL. RAY was checked against x86-32
// in Unicorn, the other captures against the original interpreter path.
const scenes = {
  RAY: [
    "0fe53375992aa90ee7e61326ee06462885b8253289f8f05241eaa71a476c0f74",
    "a67bc63fd90fae17422a626f197b0b986041339c3c83fa9ae3fb645f4c7464cf"
  ],
  VIEW3DS: [
    "84d22abe7e03ddf9bc3a833e587f1222b5f4e4b9094b7c723b535cbd426f269a",
    "cf8a9cd1da1c0b454c05c70fe242488687f66319f32fe620f4de666bcf2c5721"
  ],
  GEARS: [
    "2a95f6a2ee6a8fe85e1af9d040a28e024514d848929d9caa101385ed3313ae0f",
    "8c24d66b63f2cda46e4242a841ca2155dcebb4fefff5604c2d449cb942829917",
    "a4dbb04d9690947574fbff4fb92e982739b43f8034ba76f6b0a60884cc72407f"
  ],
  FREE3D04: ["83c7563f608677bac33dccc1cbae52dde4803e99983210929d5058f52dd2eb1f"]
};

for (const [name,expected] of Object.entries(scenes)) {
  const path = "/sys/3D/"+name;
  const image = runtime.parseKex(read(path).buffer,name);
  const logs = [];
  const emu = new runtime.Emulator(runtime.createHeadlessSurface(800,600),
    msg => logs.push(msg), {cpuBackend:process.argv.includes("--js") ? "js" : "auto"});
  const realNow = Date.now;
  const frames = [];
  try {
    emu.scheduleStep = () => {};
    emu.processPathOverride = path;
    emu.fileProvider = read;
    emu.load(image);
    emu.run();
    emu._perfCalibrated = true;
    emu.maxInstructions = emu.backgroundMaxInstructions = 1000000;
    const draw = emu.drawImageFromMemory;
    emu.drawImageFromMemory = function(...args) {
      const [address,size,,depth] = args;
      const length = (size>>>16)*(size&65535)*depth/8;
      const pixels = this.cpu.mem.subarray(address,address+length);
      frames.push(createHash("sha256").update(pixels).digest("hex"));
      return draw.apply(this,args);
    };
    let time = 1788000000000;
    Date.now = () => time;
    emu.getWallClockMs = () => time;
    for (let i=0;i<1000 && emu.running && frames.length<expected.length;i++) {
      emu.step();
      if (emu.yieldRequested) time += Math.max(1,emu.yieldDelay);
    }
    assert.equal(frames.length,expected.length,logs.slice(-4).join("\n"));
    assert.deepEqual(frames,expected,name+" changed guest pixels");
    console.log("PASS",name,frames.length,"full frames,",emu.wasmLoopIterations,"compiled iterations");
  } finally {
    Date.now = realNow;
    emu.stop();
  }
}
