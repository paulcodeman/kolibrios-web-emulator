const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const { Emulator, emu: { REG }, createHeadlessSurface } = loadKosRuntime();
const emu = new Emulator(createHeadlessSurface(32, 32), () => {});
const mem = new Uint8Array(0x10000);
const view = new DataView(mem.buffer);
emu.cpu = { mem, view, regs: new Uint32Array(10) };
emu.memLimit = mem.length;
emu.loadedDrivers.set("INFINITY", 7);
const ioctl = 0x100, input = 0x200, output = 0x300, result = 0x400, right = 0x404;
const write = (address, value) => view.setUint32(address, value >>> 0, true);
const read = (address) => view.getUint32(address, true);
write(output, result);
write(output + 4, right);

function call(code, values, outSize = 0) {
  for (const [i, value] of values.entries()) write(input + i * 4, value);
  [7, code, input, values.length * 4, output, outSize].forEach((value, i) => write(ioctl + i * 4, value));
  emu.repeatCurrentInstruction = false;
  emu.yieldRequested = false;
  emu.yieldDelay = 0;
  emu.writeReg(REG.EAX, 68);
  emu.writeReg(REG.ECX, ioctl);
  emu.sysControlDriver();
  return emu.readReg(REG.EAX) >>> 0;
}
const fail = 0xffffffff;
let stopped = 0;
let bytes = [];
let last;
emu.hostSession = {
  createPcmStream(buffer) {
    last = { rate: buffer.rate, frameSize: buffer.frameSize, left: buffer.left, right: buffer.right };
    return {
      write(chunk) {
        bytes.push(...chunk);
        return 160;
      },
      queuedMs: () => 10,
      stop: () => stopped++
    };
  }
};
assert.equal(call(1, [1, 0], 4), 0, "native default WaveOut buffer");
const stream = read(result);
assert.equal(call(1, [0x10000001, 0], 4), fail, "unsupported ring must not be reported as WaveOut");
assert.equal(call(3, [stream, 17]), 0, "switch to 8000 Hz stereo");
assert.equal(call(4, [stream], 4), 0);
assert.equal(read(result), 17);
assert.equal(call(12, [stream, -600, -1200]), 0);
assert.equal(call(13, [stream], 8), 0);
assert.equal(read(result) | 0, -600);
assert.equal(read(right) | 0, -1200);
assert.equal(call(9, [stream, 0xffff, 4]), fail, "do not read outside guest memory");
assert.equal(call(9, [stream, 0x1000, 3]), fail, "reject a partial PCM frame");
assert.equal(call(8, [stream, 0x1000, 0, 4]), fail, "static write is not WaveOut");
const data = Uint8Array.from({ length: 13000 }, (_, i) => (i * 13 + (i >>> 8)) & 255);
mem.set(data, 0x1000);
for (let i = 0; i < 3; i++) {
  assert.equal(call(9, [stream, 0x1000, data.length]), i < 2 ? 68 : 0);
  assert.equal(emu.repeatCurrentInstruction, i < 2);
  assert.equal(emu.yieldRequested, true);
}
assert.deepEqual(bytes, Array.from(data), "retry must submit each guest PCM byte exactly once");
assert.deepEqual(last, { rate: 8000, frameSize: 4, left: -600, right: -1200 });
assert.equal(call(17, [stream], 4), 0);
assert.equal(read(result), 65088);
assert.equal(call(5, [stream, 1]), 0);
assert.equal(stopped, 1, "reset stops queued audio");
assert.equal(call(3, [stream, 36]), 0, "switch to unsigned 8-bit mono");
assert.equal(call(9, [stream, 0x1000, 3]), 0);
assert.equal(last.frameSize, 1);
assert.equal(call(2, [stream]), 0);
assert.equal(stopped, 2, "destroy stops queued audio");
assert.equal(call(9, [stream, 0x1000, 4]), fail);

assert.equal(call(1, [0x20000001, 4], 4), 0, "static PCM still works");
const staticId = read(result);
assert.equal(call(9, [staticId, 0x1000, 4]), fail);
assert.equal(call(8, [staticId, 0x1000, 0, 4]), 0);
assert.deepEqual(emu.pcmBuffers.get(staticId).bytes, data.slice(0, 4));
assert.equal(call(2, [staticId]), 0);
console.log("INFINITY WaveOut and static PCM: PASS");
