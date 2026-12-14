"use strict";

const assert = require("node:assert/strict");
const {HeadlessUiHarness, loadKosRuntime} = require("./ui-harness");
const runtime = loadKosRuntime();
const {EAX, EBX, ECX, EDX} = runtime.emu.REG;
const bytes = Buffer.alloc(38);
bytes.write("MENUET01");
for (const [offset, value] of [[8,1],[12,36],[16,38],[20,8192],[24,4096]]) {
  bytes.writeUInt32LE(value, offset);
}
bytes.writeUInt16LE(0xfeeb,36);
const image = runtime.parseKex(Uint8Array.from(bytes).buffer,"HEAP-PROBE");

function heap(emu, sub, ecx=0, edx=0) {
  emu.writeReg(EAX,68);
  emu.writeReg(EBX,sub);
  emu.writeReg(ECX,ecx);
  emu.writeReg(EDX,edx);
  emu.handleSyscall();
  return emu.readReg(EAX);
}

for (const cpuBackend of ["js","auto"]) {
  const h=new HeadlessUiHarness({cpuBackend});
  try {
    const launch=()=>h.createProcess({
      image, fileName:"HEAP-PROBE", processPath:"/sys/HEAP-PROBE",
      pid:h.nextPid++, slot:h.nextSlot++
    }).emulator;
    const root=launch(), unrelated=launch();
    root.scheduleStep=unrelated.scheduleStep=()=>{};
    assert(root.cpu);
    const rootBuffer=heap(root,12,4096);
    assert(rootBuffer>0);
    root.writeMem32(rootBuffer,0x76543210);
    const id=root.createHostThread(36,3072);
    const worker=h.processByPid.get(id)?.emulator;
    assert(worker);
    worker.scheduleStep=()=>{};
    assert.strictEqual(worker.cpu.mem,root.cpu.mem);
    assert.strictEqual(worker.heapState,root.heapState);
    const workerBuffer=heap(worker,12,4096);
    assert(workerBuffer>=rootBuffer+4096);
    assert.equal(worker.readMem32(rootBuffer),0x76543210);
    worker.writeMem32(workerBuffer,0x13572468);
    assert.equal(root.readMem32(workerBuffer),0x13572468);
    assert.equal(heap(worker,13,rootBuffer),1);
    assert.equal(heap(root,12,4096),rootBuffer);
    assert.equal(root.readMem32(rootBuffer),0);
    const before=root.cpu.mem;
    const growBy=before.length;
    const growth=heap(worker,12,growBy);
    assert(growth>0);
    assert.notStrictEqual(root.cpu.mem,before);
    assert.strictEqual(root.cpu.mem,worker.cpu.mem);
    assert.equal(root.memLimit,worker.memLimit);
    assert.notStrictEqual(unrelated.cpu.mem,root.cpu.mem);
    assert.equal(root.readMem32(workerBuffer),0x13572468);
    worker.writeMem32(growth+growBy-4,0x76543210);
    assert.equal(root.readMem32(growth+growBy-4),0x76543210);
    assert.equal(heap(root,13,workerBuffer),1);
    const group=root.addressSpaceMembers;
    worker.stop();
    assert(!group.has(worker));
    assert(group.has(root));
    assert.equal(heap(root,13,growth),1);
    console.log("PASS",cpuBackend,"shared heap, cross-thread free and memory growth");
  } finally { h.close(); }
}
