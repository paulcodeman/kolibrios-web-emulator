const path = require("node:path");
const { test, expect } = require("playwright/test");
const LAUNCHER_URL = `file:///${path.resolve(__dirname, "..", "launcher.html").replace(/\\/g, "/")}`;

test.setTimeout(60000);

test("MIDAMP forwards consecutive notes from the bundled MIDI to Web Audio", async ({ page }) => {
  await page.addInitScript(() => {
    window.__midiTones = [];
    const frequencies = new WeakSet();
    const createOscillator = AudioContext.prototype.createOscillator;
    const setValueAtTime = AudioParam.prototype.setValueAtTime;
    AudioContext.prototype.createOscillator = function (...args) {
      const node = createOscillator.apply(this, args);
      frequencies.add(node.frequency);
      return node;
    };
    AudioParam.prototype.setValueAtTime = function (frequency, time) {
      if (frequencies.has(this)) window.__midiTones.push(Math.round(frequency));
      return setValueAtTime.call(this, frequency, time);
    };
  });

  await page.goto(LAUNCHER_URL);
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/SYS\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined
  ), null, { timeout: 20000 });
  await page.evaluate(async () => {
    const session = window.__app.sessionManager;
    const probe = window.__midampProbe = { accepted: [], rejected: [] };
    const play = session.playSpeakerSequence;
    session.playSpeakerSequence = function (request) {
      const result = play.call(this, request);
      if (/\/midamp$/i.test(request.processPath)) {
        const tones = request.items.filter((item) => item.kind === "tone" && item.durationMs > 0);
        probe[result === 0 ? "accepted" : "rejected"].push(...tones.map((item) => Math.round(item.frequencyHz)));
      }
      return result;
    };
    window.__midamp = await session.launchPathAsync("/media/midamp", {
      activate: true,
      processArgs: "/sys/KUZKINA.MID"
    });
  });
  await page.waitForFunction(() => window.__midamp?.displayReady);
  const position = await page.evaluate(() => {
    const { x, y } = window.__midamp.shellEl.getBoundingClientRect();
    return { x: x + 48, y: y + 50 };
  });
  await page.mouse.click(position.x, position.y);
  await page.waitForFunction(() => window.__midampProbe.accepted.length +
    window.__midampProbe.rejected.length >= 12, null, { timeout: 20000 });

  const playback = await page.evaluate(() => ({
    ...window.__midampProbe,
    audio: window.__midiTones
  }));
  expect(playback.rejected).toEqual([]);
  // The guest uses its selected pitch setting. Compare the Web Audio
  // sequence with the frequencies requested by the unmodified player.
  expect(playback.accepted.slice(0, 5)).toEqual([784, 1047, 784, 881, 989]);
  expect(playback.audio.slice(-playback.accepted.length)).toEqual(playback.accepted);
});
