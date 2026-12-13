"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const scene = process.argv.includes("--3d");
const files = runtime.assets.builtinKolibriRoot.files;
const demos = files.filter(file => scene ?
  /^\/3D\//i.test(file.path) && !/[.]3ds$/i.test(file.path) : /^\/DEMOS\//i.test(file.path));
const args = process.argv.slice(2).filter(arg => arg !== "--3d");
const repeats = Number(args.find(arg => arg.startsWith("--repeat="))?.slice(9) || 1);
assert(Number.isSafeInteger(repeats) && repeats > 0);
const median = values => {
  values.sort((a,b) => a-b);
  return (values[(values.length-1)>>1]+values[values.length>>1])/2;
};
const requireWasm = args.includes("--require-wasm");
const requireIR = args.includes("--require-ir");
const selected = new Set(args.filter(arg => arg !== "--require-wasm" && arg !== "--require-ir" && !arg.startsWith("--repeat=")));
const digest = data => createHash("sha256").update(data).digest("hex");

function run(file, cpuBackend) {
  const name = file.path.split("/").pop();
  const image = runtime.parseKex(Uint8Array.from(Buffer.from(file.base64,"base64")).buffer,name);
  const surface = runtime.createHeadlessSurface(800,600);
  const logs = [];
  const emu = new runtime.Emulator(surface, text => logs.push(text), {cpuBackend});
  const realNow = Date.now;
  let time = 1788000000000;
  try {
    // Both CPUs see the same RTC, RDTSC, timers and slice boundaries.
    Date.now = () => time;
    emu.getWallClockMs = () => time;
    emu.scheduleStep = () => {};
    if (scene) {
      emu.processPathOverride = "/sys"+file.path;
      emu.fileProvider = path => {
        const key = path.toUpperCase().replace(/^\/SYS\//,"/");
        const entry = files.find(item => item.path.toUpperCase() === key);
        return entry ? Uint8Array.from(Buffer.from(entry.base64,"base64")) : null;
      };
    }
    emu.load(image);
    emu.run();
    emu._perfCalibrated = true;
    emu.maxInstructions = emu.backgroundMaxInstructions = 75001;
    const checkpoints = [];
    const start = performance.now();
    for (let i=0;i<(scene ? 40 : 16);i++) {
      emu.step();
      assert(emu.running, logs.slice(-4).join("\n"));
      checkpoints.push([...emu.cpu.regs,...emu.cpu.xmm,...emu.cpu.mmx,...emu.cpu.fpu]);
      time += Math.max(20,emu.yieldDelay);
    }
    const ms = performance.now()-start;
    const cpu = emu.cpu;
    const state = {checkpoints,regs:[...cpu.regs], fpu:[...cpu.fpu], top:cpu.fpuTop, size:cpu.fpuSize,
      status:cpu.fpuStatusWord, xmm:[...cpu.xmm], mmx:[...cpu.mmx], memory:digest(cpu.mem), frame:digest(surface.buffer32)};
    return {state,ms,iterations:emu.wasmLoopIterations,blocks:emu.wasmBlockRuns,ir:emu.wasmIrInstructions};
  } finally {
    Date.now = realNow;
    emu.stop();
  }
}

console.log("Median of",repeats,"runs per backend, JS vs auto");
let count = 0;
for (const file of demos) {
  const name = file.path.split("/").pop();
  if (selected.size && !selected.has(name)) continue;
  try {
    const reference = [], automatic = [], counters = [];
    for (let i=0;i<repeats;i++) {
      let auto;
      if (i%2) auto = run(file,"auto");
      const js = run(file,"js");
      if (!(i%2)) auto = run(file,"auto");
      assert.deepEqual(auto.state,js.state);
      reference.push(js.ms);
      automatic.push(auto.ms);
      const compiled = auto.iterations > 0 || auto.blocks > 0;
      counters.push({iterations:auto.iterations, blocks:auto.blocks, ir:auto.ir, compiled});
      assert(!requireWasm || compiled, `Auto run ${i+1} did not execute compiled WASM`);
      assert(!requireIR || auto.ir>0, `Auto run ${i+1} did not execute generic x86 IR`);
    }
    const a = median(reference), b = median(automatic);
    const compiled = counters.filter(sample => sample.compiled).length;
    console.log(name, a.toFixed(1), b.toFixed(1), "ms", (a/b).toFixed(2)+"x",
      `WASM ran in ${compiled}/${repeats} samples; iterations/blocks/IR instructions per run:`,
      counters.map(sample => `${sample.iterations}/${sample.blocks}/${sample.ir}`).join(", "));
    count++;
  } catch (error) {
    console.error(name,error.message.slice(0,1200));
    process.exitCode = 1;
  }
}
assert.equal(count, selected.size || demos.length);
console.log("PASS",count,"demos with matching JS/Auto results",
  requireIR ? "and generic IR in every Auto run" :
    requireWasm ? "and compiled WASM in every Auto run" : "(Auto may use JS fallback)");
