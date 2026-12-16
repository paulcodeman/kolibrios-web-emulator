const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { test, expect } = require("playwright/test");

test.use({ viewport: {width: 430, height: 800}, isMobile: true, hasTouch: true });

test("touch window supports taps, right click, drag, and two-finger scroll", async ({page, context}) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href,
    {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
  await page.evaluate(async () => {
    window.guest = await window.__app.sessionManager.launchPathAsync("/sys/mousecfg", {activate: true});
    guest.manager.setActiveProcess(guest);
    guest.setWindowPosition(18, 30, true);
    window.touchPackets = [];
    const old = guest.emulator.setMouseState;
    guest.emulator.setMouseState = function (x, y, buttons, inside, press, release, scrollX, scrollY, moved) {
      if (press || release || scrollX || scrollY || moved) {
        window.touchPackets.push({buttons, press, release, scrollX, scrollY, moved});
      }
      return old.apply(this, arguments);
    };
  });
  await page.waitForFunction(() => window.guest?.displayReady);
  const win = await page.evaluate(() => {
    const b = guest.shellEl.getBoundingClientRect();
    return {x: Math.round(b.x), y: Math.round(b.y)};
  });
  const x = win.x + 82, y = win.y + 144;
  const client = await context.newCDPSession(page);
  const pt = (id, x, y) => ({id, x, y});
  const send = (type, ...touchPoints) => client.send("Input.dispatchTouchEvent", {type, touchPoints});
  const flush = () => page.waitForTimeout(72);
  const reset = () => page.evaluate(() => { window.touchPackets.length = 0; });
  const edges = () => page.evaluate(() => window.touchPackets
    .filter(p => p.press || p.release).map(p => [p.press,p.release]));
  await send("touchStart", pt(1, x, y));
  await send("touchEnd");
  await flush();
  expect(await edges()).toEqual([[1,0],[0,1]]);

  await reset();
  await send("touchStart", pt(1, x, y));
  await expect.poll(edges, {timeout: 2000}).toEqual([[2,0]]);
  await page.waitForTimeout(100);
  expect(await edges()).toEqual([[2,0]]);
  await send("touchEnd");
  await flush();
  expect(await edges()).toEqual([[2,0],[0,2]]);

  await reset();
  await send("touchStart", pt(1, x, y));
  await send("touchMove", pt(1, x+63, y));
  await send("touchMove", pt(1, x+107, y+5));
  await send("touchEnd");
  await flush();
  expect(await edges()).toEqual([[1,0],[0,1]]);
  expect(await page.evaluate(() => touchPackets.filter(p => p.moved && p.buttons === 1).length))
    .toBeGreaterThanOrEqual(2);

  await reset();
  await send("touchStart", pt(1, x, y));
  await send("touchStart", pt(1, x, y), pt(2, x+35, y));
  await send("touchMove", pt(1, x-10, y-15), pt(2, x+25, y-15));
  await send("touchMove", pt(1, x-33, y-53), pt(2, x+2, y-53));
  await send("touchMove", pt(1, x-42, y-75), pt(2, x-7, y-75));
  await send("touchEnd");
  await flush();
  expect(await edges()).toEqual([]);
  const wheel = await page.evaluate(() => {
    const sum = touchPackets.reduce(([x,y], p) => [x+p.scrollX,y+p.scrollY], [0,0]);
    return [sum, guest.emulator.mouseButtons];
  });
  expect(wheel).toEqual([[1,3],0]);

  await reset();
  await send("touchStart", pt(1, x, y));
  await send("touchCancel");
  await page.waitForTimeout(590);
  expect(await edges()).toEqual([]);

  await send("touchStart", pt(1, x, y));
  await expect.poll(edges).toEqual([[2,0]]);
  await send("touchCancel");
  await flush();
  expect(await edges()).toEqual([[2,0],[0,2]]);
});

test("desktop two-finger scroll stays a scroll when one finger lifts", async ({page, context}) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href,
    {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
  const rect = await page.locator(".workspace-desktop-canvas").boundingBox();
  const x = Math.round(rect.x + 123), y = Math.round(rect.y + 160);
  await page.evaluate(() => {
    const session = window.__app.sessionManager;
    const fn = session.forwardGlobalMouseEvent;
    window.desktopGestures = [];
    session.forwardGlobalMouseEvent = function (...args) {
      if (args[3] || args[4] || args[6] || args[7]) {
        window.desktopGestures.push(args.slice(2, 8));
      }
      return fn.apply(this, args);
    };
  });
  const client = await context.newCDPSession(page);
  const a = {x, y, id: 1}, b = {x: x+38, y, id: 2};
  await client.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [a]});
  await client.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [a,b]});
  await client.send("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [
    {...a,y:y-52}, {...b,y:y-52}
  ]});
  // Send a DOM touchend for only the second contact, as mobile browsers do.
  await page.evaluate(({x,y}) => {
    const target = window.__app.sessionManager.desktopCanvasEl;
    const kept = new Touch({identifier: 1,target,clientX:x,clientY:y-52});
    const lifted = new Touch({identifier: 2,target,clientX:x+38,clientY:y-52});
    target.dispatchEvent(new TouchEvent("touchend", {
      bubbles: true, cancelable: true, touches:[kept], changedTouches:[lifted]
    }));
  }, {x,y});
  await client.send("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [
    {...a,y:y-75}, {...b,y:y-75}
  ]});
  await client.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
  await page.waitForTimeout(90);
  const result = await page.evaluate(() => ({
    events: window.desktopGestures,
    touchId: window.__app.sessionManager.desktopTouchId
  }));
  expect(result).toEqual({events: [[0,0,0,false,0,2]],touchId:null});
});

test("CEdit keeps the context menu open after a touch selection and hold", async ({page, context}) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href,
    {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
  const file = "/tmp0/1/touch-selection.c";
  const initial = [
    "int main() {", "    int alpha = 123456789;", "    int beta = 987654321;",
    "    return alpha - beta;", "}", ""
  ].join("\r\n");
  const pid = await page.evaluate(async ({file, initial}) => {
    const app = window.__app;
    const created = app.browserFsRoot.mutationProvider(
      "create-file", file, {data: new TextEncoder().encode(initial)});
    if (created.errorCode !== 0) throw new Error("Cannot write CEdit fixture");
    const editor = await app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT", {activate: true, processArgs: file});
    return editor.pid;
  }, {file, initial});
  await page.waitForFunction(pid => {
    const p = window.__app.sessionManager.processByPid.get(pid);
    return p?.displayReady && p.emulator.windowTitle?.includes("touch-selection.c") &&
      p.emulator.buttons.length > 20;
  }, pid);
  const position = await page.evaluate(pid => {
    const p = window.__app.sessionManager.processByPid.get(pid);
    const r = p.shellEl.getBoundingClientRect();
    return {x:r.x, y:r.y, displayPath:p.displayPath};
  }, pid);
  const client = await context.newCDPSession(page);
  const send = (type, x, y) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints: x == null ? [] : [{id:1, x:Math.round(x), y:Math.round(y)}]
  });
  const pointX = position.x + 26 + 8 * 16;
  const pointY = position.y + 134;
  const selectionPixel = () => page.evaluate(pid => {
    const p = window.__app.sessionManager.processByPid.get(pid);
    const surface = p.emulator.surface;
    return surface.buffer32[186 + 139 * surface.width];
  }, pid);
  const initialPixel = await selectionPixel();
  await send("touchStart", pointX, pointY);
  await send("touchMove", pointX + 13, pointY);
  await page.waitForTimeout(180); // CEdit waits before extending a selection.
  for (let i=2; i<=10; i++) {
    await send("touchMove", pointX + 72 * i / 10, pointY);
    await page.waitForTimeout(45);
  }
  await send("touchEnd");
  await expect.poll(selectionPixel).not.toBe(initialPixel);
  const selectedPixel = await selectionPixel();

  const getPopup = () => page.evaluate(({pid, displayPath}) => {
    const session = window.__app.sessionManager;
    const popup = session.processes.find(p => p.pid !== pid &&
      p.displayPath === displayPath && p.displayReady && !p.removed && p.active);
    if (!popup) return null;
    const rect = popup.shellEl.getBoundingClientRect();
    return {pid:popup.pid, x:rect.x, y:rect.y};
  }, {pid, displayPath:position.displayPath});
  await send("touchStart", pointX + 32, pointY);
  await expect.poll(getPopup, {timeout: 3000}).not.toBeNull();
  const menu = await getPopup();
  await page.waitForTimeout(300);
  expect(await getPopup()).toEqual(menu);
  await send("touchEnd");
  expect(await getPopup()).toEqual(menu);

  // Cut via the guest menu, then save via the toolbar. Checking the file
  // proves that the selection survived and that the popup accepted touch.
  await page.touchscreen.tap(menu.x + 28, menu.y + 52);
  await expect.poll(getPopup).toBeNull();
  await expect.poll(selectionPixel).not.toBe(selectedPixel);
  await page.touchscreen.tap(position.x + 84, position.y + 62);
  await expect.poll(() => page.evaluate(file => new TextDecoder().decode(
    window.__app.browserFsRoot.fileProvider(file)), file))
    .toBe(initial.replace("123456789", ""));
});
