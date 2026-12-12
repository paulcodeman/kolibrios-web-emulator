const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/session-manager.js");
require("../assets_kolibrios/builtin-root-data.js");

// Use the browser mixer, substituting only the Web Audio device.
const sources = [];
const context = {
  currentTime: 0,
  createGain: () => ({ gain: {}, connect() {} }),
  createBuffer(channels, frames, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(frames));
    return { sampleRate, getChannelData: ch => data[ch] };
  },
  createBufferSource() {
    const source = {
      connect() {},
      start(time, offset) { this.offset = offset; },
      stop() { this.stopped = true; },
      disconnect() { this.disconnected = true; }
    };
    sources.push(source);
    return source;
  }
};
const emu = new runtime.Emulator(runtime.createHeadlessSurface(32,32), () => {});
const mem = new Uint8Array(0x10000);
const regs = new Uint32Array(10);
emu.cpu = { mem, regs, view: new DataView(mem.buffer) };
emu.hostSession = {
  loadSystemDriver: () => 37,
  ensureSpeakerAudioOutput: () => ({context}),
  playPcmBuffer: runtime.ui.SessionManager.prototype.playPcmBuffer
};
function syscall(sub, ptr) {
  regs[0] = 68;
  regs[3] = sub;
  regs[1] = ptr;
  emu.handleSyscall();
  return regs[0] | 0;
}
mem.set(Buffer.from("INFINITY\0"),0x400);
const driver = syscall(16,0x400);
assert.equal(driver,37);
const request = new Uint32Array(mem.buffer,0x100,6);
const input = new Uint32Array(mem.buffer,0x200,4);
const out = new Uint32Array(mem.buffer,0x300,2);
out[0] = 0x304;
function ioctl(code, args, expected = 0) {
  input.set(args);
  request.set([driver,code,0x200,args.length*4,0x300,4]);
  assert.equal(syscall(17,0x100),expected,"IOCTL "+code);
  return out[1];
}
assert.equal(ioctl(0,[]),0x01000101);
ioctl(1,[0x2000000a,0xffffffff],-1);
const music = ioctl(1,[0x2000000a,8]);
assert.equal(ioctl(4,[music]),10);
assert.equal(ioctl(16,[music]),8);
ioctl(8,[music,mem.length-1,0,8],-1);
mem.set([0,128,0,0,0,64,255,127],0x500);
ioctl(8,[music,0x500,0,8]);
mem.fill(0,0x500,0x508);
ioctl(10,[music,0]);
const decoded = sources[0].buffer;
assert.equal(decoded.sampleRate,22050);
assert.deepEqual([...decoded.getChannelData(0)],[-1,0,0.5,32767/32768]);
context.currentTime = 2.5/22050;
assert.equal(ioctl(7,[music]),4);
ioctl(11,[music]);
assert(sources[0].stopped && sources[0].disconnected);
ioctl(10,[music,0]);
assert.equal(sources[1].offset,2/22050);
assert.equal(sources[1].buffer,decoded);
const effect = ioctl(1,[0x20000013,4]);
mem.set([0,128,192,64],0x500);
ioctl(8,[effect,0x500,0,4]);
ioctl(10,[effect,0]);
assert(!sources[1].stopped);
assert.deepEqual([...sources[2].buffer.getChannelData(0)],[-1,0.5]);
assert.deepEqual([...sources[2].buffer.getChannelData(1)],[0,-0.5]);
sources[2].onended();
assert(sources[2].disconnected);
ioctl(2,[effect]);
ioctl(10,[effect,0],-1);
ioctl(5,[music,1]);
assert(sources[1].stopped);
ioctl(6,[music,2]);
ioctl(10,[music,0]);
assert.deepEqual([...sources[3].buffer.getChannelData(0)],[0,0,0,0]);
emu.stop();
assert(sources[3].stopped);
assert.equal(emu.pcmBuffers.size,0);
console.log("PASS INFINITY static PCM, driver lookup, decoding, mixing, seek, reset and process cleanup");
