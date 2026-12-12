"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const runtime = require("./ui-harness").loadKosRuntime();
require("../assets_kolibrios/builtin-root-data.js");
const file = runtime.assets.builtinKolibriRoot.files.find(f => f.path === "/GAMES/PONG3");

function create(cpuBackend) {
  const image = runtime.parseKex(Uint8Array.from(Buffer.from(file.base64,"base64")).buffer,"PONG3");
  const emu = new runtime.Emulator(runtime.createHeadlessSurface(800,600), () => {}, {cpuBackend});
  emu.scheduleStep = () => {};
  emu.load(image);
  emu.run();
  return emu;
}

function checkWordOps(mode) {
  const e = create(mode);
  const {mem,regs,view} = e.cpu;
  let base = 0x10000;
  const operand = 0x20000;
  try {
    // Test both ModR/M directions, unaligned memory and AX immediates.
    for (const [opcode, left, right, expected, carry] of [
      [0x11, 0xffff, 0, 0, 1],
      [0x11, 0x9089, 0x4321, 0xd3ab, 0],
      [0x19, 0, 0, 0xffff, 1],
      [0x19, 5, 3, 1, 0]
    ]) {
      for (const [code, dst] of [
        [[opcode, 0xf0], "ax"], // ax, si
        [[opcode+2, 0xc6], "ax"], // ax, si
        [[opcode, 0x73, 1], "mem"], // [ebx+1], si
        [[opcode+2, 0x43, 1], "ax"], // ax, [ebx+1]
        [[opcode+4, right & 255, right >>> 8], "ax"]
      ]) {
        mem.set([0x66, ...code], base);
        regs[0] = 0x12340000 | left;
        regs[3] = operand;
        regs[6] = 0x1ff0000 | right;
        regs[8] = base;
        regs[9] = 0x203;
        view.setUint32(operand+1, 0xabcd0000 | (dst === "mem" ? left : right), true);
        assert(e.executeBasicInstruction(base));
        assert.equal(regs[8], base+1+code.length);
        assert.equal(regs[9] & 1, carry);
        assert.equal(regs[0], 0x12340000 + (dst === "mem" ? left : expected));
        assert.equal(view.getUint32(operand+1,true), 0xabcd0000 + (dst === "mem" ? expected : right));
        base += code.length+1;
      }
    }
  } finally { e.stop(); }
}

function checkGame(mode) {
  const e = create(mode);
  // Unicorn x86-32, bundled binary from entry, no input. Hash the packed
  // coordinates of every 15x15 ball blit (little-endian EDX) across six goals.
  const positions = Buffer.alloc(1500*4);
  let frames = 0;
  const draw = e.drawImageFromMemory;
  e.drawImageFromMemory = function(ptr, size, pos, ...rest) {
    if (size === ((15 << 16) | 15)) positions.writeUInt32LE(pos >>> 0, 4*frames++);
    return draw.call(this,ptr,size,pos,...rest);
  };
  try {
    for (let i=0; i<1600 && frames<1500; i++) {
      e.step();
      assert(e.running);
    }
    assert.equal(frames,1500);
    assert.equal(createHash("sha256").update(positions).digest("hex"),
      "26a071988089819149969280e05ed80b79d2125b675afce8e1689164d66e2c8f");
  } finally { e.stop(); }
}

for (const mode of ["js","auto"]) {
  checkWordOps(mode);
  checkGame(mode);
  console.log("PASS",mode,"16-bit ADC/SBB and 1500 PONG3 positions vs x86");
}
