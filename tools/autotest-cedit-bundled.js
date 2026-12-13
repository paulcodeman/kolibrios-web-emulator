"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");

const files = new Map(runtime.assets.builtinKolibriRoot.files.map(file => [file.path.toUpperCase(), file]));
function read(path) {
  const file = files.get(path.toUpperCase().replace(/^\/SYS\//, "/"));
  return file ? Uint8Array.from(Buffer.from(file.base64, "base64")) : null;
}

function run(cpuBackend) {
  const surface = runtime.createHeadlessSurface(1024, 768);
  const logs = [];
  const emu = new runtime.Emulator(surface, text => logs.push(text), {cpuBackend});
  const realNow = Date.now;
  let clock = 1788000000000;
  try {
    Date.now = () => clock;
    emu.getWallClockMs = () => clock;
    emu.scheduleStep = () => {};
    emu.processPathOverride = "/sys/DEVELOP/CEDIT";
    emu.fileProvider = read;
    emu.fileInfoProvider = (path, kind) => {
      const bytes = read(path);
      return bytes && kind === "stat" ? {exists:true, isDirectory:false, size:bytes.length} : null;
    };
    emu.load(runtime.parseKex(read("/DEVELOP/CEDIT").buffer, "CEDIT"));
    emu.run();
    const frames = [];
    for (const phase of ["startup","redraw"]) {
      const start = performance.now();
      for (let frame=0; frame<(phase==="startup" ? 1 : 8); frame++) {
        if (phase==="redraw") emu.queueEvent(1);
        for (let step=0; step<600 && emu.running; step++) {
          emu.step();
          clock+=20;
          if (emu.yieldMode==="wait" && emu.windowDefined && emu.buttons.length>=20) break;
        }
        assert(emu.running && emu.windowDefined && emu.yieldMode==="wait");
        assert.match(emu.windowTitle, /^CEdit/);
        assert(emu.buttons.length>=20);
        frames.push(createHash("sha256").update(surface.buffer32).digest("hex"));
      }
      console.log(cpuBackend, phase, Math.round(performance.now()-start), "ms",
        emu.wasmLoopIterations, "compiled loop iterations;", emu.wasmBlockRuns, "compiled blocks");
    }
    assert(!logs.some(text => /Unhandled|Interpreter error|import error:/i.test(text)), logs.slice(-10).join("\n"));
    if (cpuBackend==="auto") {
      assert(emu.wasmLoopIterations>0 && emu.wasmBlockRuns>0);
    }
    return frames;
  } finally {
    Date.now = realNow;
    emu.stop();
  }
}

if (process.argv.includes("--auto-only")) run("auto");
else {
  assert.deepEqual(run("auto"),run("js"),"CEdit JS and Auto frames differ");
  console.log("PASS bundled CEdit startup and eight redraws match on JS and Auto");
}
