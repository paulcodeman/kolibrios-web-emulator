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

// Exercise the guest's "shd. model" button. After two flat frames,
// cycle all twelve modes, wrap back to flat and let grd animate again.
const shading = process.argv.includes("--shading");
if (shading) scenes.VIEW3DS.push(
  "22500789daff38a9f67215bc7872ae9b93e31142579c164445493ca4cd5c3d80", // grd
  "6967f6cf3a9b250592860308e669fc9215abf2c93e02cf616df704b3c16adeb5", // env
  "668698fdd780011121c15feb698de08ddb879f8080d2d429ae4b18fb86ee2e9d", // bump
  "e69a670b97ac3b5aaccc37abe667469e1d47d61f6f29a83e196b5b2d1aa446dc", // tex
  "dd249f4ed1fa5b4492c3277dd5a522af59c1e13b1428a83df9edb7a8ef83ec1f", // pos
  "5bf39ce206c8e677601f37191b5ee373d3603bfa909fbb4bf9d6501c1dfa56e0", // dots
  "ad010a093063193d8558c1b879070e92897cab95f24e94283ce968746df48792", // txgr
  "51d73b9c4b0374b0c4a92d1ef08a7b035ca360a99799833cf6012f73022bd7c5", // 2tex
  "ed2bda50bc7a5604058c7f7c83b2e2ca48c20dfe60af1316a6878d961d35148a", // btex
  "be11ffc082dd1f071d7b3a9ec670a28617e481bc2ef8c09ea2946d103de9dab6", // cenv
  "273f0263c1f6fc2950203e80fe80357052f84dd2187966f67301c93316a0d3d9", // grdl
  "58a3689491f55b42c6abb02cbfe48e04d96820345d9f2bb74cc24400e98135bc", // flat
  "8903c9ee69b994a642dc1df1b644d27bd6143ea6e88142a57d91d4dc0c2b1edf", // grd
  "03cf7e6ff2a617c37723e118255d182fecd3f33d325ee7dd6994900a09e89f8f" // grd
);

for (const [name,expected] of Object.entries(scenes)) {
  if (shading && name !== "VIEW3DS") continue;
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
      const previous = frames.length;
      emu.step();
      if (shading && previous !== frames.length && frames.length >= 2 && frames.length <= 14) {
        assert(emu.buttons.some(button => button.id === 3));
        emu.queueSystemButtonEvent(3,1);
      }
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
