const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const { Emulator, createHeadlessSurface } = loadKosRuntime();

const emu = new Emulator(createHeadlessSurface(8, 8), () => {});
emu.cpu = { regs: new Uint32Array(10) };
emu.writeReg(3, 0); // EBX, centiseconds
emu.sysSleep();
assert.equal(emu.yieldRequested, false, "zero is a no-op");
emu.writeReg(3, 250);
emu.sysSleep();
assert.equal(emu.yieldDelay, 2500, "syscall 5 must not cut a 2.5s guest delay to 1s");
assert.equal(emu.yieldMode, "sleep");

let clock = 0, pending, resumes = 0;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
try {
  globalThis.setTimeout = (run, ms) => {
    pending = { run, ms };
    return pending;
  };
  globalThis.clearTimeout = token => {
    assert.equal(token, pending);
    pending = null;
  };
  emu.getWallClockMs = () => clock;
  emu.step = () => { resumes++; };
  emu.running = true;
  const max = 0x7fffffff;
  emu.scheduleStep(max + 500);
  assert.equal(pending.ms, max);
  clock += max;
  pending.run();
  assert.equal(resumes, 0);
  assert.equal(pending.ms, 500);
  emu.wakeExecution(false);
  assert.equal(pending.ms, 500, "input must not interrupt a sleeping thread");
  clock += 500;
  pending.run();
  assert.equal(resumes, 1);
  emu.scheduleStep(max + 500);
  emu.cancelScheduledStep();
  assert.equal(pending, null);
} finally {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
}
console.log("Autotest OK: syscall 5 honors centiseconds and long timers are cancellable.");
