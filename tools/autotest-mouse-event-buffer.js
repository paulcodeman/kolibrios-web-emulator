const fs = require("fs");
const path = require("path");
const { loadKosRuntime } = require("./ui-harness");

const runtime = loadKosRuntime();
const { Emulator, parseKex, createHeadlessSurface } = runtime;
require("../assets_kolibrios/builtin-root-data.js");
const imageName = process.argv[2] ? path.basename(process.argv[2]) : "BCDCLK";
const data = process.argv[2]
  ? fs.readFileSync(process.argv[2])
  : Buffer.from(runtime.assets.builtinKolibriRoot.files.find(file => file.path === "/DEMOS/BCDCLK").base64, "base64");

const REG = {
  EAX: 0,
  EBX: 3
};

const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
const image = parseKex(buffer, imageName);
const surface = createHeadlessSurface(800, 600);
const emulator = new Emulator(surface, () => {});

let activeSlot = 1;
emulator.hostSession = {
  getActiveThreadSlot() {
    return activeSlot >>> 0;
  },
  getMaxThreadSlot() {
    return Math.max(1, activeSlot >>> 0) >>> 0;
  }
};

function setReg(index, value) {
  emulator.writeReg(index, value >>> 0);
}

function getEax() {
  return emulator.readReg(REG.EAX) >>> 0;
}

function checkEvent() {
  emulator.sysCheckEvent();
  return getEax();
}

function readMouse(sub) {
  setReg(REG.EBX, sub >>> 0);
  emulator.sysMouse();
  return getEax();
}

function clearMouseState() {
  emulator.queuedEventBits = 0;
  emulator.mouseButtons = 0;
  emulator.mouseButtonsAtLastEvent = null;
  emulator.mousePollingAfterSleep = false;
  emulator.mouseEventFlags = 0;
  emulator.mouseScrollX = 0;
  emulator.mouseScrollY = 0;
  emulator.mouseInside = false;
  emulator.mouseEventBuffer.length = 0;
}

function assertEq(actual, expected, label) {
  if ((actual >>> 0) !== (expected >>> 0)) {
    throw new Error(`${label}: expected ${expected >>> 0}, got ${actual >>> 0}`);
  }
}

try {
  emulator.load(image);
  emulator.setupInterpreter();
  activeSlot = emulator.threadSlot >>> 0;

  clearMouseState();
  emulator.eventMask = 0x27;
  emulator.setMouseState(10, 10, 1, true, 1, 0, 0, 0, false, 10, 10);
  emulator.setMouseState(30, 10, 1, true, 0, 0, 0, 0, true, 30, 10);
  emulator.setMouseState(30, 10, 0, true, 0, 1, 0, 0, false, 30, 10);

  assertEq(checkEvent(), 6, "mouse press should be reported first");
  assertEq(readMouse(1), ((10 << 16) | 10) >>> 0, "first mouse position should preserve the press point");
  assertEq(readMouse(2), 1, "first mouse state should keep left button pressed");
  assertEq(readMouse(3), 0x00000101, "first mouse state should expose left press flags");
  assertEq(readMouse(3), 0x00000101, "inspecting a press twice must not consume it");
  assertEq(readMouse(2), 1, "extended reads should leave the held button unchanged");

  assertEq(checkEvent(), 6, "mouse move should stay queued after press");
  assertEq(readMouse(1), ((30 << 16) | 10) >>> 0, "second mouse position should preserve the move point");
  assertEq(readMouse(2), 1, "second mouse state should keep left button pressed");
  assertEq(readMouse(3), 0x00000001, "second mouse state should expose move with held button");

  assertEq(checkEvent(), 6, "mouse release should stay queued after move");
  assertEq(readMouse(1), ((30 << 16) | 10) >>> 0, "third mouse position should preserve the release point");
  assertEq(readMouse(2), 0, "third mouse state should release the left button");
  assertEq(readMouse(3), 0x00010000, "third mouse state should expose left release flags");
  assertEq(readMouse(3), 0x00010000, "inspecting a release twice must not consume it");

  assertEq(checkEvent(), 0, "mouse queue should drain after buffered sequence");
  clearMouseState();
  emulator.eventMask = 0x07;
  emulator.setMouseState(30, 10, 1, true, 1, 0, 0, 0, false, 30, 10);
  assertEq(readMouse(3), 0x00000101, "first poll should return the press packet");
  assertEq(readMouse(3), 0x00000101, "polling without an event must not consume the packet");
  emulator.setMouseState(40, 10, 1, true, 0, 0, 0, 0, true, 40, 10);
  assertEq(readMouse(3), 1, "new movement replaces the old press flag even without notification");
  emulator.setMouseState(40, 10, 0, true, 0, 1, 0, 0, false, 40, 10);
  assertEq(readMouse(3), 0x00010000, "a release replaces the previous held packet");
  assertEq(checkEvent(), 0, "masked mouse packets must not create guest events");

  // Legacy guests may wait for a button change after a hover notification.
  // A full browser click can arrive during the same delay between polls.
  clearMouseState();
  emulator.eventMask = 0x27;
  emulator.setMouseState(56, 70, 0, true, 0, 0, 0, 0, true, 56, 70);
  assertEq(checkEvent(), 6, "hover still notifies the guest");
  assertEq(readMouse(2), 0, "last processed packet is a hover");
  setReg(REG.EBX, 3);
  emulator.sysSleep();
  emulator.setMouseState(56, 70, 2, true, 2, 0, 0, 0, false, 56, 70);
  emulator.setMouseState(56, 70, 0, true, 0, 2, 0, 0, false, 56, 70);
  assertEq(readMouse(2), 2, "poll allows the guest to notice a click during sleep");
  assertEq(readMouse(2), 2, "poll does not consume the pending press");
  assertEq(checkEvent(), 6, "pending press is still notified");
  assertEq(readMouse(3), 0x202, "press packet and flags remain intact");
  setReg(REG.EBX, 3);
  emulator.sysSleep();
  assertEq(readMouse(2), 0, "pending release unblocks a sleeping button poll");
  assertEq(checkEvent(), 6, "release is still notified");
  assertEq(readMouse(3), 0x20000, "release packet and flags remain intact");
  assertEq(checkEvent(), 0, "no extra mouse event was synthesized");

  console.log("Autotest OK: buffered mouse events preserve press, move, and release ordering.");
  process.exit(0);
} catch (err) {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(2);
}
