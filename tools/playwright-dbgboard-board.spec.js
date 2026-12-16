const path = require("path");
const { test, expect } = require("playwright/test");

const LAUNCHER_URL = `file:///${path.resolve(__dirname, "..", "launcher.html").replace(/\\/g, "/")}`;

test.setTimeout(60000);

test("dbgboard renders messages from the debug board queue", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    window.__readDbgboardState = () => {
      const session = window.__app && window.__app.sessionManager ? window.__app.sessionManager : null;
      if (!session || !Array.isArray(session.processes)) {
        return null;
      }
      const matches = session.processes.filter((process) => (
        String(process && (process.displayPath || process.processPath || "")).toUpperCase() === "/DEVELOP/DBGBOARD" &&
        process &&
        !process.removed &&
        process.emulator &&
        process.emulator.windowDefined &&
        process.surface &&
        process.surface.buffer32 instanceof Uint32Array
      ));
      if (!matches.length) {
        return null;
      }
      const process = matches[matches.length - 1];
      const buffer = process.surface.buffer32;
      let hash = 2166136261 >>> 0;
      let nonBlack = 0;
      let total = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const pixel = buffer[i] & 0x00ffffff;
        hash ^= buffer[i] >>> 0;
        hash = Math.imul(hash, 16777619) >>> 0;
        total += 1;
        if (pixel !== 0x000000) {
          nonBlack += 1;
        }
      }
      return {
        pid: process.pid >>> 0,
        hash: `0x${hash.toString(16)}`,
        nonBlack,
        total,
        presentAt: Number(process.emulator.lastPresentAt || 0)
      };
    };
  });
  await page.goto(LAUNCHER_URL);
  await page.waitForFunction(() => !!window.__app && !!window.__app.sessionManager);
  await page.waitForFunction(() => {
    const session = window.__app && window.__app.sessionManager ? window.__app.sessionManager : null;
    return !!(
      session &&
      Array.isArray(session.processes) &&
      session.processes.some((process) => (
        String(process && (process.displayPath || process.processPath || "")).toUpperCase() === "/SYS/@TASKBAR" &&
        process &&
        process.emulator &&
        process.emulator.windowDefined &&
        !process.removed
      ))
    );
  }, null, { timeout: 20000 });

  const launch = await page.evaluate(() => {
    const session = window.__app && window.__app.sessionManager ? window.__app.sessionManager : null;
    if (!session || typeof session.launchPath !== "function") {
      return null;
    }
    const process = session.launchPath("/develop/dbgboard", { activate: true });
    if (!process) {
      return null;
    }
    window.__dbgboardPid = process.pid >>> 0;
    window.__boardFileYields = 0;
    const emulator = process.emulator;
    const requestYield = emulator.requestYield;
    emulator.requestYield = function (delay, mode, options) {
      if (mode === "host-fs") window.__boardFileYields += 1;
      return requestYield.call(this, delay, mode, options);
    };
    return { pid: process.pid >>> 0 };
  });

  expect(launch).not.toBeNull();
  expect(launch.pid).toBeGreaterThan(0);

  await page.waitForFunction(() => {
    const state = typeof window.__readDbgboardState === "function" ? window.__readDbgboardState() : null;
    if (!state) {
      return false;
    }
    window.__dbgboardVisiblePid = state.pid >>> 0;
    return true;
  }, null, { timeout: 10000 });

  const before = await page.evaluate(() => (
    typeof window.__readDbgboardState === "function" ? window.__readDbgboardState() : null
  ));

  expect(before).not.toBeNull();
  expect(before.pid).toBeGreaterThan(0);
  expect(before.nonBlack).toBeGreaterThan(12);

  await page.waitForFunction(() => window.__app.sessionManager.debugBoardState.size === 0);
  const message = Array.from({ length: 10 }, (_, i) => `BOARD TEST ${i} 0123456789\r\n`).join("");
  await page.evaluate((message) => {
    window.__boardFileYields = 0;
    window.__app.sessionManager.writeDebugBoardMessage(message);
  }, message);
  await page.waitForFunction((message) => {
    const bytes = window.__app.getFileProvider()("/tmp0/1/BOARDLOG.TXT");
    return bytes && new TextDecoder().decode(bytes).includes(message);
  }, message, { timeout: 10000 });
  expect(await page.evaluate(() => window.__boardFileYields)).toBe(0);

  await page.waitForFunction((initialHash) => {
    const state = typeof window.__readDbgboardState === "function" ? window.__readDbgboardState() : null;
    return !!state && state.hash !== initialHash;
  }, before.hash, { timeout: 8000 });

  const after = await page.evaluate(() => (
    typeof window.__readDbgboardState === "function" ? window.__readDbgboardState() : null
  ));

  expect(after).not.toBeNull();
  expect(after.pid).toBe(before.pid);
  expect(after.hash).not.toBe(before.hash);
  expect(after.nonBlack).toBeGreaterThan(12);
  expect(after.presentAt).toBeGreaterThanOrEqual(before.presentAt);

  await page.screenshot({
    path: testInfo.outputPath("dbgboard-board.png"),
    fullPage: true
  });
});

test("dbgboard redraws while its scrollbar thumb is held and dragged", async ({ page }) => {
  await page.goto(LAUNCHER_URL);
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/SYS\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined
  ), null, { timeout: 20000 });
  await page.evaluate(async () => {
    const session = window.__app.sessionManager;
    await session.launchPathAsync("/develop/dbgboard", { activate: true });
    window.__findBoard = () => session.processes.find(
      (p) => p.displayReady && !p.removed && /^Debug board/.test(p.emulator?.windowTitle || "")
    );
    window.__boardScrollbar = () => {
      const p = window.__findBoard();
      const surface = p?.surface;
      if (!surface) return null;
      const x = surface.width - 17;
      let first = -1;
      let last = -1;
      for (let y = 32; y < surface.height - 18; y++) {
        if ((surface.buffer32[y * surface.width + x] & 0xffffff) !== 0x707070) continue;
        if (first < 0) first = y;
        last = y;
      }
      if (first < 0 || last - first < 8) return null;
      const rect = p.shellEl.getBoundingClientRect();
      return { x: rect.x + x, y: rect.y + ((first + last) >> 1), first };
    };
  });
  await page.waitForFunction(() => !!window.__findBoard(), null, { timeout: 15000 });
  for (let i = 0; i < 80; i += 10) {
    await page.waitForFunction(() => window.__app.sessionManager.debugBoardState.size === 0);
    await page.evaluate((start) => {
      const message = Array.from({ length: 10 }, (_, n) =>
        `ROW-${String(start + n).padStart(3, "0")} abcdefghijklmnopqrstuvwxyz\r\n`
      ).join("");
      window.__app.sessionManager.writeDebugBoardMessage(message);
    }, i);
  }
  await page.waitForFunction(() => window.__app.sessionManager.debugBoardState.size === 0);
  await page.waitForFunction(() => window.__boardScrollbar()?.first > 100);
  const thumb = await page.evaluate(() => window.__boardScrollbar());
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  for (const distance of [35, 70]) {
    const first = await page.evaluate(() => window.__boardScrollbar().first);
    await page.mouse.move(thumb.x, thumb.y - distance);
    await page.waitForFunction(
      (first) => window.__boardScrollbar()?.first < first - 10,
      first,
      { timeout: 3000 }
    );
  }
  await page.mouse.up();
  const afterDrag = await page.evaluate(() => window.__boardScrollbar().first);
  await page.mouse.move(thumb.x - 100, thumb.y);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(
    (first) => window.__boardScrollbar()?.first !== first,
    afterDrag,
    { timeout: 3000 }
  );
});
