"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const harness = require("./ui-harness");
const { Emulator, createHeadlessSurface } = harness.loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const bundle = globalThis.KosEmu.assets.builtinKolibriRoot;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "kolibri-kiv-"));
const target = path.join(root, "MEDIA", "KIV");

function wallpaper(cpuBackend) {
  const emu = new Emulator(createHeadlessSurface(800, 600), () => {}, {cpuBackend});
  Object.assign(emu, harness.createDefaultFileProviders(target, root));
  emu.processPathOverride = "/sys/media/kiv";
  emu.processArgs = "\\T__/sys/home.png";
  emu.scheduleStep = () => {};
  emu.load(harness.readTargetImage(target));
  emu.run();
  let pixels, drawn = false;
  emu.hostSession = {
    setDesktopBackgroundSize(w,h) { pixels = new Uint8Array(w*h*3); },
    getDesktopBackgroundBytes() { return pixels.slice(); },
    setDesktopBackgroundBytes(bytes) { pixels.set(bytes); },
    writeDesktopBackgroundBytes(offset,bytes) { pixels.set(bytes,offset); },
    redrawDesktopBackground() { drawn = true; }
  };
  const started = performance.now();
  for (let step = 0; step < 3000 && emu.running; step++) emu.step();
  const elapsed = Math.round(performance.now()-started);
  assert(!emu.running && drawn);
  assert.equal(pixels.length, 1920*1080*3);
  assert.equal(emu.loadedHostLibraries.size, 0);
  for (const [file, dll] of emu.loadedDllLibraries) assert(!dll.hostOverrideSet?.size, file);
  for (const name of ["libimg", "libini", "libio", "archiver"]) {
    assert(emu.loadedDllLibraries.has("/sys/lib/" + name + ".obj"), name);
  }
  if (cpuBackend === "auto") assert(emu.wasmLoopIterations > 0);
  const hash = crypto.createHash("sha256").update(pixels).digest("hex");
  console.log(cpuBackend, elapsed, "ms,", emu.loadedDllLibraries.size, "guest DLLs,", hash);
  return hash;
}

try {
  for (const entry of bundle.files) {
    if (!/^\/(MEDIA\/KIV|HOME\.PNG|SETTINGS\/SYSTEM\.INI|LIB\/[A-Z0-9_]+\.OBJ)$/i.test(entry.path)) continue;
    const file = path.join(root, entry.path.slice(1));
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, Buffer.from(entry.base64, "base64"), {flag:"wx"});
  }
  const reference = wallpaper("js");
  assert.equal(reference, "8ff08939c04186dc4bd4ec7b563ee56059f0167974288ec43e0a980acbdf09b6");
  assert.equal(wallpaper("auto"), reference);
  console.log("PASS KIV wallpaper decoded by guest libraries");
} finally {
  fs.rmSync(root, {recursive:true, force:true});
}
