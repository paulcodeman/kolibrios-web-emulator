"use strict";

const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const { Emulator, createHeadlessSurface } = loadKosRuntime();
const [EAX, ECX, EDX, EBX] = [0, 1, 2, 3];
const [menu, owner] = Array.from({ length: 2 }, () => {
  const emu = new Emulator(createHeadlessSurface(64, 64), () => {});
  emu.cpu = { regs: new Uint32Array(8) };
  emu.running = true;
  return emu;
});
menu.threadSlot = 5;
owner.threadSlot = 4;
let foreground = owner;
const session = {
  getActiveProcess: () => foreground && { emulator: foreground },
  getActiveThreadSlot: () => foreground?.threadSlot ?? 0
};
menu.hostSession = owner.hostSession = session;

function send(event, payload, sender = menu) {
  sender.writeReg(EBX, 1);
  sender.writeReg(ECX, event);
  sender.writeReg(EDX, payload);
  sender.sysSendWindowMessage();
  return sender.readReg(EAX) >>> 0;
}

assert.equal(send(3, 114), 0, "menu must post to its foreground owner");
assert.equal(menu.pendingButtonResult, 1);
assert.ok(owner.hasPendingButtonEvent());
assert.equal(send(3, 115), 1, "do not replace an unread button");
owner.sysGetButton();
assert.equal(owner.readReg(EAX), 114 << 8);
assert.ok(!owner.hasPendingButtonEvent());
assert.equal(send(3, 115), 0, "slot is available after the read");

for (let i = 0; i < 120; i++) assert.equal(send(2, 0x141), 0);
assert.equal(menu.keyBuffer.length, 0);
assert.equal(send(2, 0x42), 1, "native keyboard buffer holds 120 entries");
owner.sysGetKey();
assert.equal(owner.readReg(EAX), 0x41 << 8, "posted character has no scan code");
assert.equal(send(2, 0x42), 0);
assert.equal(send(9, 0), 1);

foreground = null;
assert.equal(send(3, 116), 1, "do not deliver when no process is active");
foreground = owner;
owner.running = false;
assert.equal(send(3, 116), 1, "do not deliver to a stopped process");
foreground = menu;
assert.equal(send(3, 116), 0, "foreground processes can still post to themselves");
console.log("PASS SF72 foreground window messages and native buffer limits");
