"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const files = new Map(runtime.assets.builtinKolibriRoot.files.map(f => [f.path.toUpperCase(), f]));
function read(path) {
  const file = files.get(path.toUpperCase().replace(/^\/SYS\//,"/"));
  return file ? Uint8Array.from(Buffer.from(file.base64,"base64")) : null;
}

// Standalone SYSPANEL uses the bundled INI and font, without desktop icon shares.
const cpuBackend = process.argv.includes("--js") ? "js" : "auto";
const surface = runtime.createHeadlessSurface(1024,768);
const emu = new runtime.Emulator(surface, () => {}, {cpuBackend});
emu.scheduleStep = () => {};
emu.processPathOverride = "/sys/SYSPANEL";
emu.fileProvider = read;
emu.fileInfoProvider = (path,kind) => {
  const data = read(path);
  return data && kind === "stat" ? {exists:true,isDirectory:false,size:data.length} : null;
};
try {
  emu.load(runtime.parseKex(read("/SYSPANEL").buffer,"SYSPANEL"));
  emu.run();
  for (const phase of ["startup","redraw"]) {
    if (phase === "redraw") emu.queueEvent(1);
    const start = performance.now();
    for (let i=0;i<1000 && emu.running;i++) {
      emu.step();
      if (emu.yieldMode === "wait") break;
    }
    assert(emu.running && emu.windowDefined && emu.yieldMode === "wait");
    assert.equal(emu.buttons.length,27);
    const hash = createHash("sha256").update(surface.buffer8).digest("hex");
    assert.equal(hash,"56bab50148c0231ef951aaa1c770bed279067d676ba1f908925b5085a37ea93a",phase);
    console.log(cpuBackend,phase,Math.round(performance.now()-start),"ms",hash);
  }
} finally {
  emu.stop();
}
