"use strict";

const assert = require("node:assert/strict");
const { HeadlessUiHarness, loadKosRuntime } = require("./ui-harness");

const { Emulator, createHeadlessSurface } = loadKosRuntime();
const REG = { EAX: 0, EDX: 2, EBX: 3 };
let clockMs = 0;

class ClockedEmulator extends Emulator {
  getWallClockMs() { return clockMs; }
}

class ClockedSession extends HeadlessUiHarness {
  getWallClockMs() { return clockMs; }
}

function createEmulator(session = null) {
  const emulator = new ClockedEmulator(createHeadlessSurface(8, 8), () => {});
  emulator.cpu = { regs: new Uint32Array(10) };
  emulator.hostSession = session;
  return emulator;
}

function readCounter(emulator, sub) {
  emulator.writeReg(REG.EAX, 26);
  emulator.writeReg(REG.EBX, sub);
  emulator.handleSyscall();
  const low = emulator.readReg(REG.EAX) >>> 0;
  if (sub === 9) return low;
  return (BigInt(emulator.readReg(REG.EDX) >>> 0) << 32n) | BigInt(low);
}

function check(emulator, ms, label) {
  assert.equal(readCounter(emulator, 9), Math.floor(ms / 10) >>> 0, label + ": centiseconds");
  assert.equal(readCounter(emulator, 10), BigInt(ms) * 1000000n, label + ": nanoseconds");
}

const standalone = createEmulator();
const session = new ClockedSession();
try {
  const early = createEmulator(session);
  clockMs = 5000000;
  check(standalone, clockMs, "standalone first call");
  check(early, clockMs, "early session program");
  const late = createEmulator(session);
  check(late, clockMs, "late program sees same session uptime");
  clockMs += 1;
  check(late, clockMs, "one millisecond later");

  for (const boundary of [2 ** 32, (2 ** 32) * 10]) {
    for (const delta of [-1, 0, 1, 10]) {
      clockMs = boundary + delta;
      check(early, clockMs, "session at " + clockMs + " ms");
      check(standalone, clockMs, "standalone at " + clockMs + " ms");
    }
  }

  session.rebootSession(3);
  const restarted = createEmulator(session);
  check(restarted, 0, "fresh boot");
  clockMs += 1234;
  check(restarted, 1234, "fresh boot plus 1234 ms");
} finally {
  session.close();
}

console.log("Autotest OK: session uptime, reboot, centisecond and nanosecond rollover boundaries.");
