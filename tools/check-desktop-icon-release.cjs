"use strict";

const assert = require("node:assert/strict");
const { chromium } = require(process.env.PW || "playwright");

// Serve the repository and pass its launcher URL.
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(process.argv[2] || "http://127.0.0.1:8080/launcher.html");
    await page.waitForFunction(() => {
      const session = window.__app?.sessionManager;
      return session?.processes.filter(p => /\/sys\/@icon$/i.test(p.processPath)).length >= 2;
    }, null, { timeout: 20000 });
    await page.waitForTimeout(1000);
    const offset = await page.evaluate(() => {
      const session = window.__app.sessionManager;
      const hash = (x, y) => {
        const { width, buffer32 } = session.desktopSurface;
        let acc = 2166136261;
        for (let dy = 0; dy < 60; dy++) {
          for (let dx = 0; dx < 60; dx++) acc = Math.imul(acc ^ buffer32[(y + dy) * width + x + dx], 16777619);
        }
        return acc >>> 0;
      };
      const restore = session.redrawDesktopBackground;
      window.iconRelease = {
        hashes: () => [hash(0, 0), hash(68, 0), hash(500, 300)],
        redraws: []
      };
      session.redrawDesktopBackground = function (rect) {
        const before = window.iconRelease.hashes();
        const result = restore.call(this, rect);
        if (rect) window.iconRelease.redraws.push({ rect, before, after: window.iconRelease.hashes() });
        return result;
      };
      const { x, y } = session.desktopCanvasEl.getBoundingClientRect();
      return { x, y };
    });
    const initial = await page.evaluate(() => window.iconRelease.hashes());
    await page.mouse.move(offset.x + 34, offset.y + 26);
    await page.mouse.down();
    await page.mouse.move(offset.x + 280, offset.y + 164, { steps: 10 });
    await page.waitForFunction(before => window.iconRelease.hashes()[0] !== before, initial[0]);
    const held = await page.evaluate(() => window.iconRelease.hashes());
    assert.deepEqual(held.slice(1), initial.slice(1), "selecting/moving must leave the rest of the desktop untouched");
    await page.mouse.up();
    await page.waitForFunction(() => window.iconRelease.redraws.length > 0);
    const [restore] = await page.evaluate(() => window.iconRelease.redraws);
    assert.deepEqual(restore.rect, { left: 0, right: 67, top: 0, bottom: 67 });
    assert.deepEqual(restore.after.slice(1), initial.slice(1), "regional repaint erased an unrelated icon or wallpaper");
    await page.waitForFunction(before => window.iconRelease.hashes()[0] === before, initial[0], {timeout: 2000});
    assert.deepEqual(errors, []);
    console.log("Desktop icon release: other pixels unchanged during hold and regional repaint; selected icon restored without manual redraw.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
