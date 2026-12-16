"use strict";

const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/session.js");
require("../src/ui/session-manager.js");

function makeWindow(slot, x, y, overrides = {}) {
  const events = [];
  return {
    pid: slot, slot, threadGroupId: slot, actualX: x, actualY: y, windowWidth: 40,
    displayReady: true, active: false, removed: false,
    getVisibleHeight: () => 40,
    destroy() { this.removed = true; },
    emulator: {
      running: true,
      eventMask: 1,
      queueEvent(event) { events.push(event); },
      wakeExecution() { events.push("wake"); }
    },
    events, ...overrides
  };
}

function session(windows, active) {
  const manager = Object.create(runtime.ui.SessionManager.prototype);
  Object.assign(manager, {
    processes: windows.slice(),
    activeProcess: active,
    desktopSurface: { width: 140, height: 100 },
    processBySlot: new Map(windows.map((p) => [p.slot, p])),
    processByPid: new Map(windows.map((p) => [p.pid, p])),
    queueSiblingRedraw() {},
    queueDesktopRedrawEvent() { this.desktopNotified = true; },
    stopSpeakerPlayback() {},
    onProcessVisualStateChanged() {},
    getVisibleWindowStack() { return this.processes.filter((p) => !p.minimized); },
    setActiveProcess(p) { this.activeProcess = p; p.active = true; }
  });
  return manager;
}

{
  const popup = makeWindow(1, 50, 20, { active: true });
  const receiver = makeWindow(2, 0, 0);
  const partlyCovered = makeWindow(3, 89, 59);
  const unrelated = makeWindow(4, 90, 60);
  const parked = makeWindow(5, 65, 30, { minimized: true });
  const invisible = makeWindow(6, 65, 30, { displayReady: false });
  const muted = makeWindow(7, 65, 30);
  muted.emulator.eventMask = 0;
  const manager = session([popup, receiver, partlyCovered, unrelated, parked, invisible, muted], popup);
  receiver.emulator.queueEvent = (event) => {
    assert.equal(manager.activeProcess, receiver, "restore focus before sending guest redraw");
    assert(popup.removed);
    receiver.events.push(event);
  };
  manager.detachProcess(popup);
  assert.deepEqual(receiver.events,[1,"wake"],"the focused window gets a redraw even for an off-window popup");
  assert.deepEqual(partlyCovered.events,[1,"wake"],"one exposed pixel is enough");
  assert.deepEqual(unrelated.events,[]);
  assert.deepEqual(parked.events,[]);
  assert.deepEqual(invisible.events,[]);
  assert.deepEqual(muted.events,[]);
  assert(manager.desktopNotified,"desktop background exposure is still routed separately");
}

{
  const front = makeWindow(1,15,20,{active:true});
  const closing = makeWindow(2,15,20);
  const behind = makeWindow(3,20,20);
  const sibling = makeWindow(4,20,20,{threadGroupId:2});
  const manager = session([front,closing,behind,sibling],front);
  let group;
  manager.queueSiblingRedraw = (id) => { group = id; };
  manager.detachProcess(closing);
  assert.deepEqual(front.events,[],"closing a window behind the active one must not redraw the active window");
  assert.deepEqual(behind.events,[1,"wake"]);
  assert.deepEqual(sibling.events,[],"same-group redraw still comes from the existing group path");
  assert.equal(group,2);
}
console.log("PASS guest redraw on window exposure and focus restoration");
