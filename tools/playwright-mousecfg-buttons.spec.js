const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { test, expect } = require("playwright/test");

test("MouseCfg receives five buttons, wheel, and combined presses without browser navigation", async ({page}) => {
  const url = pathToFileURL(path.resolve(__dirname, "../launcher.html")).href;
  // A real history entry is required to detect an accidental Back action.
  await page.goto(pathToFileURL(path.resolve(__dirname, "../index.html")).href);
  await page.goto(url, {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
  await page.evaluate(async () => {
    window.cfg = await window.__app.sessionManager.launchPathAsync("/sys/mousecfg", {activate: true});
    const e = window.cfg.emulator;
    const dispatch = e.sysMouse;
    const dequeue = e.dequeueEvent;
    const R = KosEmu.emu.REG;
    window.reads = {buttons: [], wheel: [], flags: []};
    e.sysMouse = function () {
      const sub = this.readReg(R.EBX) & 255;
      const result = dispatch.call(this);
      if (sub === 2) window.reads.buttons.push(this.readReg(R.EAX) >>> 0);
      if (sub === 7) window.reads.wheel.push(this.readReg(R.EAX) >>> 0);
      return result;
    };
    e.dequeueEvent = function () {
      const result = dequeue.call(this);
      if (result === 6) {
        const [eax, ebx] = [this.readReg(R.EAX), this.readReg(R.EBX)];
        this.writeReg(R.EBX, 3);
        dispatch.call(this);
        window.reads.flags.push(this.readReg(R.EAX) >>> 0);
        this.writeReg(R.EAX, eax);
        this.writeReg(R.EBX, ebx);
      }
      return result;
    };
  });
  await page.waitForFunction(() => window.cfg?.displayReady);
  const {x, y} = await page.evaluate(() => {
    const rect = window.cfg.shellEl.getBoundingClientRect();
    return {x: rect.x + 100, y: rect.y + 105};
  });
  const session = await page.context().newCDPSession(page);
  const act = (type, button, buttons, extra = {}) => session.send("Input.dispatchMouseEvent",
    { type, button, buttons, x, y, ...extra });
  await act("mouseMoved","none",0);
  for (const [button, mask] of [["left",1],["right",2],["middle",4],["back",8],["forward",16]]) {
    await page.evaluate(() => { window.reads.buttons.length = 0; });
    await act("mousePressed", button, mask, {clickCount: 1});
    await page.waitForFunction((wanted) => window.reads.buttons.includes(wanted), mask);
    await act("mouseReleased", button, 0, {clickCount: 1});
    await page.waitForFunction((wanted) => {
      const i = window.reads.buttons.indexOf(wanted);
      return i >= 0 && window.reads.buttons.slice(i + 1).includes(0);
    }, mask);
    expect(page.url()).toBe(url);
  }
  await act("mouseWheel", "none", 0, {deltaX: 35, deltaY: -40});
  await page.waitForFunction(() => window.reads.wheel.includes(0x0001ffff));

  await act("mousePressed", "left", 1, {clickCount: 1});
  await act("mousePressed", "right", 3, {clickCount: 1});
  await act("mouseReleased", "right", 1, {clickCount: 1});
  expect(await page.evaluate(() => window.cfg.captureButtonMask)).toBe(1);
  // Release the initiating button outside the guest window.
  await act("mouseReleased", "left", 0, {x: x - 145, clickCount: 1});
  expect(await page.evaluate(() => window.cfg.captureMode)).toBe("");
  expect(await page.evaluate(() => window.cfg.emulator.mouseButtons)).toBe(0);

  await page.evaluate(() => {
    window.cfg.emulator.lastLeftMousePressAt = null;
    window.reads.flags.length = 0;
  });
  await act("mousePressed", "left", 1, {clickCount: 1});
  await act("mouseReleased", "left", 0, {clickCount: 1});
  await act("mousePressed", "left", 1, {clickCount: 2});
  await act("mouseReleased", "left", 0, {clickCount: 2});
  await page.waitForFunction(() => window.reads.flags.includes(0x1000101));

  await act("mousePressed", "left", 1, {clickCount: 1});
  await act("mousePressed", "middle", 5, {clickCount: 1});
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  expect(await page.evaluate(() => window.cfg.captureMode)).toBe("");
  expect(await page.evaluate(() => window.cfg.emulator.mouseButtons)).toBe(0);
  await act("mouseReleased", "middle", 1, {x: x - 145, clickCount: 1});
  await act("mouseReleased", "left", 0, {x: x - 145, clickCount: 1});
});
