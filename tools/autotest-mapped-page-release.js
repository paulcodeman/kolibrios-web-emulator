"use strict";

const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");

const { Emulator, createHeadlessSurface } = loadKosRuntime();
const emu = new Emulator(createHeadlessSurface(40, 40), () => {});
const image = new Uint8Array(37);
image.set(Buffer.from("MENUET01"));
const header = new DataView(image.buffer);
[1, 36, 37, 4096, 4096, 0, 0].forEach((value, i) => header.setUint32(8 + i * 4, value, true));
image[36] = 0x90;
emu.load(loadKosRuntime().parseKex(image.buffer, "mapped-page-test.kex"));
emu.setupInterpreter();
emu.heapInit();
const base = emu.heapAllocInternal(16 * 1024);
assert.ok(base);
emu.writeMemBlock(base, Uint8Array.from([0x4d, 0x5a]));
emu.writeMem32(base + 0x3c, 128);
emu.processArgs = "unrelated arguments must not be written to the PE header";
emu.writeReg(3, 26); // EBX = subfunction
emu.writeReg(1, base); // ECX = mapped allocation
emu.writeReg(2, 4096); // EDX = offset, not a string size
emu.writeReg(6, 4096); // ESI = number of bytes
emu.sysSysMisc();
assert.equal(emu.readMem32(base + 0x3c), 128);
assert.equal(emu.readMem16(base), 0x5a4d);
console.log("Autotest OK: syscall 68.26 preserves the image header.");
