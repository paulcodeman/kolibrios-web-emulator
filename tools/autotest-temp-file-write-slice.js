"use strict";

const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/fs-root.js");

async function main() {
  const root = runtime.ui.bundledRoot.createBundledRoot({ files: [] }, { persistent: false });
  const app = new runtime.Emulator(runtime.createHeadlessSurface(8, 8), () => {});
  app.fileMutationProvider = root.mutationProvider.bind(root);
  app.waitForDeferredFile = () => false;
  const regs = new Uint32Array(10);
  app.writeReg = (reg, value) => { regs[reg] = value >>> 0; };
  const path = "/tmp0/1/test.txt";
  let currentPath = path;
  let bytes = Uint8Array.of(0x82, 0x0d, 0x0a);
  let offset = 0;
  let yields = 0;
  app.readFileApiPath = () => currentPath;
  app.readMem32 = (ptr) => ({ 0x104: offset, 0x10c: bytes.length, 0x110: 1 }[ptr] || 0);
  app.readMemBlock = () => bytes;
  app.requestYield = (delay, mode) => {
    assert.equal(delay, 0);
    assert.equal(mode, "host-fs");
    yields += 1;
  };

  app.sysFileCreate(0x100, false);
  assert.equal(regs[0], 0);
  assert.equal(yields, 1, "file creation still requests a yield");
  offset = bytes.length;
  bytes = Uint8Array.of(0x41);
  for (let i = 0; i < 128; i++, offset++) {
    app.sysFileWrite(0x100, false);
    assert.equal(regs[0], 0);
    assert.equal(regs[3], 1);
  }
  assert.equal(yields, 1, "in-memory writes do not end every CPU slice");
  assert.deepEqual(root.fileProvider(path), Uint8Array.of(0x82, 0x0d, 0x0a, ...new Uint8Array(128).fill(0x41)));

  currentPath = "/missing.txt";
  app.sysFileWrite(0x100, false);
  assert.equal(regs[0], 5);
  assert.equal(regs[3], 0);
  assert.equal(yields, 1, "failed writes still do not request a yield");

  currentPath = "/ordinary.txt";
  app.sysFileCreate(0x100, false);
  offset = 0;
  app.sysFileWrite(0x100, false);
  assert.equal(regs[0], 0);
  assert.equal(yields, 3, "writes outside temporary disks still request a yield");

  let complete;
  let writes = 0;
  app.fileMutationProviderAsync = () => {
    writes += 1;
    return new Promise((resolve) => { complete = resolve; });
  };
  app.wakeExecution = () => {};
  app.sysFileWrite(0x100, false);
  assert.equal(app.repeatCurrentInstruction, true);
  assert.equal(yields, 4);
  complete({ errorCode: 0, written: 1 });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  app.repeatCurrentInstruction = false;
  app.sysFileWrite(0x100, false);
  assert.equal(app.repeatCurrentInstruction, false);
  assert.equal(regs[0], 0);
  assert.equal(regs[3], 1);
  assert.equal(writes, 1, "async completion must not repeat the write");
  assert.equal(yields, 5, "async writes retain their existing yield");
  console.log("Autotest OK: bundled temporary file writes share a CPU slice; async and other writes preserve scheduling.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
