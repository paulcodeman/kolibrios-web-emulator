"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { loadKosRuntime, readTargetImage } = require("./ui-harness");
const { Emulator, createHeadlessSurface } = loadKosRuntime();
const image = readTargetImage(path.join(__dirname, "..", "temp_plasma.kex"));
const start = 0x1850;
const input = 0x4801, rhs = 0x4901, output = 0x5203;
const addr = n => [n & 255, (n >>> 8) & 255, 0, 0];

function setup(backend, ops, branch) {
  const emu = new Emulator(createHeadlessSurface(64, 64), () => {}, { cpuBackend: backend });
  emu.scheduleStep = () => {};
  emu.load(image);
  emu.run();
  const cpu = emu.cpu;
  cpu.regs.set([0,256,0,256,0x3500,0,input,output,start,0x202]);
  let end = start;
  const entries = ops.map(op => {
    const at = end;
    cpu.mem.set(op, at);
    end += op.length;
    return { addr: at, next: end };
  });
  if (branch != null) cpu.mem.set([branch, (start - end - 2) & 255, 0xeb, 0xfe], end);
  emu._perfCalibrated = true;
  return { emu, cpu, end, entries };
}

function checkFloat(actual, expected) {
  if (Number.isNaN(expected)) assert(Number.isNaN(actual), "expected NaN, got " + actual);
  else assert(Object.is(actual, expected), "IEEE-754 value or zero sign changed");
}

function interpret(emu, count) {
  for (let i = 0; i < count; i++) assert(emu.executeBasicInstruction(emu.cpu.regs[8]));
}

for (const wide of [false, true]) {
  const op = wide ? 0xdd : 0xd9;
  for (const inputAt of [input, input - 1]) for (const value of [-0, 0, NaN, Infinity, -Infinity, -1.25, wide ? -Number.MIN_VALUE : -(2 ** -149)]) {
    const ops = [[0xdb, 0xe3], [op, 5, ...addr(inputAt)], [op, 0x1d, ...addr(output)]];
    for (const mode of ["decoder", "batch", "cached"]) {
      const { emu, cpu, entries } = setup(mode === "decoder" ? "js" : "auto", ops);
      const put = wide ? "setFloat64" : "setFloat32", get = wide ? "getFloat64" : "getFloat32";
      cpu.view[put](inputAt, value, true);
      if (mode === "decoder") interpret(emu, ops.length);
      else assert.equal(emu.executeFloatRun(mode === "cached" ? entries : null, 0, ops.length, start), ops.length);
      checkFloat(cpu.view[get](output, true), value);
      assert.equal(cpu.fpuSize, 0);
      emu.stop();
    }
  }
}

// The simple loop's cos(NaN) must stay NaN, not cos(+0)=1. This
// project's FISTP fallback stores zero for nonfinite input.
{
  const ops = [[0xd9,5,...addr(input)], [0xd9,0xff], [0xdf,0x1d,...addr(output)], [0x49]];
  for (const value of [NaN, 0]) {
    const { emu, cpu } = setup("auto", ops, 0x75);
    cpu.view.setFloat32(input, value, true);
    emu.maxInstructions = emu.backgroundMaxInstructions = 256 * 5;
    emu.step();
    assert(emu.wasmLoopIterations > 0, "simple x87 loop did not run in WASM");
    assert.equal(cpu.view.getUint16(output, true), Number.isNaN(value) ? 0 : 1);
    emu.stop();
  }
}

function runCompiled(ops, branch, budget, init, verify) {
  const ref = setup("js", ops, branch);
  const compiled = setup("auto", ops, branch);
  for (const {cpu} of [ref, compiled]) init(cpu);
  const {emu, end, entries} = compiled;
  // Skip profiler warm-up, not compilation or execution. This is the
  // same compiler and bound WASM entrypoint the production runtime uses.
  const block = { integerWarmup: 1, entries };
  emu.basicBlockCache.set(start, block);
  emu.noteIntegerBackEdge(start, end);
  assert.equal(typeof block.wasmLoop, "function", "x87 loop did not compile");
  const count = block.wasmLoop(budget);
  assert.equal(count, 256 * (ops.length + 1));
  assert.equal(emu.wasmLoopIterations, 256, "no interpreted iterations");
  interpret(ref.emu, count);
  for (const { cpu, emu } of [ref, compiled]) {
    assert.equal(cpu.regs[8], end + 2);
    verify(cpu, emu);
    emu.stop();
  }
}

// The stream tier carries two live x87 slots through LOOP.
for (const value of [-0, NaN]) {
  runCompiled([[0xd8,0xc0]], 0xe2, 512, cpu => {
    cpu.fpuSize = 2;
    cpu.fpu[0] = value;
    cpu.fpu[1] = 1;
  }, cpu => {
    checkFloat(cpu.fpu[0], value);
    assert.equal(cpu.fpu[1], 1);
    assert.equal(cpu.fpuSize, 2);
  });
}

// The region tier loads, compares and stores without returning to JS.
// NaN in either operand sets C0, C2 and C3 (unordered).
for (const [left, right, condition] of [[-0,1,0x0100], [NaN,1,0x4500], [1,NaN,0x4500], [1,1,0x4000]]) {
  const ops = [[0xd9,6], [0xd8,0x15,...addr(rhs)], [0xd9,0x1f], [0x40], [0x39,0xd8]];
  runCompiled(ops, 0x75, 8192, cpu => {
    cpu.view.setFloat32(input, left, true);
    cpu.view.setFloat32(rhs, right, true);
  }, cpu => {
    checkFloat(cpu.view.getFloat32(output, true), left);
    assert.equal(cpu.fpuStatusWord & 0x4500, condition);
    assert.equal(cpu.fpuSize, 0);
  });
}

// FSINCOS retrieves two f64 results via the separate WASM helper.
{
  const { emu } = setup("auto", [[0xd9,0xfb]]);
  const backend = emu.cpuWasmHelperBackend;
  assert.equal(typeof backend?.x87SinCos, "function");
  const zero = backend.x87SinCos(-0), nan = backend.x87SinCos(NaN);
  checkFloat(zero.sin, -0);
  checkFloat(zero.cos, 1);
  checkFloat(nan.sin, NaN);
  checkFloat(nan.cos, NaN);
  emu.stop();
}

console.log("PASS x87 NaN and signed zero: decoder, cached JS, WASM simple/stream/region and FSINCOS helper");
