"use strict";

// Deterministic launch sweep over the offline desktop bundle. This is a startup
// observation, not an interactive test of every menu, game or network service.
const assert = require("node:assert/strict");
const path = require("node:path");
const {HeadlessUiHarness, loadKosRuntime} = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/fs-root.js");
require("../assets_kolibrios/builtin-root-data.js");
const manifest = runtime.assets.builtinKolibriRoot;
const slices = Number(process.argv.find(arg => arg.startsWith("--slices="))?.slice(9) || 48);
assert(Number.isSafeInteger(slices) && slices > 0 && slices <= 960, "Use --slices=1..960");
const requested = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
const backend = process.argv.find(arg => arg.startsWith("--backend="))?.slice(10) || "auto";
const expected = process.argv.find(arg => arg.startsWith("--expect="))?.slice(9);
assert(!expected || requested.length === 1, "--expect requires exactly one KEX path");
assert(["auto", "js"].includes(backend), "Use --backend=auto or --backend=js");

function readImage(file) {
  const bytes = Uint8Array.from(Buffer.from(file.base64, "base64"));
  const magic = Buffer.from(bytes.subarray(0, 4)).toString("ascii");
  if (magic !== "MENU" && magic !== "KPCK") return null;
  try {
    return runtime.parseKex(bytes.buffer, path.posix.basename(file.path));
  } catch (error) {
    // KPack wraps OBJ/driver/data files as well as programs. Other decode or
    // KEX validation errors must not quietly disappear from the inventory.
    if (magic === "KPCK" && /Unsupported magic|File too small/.test(String(error))) return null;
    throw error;
  }
}

class CatalogHarness extends HeadlessUiHarness {
  constructor() {
    super({width:1024, height:768, cpuBackend:backend});
    this.root = runtime.ui.bundledRoot.createBundledRoot(manifest, {persistent:false});
    this.clock = 1788000000000;
    this.created = [];
    this.diagnostics = new Set();
  }
  installHooks(process) {
    super.installHooks(process);
    const emu = process.emulator;
    emu.fileProvider = this.root.fileProvider;
    emu.fileInfoProvider = this.root.fileInfoProvider;
    emu.fileMutationProvider = this.root.mutationProvider;
    emu.scheduleStep = () => {};
    emu.getWallClockMs = () => this.clock;
    this.created.push(process);
  }
  logForProcess(process, message) {
    super.logForProcess(process, message);
    if (/Unhandled |Interpreter error|import error:|Stop callback failed|^startApplication failed/.test(message)) {
      this.diagnostics.add(message);
    }
  }
}

function inspect(file, image) {
  const h = new CatalogHarness();
  const now = Date.now;
  const fetch = globalThis.fetch;
  try {
    Date.now = () => h.clock;
    globalThis.fetch = () => Promise.reject(new Error("Offline launch catalog"));
    h.createProcess({image, fileName:path.posix.basename(file.path), targetPath:file.path,
      processPath:"/sys" + file.path, processArgs:"", pid:h.nextPid++, slot:h.nextSlot++});
    for (let i=0; i<slices; i++) {
      const current = h.processes.filter(proc => proc.emulator.running);
      if (!current.length) break;
      for (const {emulator} of current) {
        emulator._perfCalibrated = true;
        emulator.maxInstructions = emulator.backgroundMaxInstructions = 50001;
        if (!emulator.waitEventDeadlineAt || emulator.waitEventDeadlineAt <= h.clock) emulator.step();
      }
      h.clock += 20;
    }
    const processes = h.created.map(({emulator, presentCount, processPath}) => ({
      path: processPath,
      title: emulator.windowTitle || "", window: !!emulator.windowDefined,
      presented: presentCount > 0, running: !!emulator.running,
      stopReason: emulator.lastStopReason || "", yieldMode: emulator.yieldMode || "",
    }));
    const failed = processes.some(p => ["runtime-error", "unknown-opcode"].includes(p.stopReason));
    const status = failed ? "cpu-error" : processes.some(p => p.window) ? "window" :
      processes.some(p => p.presented) ? "presented" : processes.some(p => p.running) ? "no-window" : "exited";
    return {path:file.path, status, processes, diagnostics:[...h.diagnostics]};
  } finally {
    h.close();
    globalThis.fetch = fetch;
    Date.now = now;
  }
}

const selected = new Set(requested.map(name => name.toUpperCase()));
const counts = {};
const found = new Set();
for (const file of manifest.files) {
  if (selected.size && !selected.has(file.path.toUpperCase())) continue;
  const image = readImage(file);
  if (!image) continue;
  found.add(file.path.toUpperCase());
  let result;
  try { result = inspect(file, image); }
  catch (error) { result = {path:file.path, status:"harness-error", error:error.stack || String(error)}; }
  counts[result.status] = (counts[result.status] || 0) + 1;
  if (expected) {
    assert.equal(result.status, expected, JSON.stringify(result));
    assert.deepEqual(result.diagnostics, [], JSON.stringify(result));
  }
  console.log(JSON.stringify(result));
}
for (const name of selected) assert(found.has(name), "Requested KEX not found: " + name);
console.log(JSON.stringify({backend, slices, inventory:manifest.files.length, executed:found.size, counts}));
if (counts["cpu-error"] || counts["harness-error"]) process.exitCode = 1;
