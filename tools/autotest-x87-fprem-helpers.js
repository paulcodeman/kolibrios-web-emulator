const { loadKosRuntime } = require("./ui-harness");

const { Emulator, createHeadlessSurface } = loadKosRuntime();

const REG_EIP = 8;
const REG_ESP = 4;
const REG_EFLAGS = 9;

function assertClose(actual, expected, label) {
  const diff = Math.abs(actual - expected);
  if (!(diff <= 1e-9)) {
    throw new Error(`${label}: expected ${expected}, got ${actual}`);
  }
}

function createBareEmulator(cpuBackend) {
  const surface = createHeadlessSurface(8, 8);
  const emulator = new Emulator(surface, () => {}, { cpuBackend });
  const mem = new Uint8Array(0x1000);
  const regs = new Uint32Array(10);
  regs[REG_ESP] = 0x1000;
  regs[REG_EFLAGS] = 0x202;
  emulator.running = true;
  emulator.cpu = {
    mem,
    view: new DataView(mem.buffer),
    regs,
    fpu: new Float64Array(8),
    fpuSize: 0,
    fpuStatusWord: 0,
    mmx: new Uint32Array(16),
    xmm: new Uint32Array(32),
    xmmF: new Float32Array(new ArrayBuffer(32 * 4)),
    memFaultLogged: false
  };
  if (emulator.ensureCpuBackendReady() !== cpuBackend) {
    throw new Error(`Required backend unavailable: ${cpuBackend}`);
  }
  return emulator;
}

try {
  const failures = [];
  for (const cpuBackend of ["js", "wasm"]) {
    for (const [name, opcode, expected, size, st0, st1] of [
      ["FPREM", 0xf8, 3, 2, 11, 4],
      ["FPREM1", 0xf5, -1, 2, 11, 4],
      ["FPREM1 tie at 2.5", 0xf5, 2, 2, 10, 4],
      ["FPREM1 tie at -3.5", 0xf5, 2, 2, -14, 4],
      ["FPREM1 large non-tie", 0xf5, -1, 2, 1000000003, 4],
      ["FPREM1 negative large non-tie", 0xf5, 1, 2, -1000000003, 4],
      ["FPREM1 just above 2.5", 0xf5, -2 + 2 ** -49, 2, 10 + 2 ** -49, 4],
      ["FPREM1 just above -3.5", 0xf5, -2 + 2 ** -49, 2, -14 + 2 ** -49, 4],
      ["FYL2XP1", 0xf9, 8 * Math.log2(1.25), 1, 0.25, 8]
    ]) {
      try {
        const emulator = createBareEmulator(cpuBackend);
        emulator.writeMem8(0, 0xd9);
        emulator.writeMem8(1, opcode);
        emulator.writeReg(REG_EIP, 0);
        emulator.fpuPush(st1);
        emulator.fpuPush(st0);
        if (!emulator.executeBasicInstruction(0)) {
          throw new Error("instruction was not handled");
        }
        assertClose(emulator.fpuPeek(), expected, "ST0");
        assertClose(emulator.cpu.fpuSize, size, "stack depth");
        if (size === 2) {
          assertClose(emulator.fpuGet(1), st1, "ST1");
        }
        console.log(`${cpuBackend}: ${name} = ${emulator.fpuPeek()}, stack size ${size}`);
      } catch (error) {
        failures.push(`${cpuBackend} ${name}: ${error}`);
      }
    }
  }
  if (failures.length) {
    throw new Error(failures.join("\n"));
  }

  console.log("Autotest OK: x87 D9 F5/F8/F9 on JS and WASM helper backends.");
} catch (err) {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(2);
}
