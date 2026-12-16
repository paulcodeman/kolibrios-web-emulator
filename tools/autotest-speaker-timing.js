"use strict";

const assert = require("node:assert/strict");
const { loadKosRuntime } = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/session.js");
require("../src/ui/session-manager.js");

const manager = Object.create(runtime.ui.SessionManager.prototype);
let now = 100;
const oscillatorLog = [];
const context = {
  state: "running",
  get currentTime() { return now / 1000; },
  createOscillator() {
    const node = {
      frequency: { setValueAtTime() {} },
      connect() {},
      disconnect() { this.disconnected = true; },
      start(time) { this.startedAt = time; },
      stop(time) { this.stops.push(time); },
      stops: []
    };
    oscillatorLog.push(node);
    return node;
  },
  createGain() {
    return {
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {} },
      connect() {},
      disconnect() {}
    };
  }
};
Object.assign(manager, {
  getSpeakerClockMs: () => now,
  ensureSpeakerAudioOutput: () => ({ context, output: {} }),
  speakerAudioPlaybacks: new Set(),
  speakerAudioContext: context,
  speakerPlayback: null,
  speakerPlaybackSerial: 0,
  speakerPlayCount: 0
});
const play = (ownerPid, durationMs, frequencyHz) => manager.playSpeakerSequence({
  ownerPid,
  totalDurationMs: durationMs,
  items: [{ kind: frequencyHz ? "tone" : "rest", durationMs, frequencyHz }]
});
try {
  assert.equal(play(1, 100, 440), 0);
  assert.equal(manager.getSpeakerPlaybackInfo().busy, true);
  now = 199.9;
  assert.equal(play(1, 80, 660), 55, "physical speaker is busy before its deadline");
  // No timeout or audio callback has run yet.
  now = 200;
  assert.equal(play(1, 80, 660), 0, "a late browser callback cannot reject the next note");
  assert.equal(oscillatorLog.length, 2);
  assert(oscillatorLog[0].stops[0] <= oscillatorLog[1].startedAt, "speaker must not overlap notes");
  assert.equal(oscillatorLog[0].disconnected, undefined, "accepting a new note cannot clip the old tail");
  oscillatorLog[0].onended();
  assert.equal(oscillatorLog[0].disconnected, true);
  assert.equal(manager.getSpeakerPlaybackInfo().busy, true, "old onended cannot unlock the new note");
  assert.equal(manager.stopSpeakerPlayback(2), false, "other owners cannot stop an existing sequence");

  now = 280;
  assert.equal(play(2, 10, 0), 0);
  now = 289;
  assert.equal(play(2, 50, 440), 55, "a rest is a busy interval too");
  now = 290;
  assert.equal(play(2, 50, 440), 0);
  assert.equal(manager.stopSpeakerPlayback(1), true, "an owner's queued audio tail is cancellable");
  assert.equal(oscillatorLog[1].stops.at(-1), undefined);
  assert.equal(manager.getSpeakerPlaybackInfo().current.ownerPid, 2);
  manager.setSpeakerDisabled(true);
  assert.equal(oscillatorLog[2].stops.at(-1), undefined);
  assert.equal(manager.getSpeakerPlaybackInfo().busy, false);
  assert.equal(manager.speakerAudioPlaybacks.size, 0);
  assert.equal(play(2, 50, 520), 55);
} finally {
  manager.stopSpeakerPlayback();
}
console.log("PASS speaker deadline, nonoverlapping Web Audio, late callbacks and cancel");
