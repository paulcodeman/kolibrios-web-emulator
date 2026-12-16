const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { test, expect } = require("playwright/test");

const launcherUrl = pathToFileURL(path.resolve(__dirname, "../launcher.html")).href;
test.setTimeout(60000);

test("Pixie plays bundled Sine.mp3 through the guest WaveOut driver", async ({ page }) => {
  await page.addInitScript(() => {
    window.pcm = [];
    const createBufferSource = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function () {
      const node = createBufferSource.call(this);
      const start = node.start;
      node.start = function (when, ...args) {
        const {buffer} = this;
        const entry = {
          when, frames: buffer.length, rate: buffer.sampleRate,
          channels: buffer.numberOfChannels, duration: buffer.duration,
          peak: buffer.getChannelData(0).reduce((max, value) => Math.max(max, Math.abs(value)), 0),
          state: this.context.state, ended: false, stopped: false
        };
        window.pcm.push(entry);
        this.addEventListener("ended", () => { entry.ended = true; }, {once: true});
        const stop = this.stop;
        this.stop = function (...stopArgs) {
          entry.stopped = true;
          return stop.apply(this, stopArgs);
        };
        return start.call(this, when, ...args);
      };
      return node;
    };
  });
  const url = process.env.KOS_MP3_LAUNCHER_URL || launcherUrl;
  await page.goto(url, {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/SYS\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined
  ), null, {timeout: 20000});
  await page.evaluate(async () => {
    window.pixie = await window.__app.sessionManager.launchPathAsync("/sys/media/pixie", {
      activate: true,
      processArgs: "/sys/SINE.MP3"
    });
  });
  await page.waitForFunction(() => window.pixie?.displayReady);
  const position = await page.evaluate(() => {
    const {x, y} = window.pixie.shellEl.getBoundingClientRect();
    return {x: x + 61, y: y + 55};
  });
  await page.mouse.click(position.x, position.y);
  await page.waitForFunction(() => window.pcm.filter((entry) => entry.rate === 8000)
    .reduce((frames, entry) => frames + (entry.ended && !entry.stopped ? entry.frames : 0), 0) >= 39936,
  null, {timeout: 35000});
  const chunks = await page.evaluate(() => window.pcm.filter((entry) => entry.rate === 8000));
  expect(chunks.reduce((frames, chunk) => frames + chunk.frames, 0)).toBe(39936);
  expect(chunks.every((chunk) => chunk.channels === 2 && chunk.state === "running")).toBe(true);
  expect(Math.max(...chunks.map((chunk) => chunk.peak))).toBeGreaterThan(0.15);
  for (let i = 1; i < chunks.length; i++) {
    const prev = chunks[i - 1];
    const gap = chunks[i].when - (prev.when + prev.duration);
    expect(gap).toBeGreaterThanOrEqual(-1e-6);
    expect(gap).toBeLessThan(0.06);
  }
});
