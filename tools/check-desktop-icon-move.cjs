"use strict";

const assert = require("node:assert/strict");
const { chromium } = require(process.env.PW || "playwright");

// Serve the repository and pass its launcher URL.
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME,
    args: process.env.NO_WEBGL === "1" ? ["--disable-webgl"] : []
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(process.argv[2] || "http://127.0.0.1:8080/launcher.html");
    await page.waitForFunction(() => {
      const session = window.__app?.sessionManager;
      return session?.processes.filter(p => /\/sys\/@icon$/i.test(p.processPath)).length >= 2;
    }, null, { timeout: 20000 });
    const desktop = await page.evaluate(() => {
      const session = window.__app.sessionManager;
      const { x, y } = session.desktopCanvasEl.getBoundingClientRect();
      return { x, y };
    });
    const css = async (x, y) => page.evaluate(([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor, [x, y]);
    const sample = async (x, y) => {
      const png = await page.screenshot({clip:{x,y,width:1,height:1}});
      return page.evaluate(async base64 => {
        const image = new Image();
        image.src = "data:image/png;base64," + base64;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      }, png.toString("base64"));
    };
    await page.mouse.click(desktop.x + 300, desktop.y + 98, { button:"right", delay:120 });
    await page.waitForFunction(() => window.__app.sessionManager.processes.some(p =>
      /\/sys\/@icon$/i.test(p.processPath) && p.emulator.buttons.length === 8));
    const menu = await page.evaluate(() => {
      const p = window.__app.sessionManager.processes.find(p =>
        /\/sys\/@icon$/i.test(p.processPath) && p.emulator.buttons.length === 8);
      const button = p.emulator.buttons.find(b => b.id === 6); // Unpin icons.
      const bounds = p.canvasEl.getBoundingClientRect();
      return { x:bounds.x + button.x + 50, y:bounds.y + button.y + 8,
        pixel:p.surface.buffer32[4 * p.surface.width + 12] };
    });
    assert.ok(menu.pixel >>> 24, "style-1 popup still paints its pixels");
    await page.mouse.click(menu.x, menu.y, { delay:120 });
    await page.waitForFunction(() => !window.__app.sessionManager.processes.some(p =>
      /\/sys\/@icon$/i.test(p.processPath) && p.emulator.buttons.length === 8));
    const background = await sample(660, 400);
    assert.notDeepEqual(background,[0,0,0,255],"fixture wallpaper is not black");
    const sourceAtStart = await sample(25,75);
    await page.evaluate(() => {
      const session = window.__app.sessionManager;
      const blit = session.putDesktopImage;
      window.iconMovePaints = [];
      session.putDesktopImage = function (data, w, h, x, y, source) {
        window.iconMovePaints.push([x,y,w,h]);
        return blit.call(this, data, w, h, x, y, source);
      };
    });
    await page.mouse.move(desktop.x + 34, desktop.y + 26);
    await page.mouse.down();
    await page.mouse.move(desktop.x + 280, desktop.y + 158, {steps:10});
    await page.waitForFunction(() => window.__app.sessionManager.processes.some(p =>
      /\/sys\/@icon$/i.test(p.processPath) && p.emulator.windowStyle === 1 && p.windowWidth === 1280 && p.displayReady));
    assert.deepEqual(await sample(660,400), background,"drag helper must not obscure the wallpaper");
    const emptySource = await sample(25,75);
    assert.notDeepEqual(emptySource, sourceAtStart, "selected icon leaves its old location");
    await page.waitForFunction(() => window.__app.sessionManager.processes.some(p =>
      /\/sys\/@icon$/i.test(p.processPath) && p.windowWidth === 1280 && p.appCursor?.startsWith("url(")));
    await page.mouse.move(desktop.x + 290, desktop.y + 169, {steps:4});
    assert.match(await css(desktop.x + 290, desktop.y + 169), /^url\(/, "drag icon follows pointer");
    const releaseAt = Date.now();
    await page.mouse.up();
    assert.deepEqual(await sample(660,400), background, "wallpaper stays visible after release");
    await page.waitForFunction(() => window.iconMovePaints.some(([x,y,w,h]) =>
      x === 255 && y === 142 && w === 68 && h === 68), null, {timeout: 15000});
    const duration = Date.now() - releaseAt;
    await page.waitForFunction(() => !window.__app.sessionManager.processes.some(p =>
      /\/sys\/@icon$/i.test(p.processPath) && p.windowWidth === 1280 && p.displayReady));
    assert.deepEqual(await sample(660,400), background);
    assert.deepEqual(await sample(25,75), emptySource, "old location must remain clear after the drop");
    assert.deepEqual(errors,[]);
    console.log(`KFM2 moved (0,0) -> (255,142), restored automatically after ${duration}ms; composited wallpaper and guest cursor verified.`);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
