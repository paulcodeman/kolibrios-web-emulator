const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("playwright/test");

test.use({viewport:{width:430,height:800}, isMobile:true, hasTouch:true});
const launcher = pathToFileURL(path.resolve(__dirname, "../launcher.html")).href;

async function startTetris(page, context, query = "") {
  await page.goto(launcher + query);
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
  await page.evaluate(async () => {
    window.tetris = await window.__app.sessionManager.launchPathAsync(
      "/sys/games/tetris", {activate:true});
  });
  await page.waitForFunction(() => window.tetris?.displayReady && window.tetris.emulator.buttons.length >= 2);
  const win = await page.evaluate(() => {
    const p = window.tetris, e = p.emulator, r = p.shellEl.getBoundingClientRect();
    const key = e.queueBrowserKeyEvent, mouse = e.setMouseState;
    window.input = {keys:[], mouse:[]};
    e.queueBrowserKeyEvent = function(event) {
      window.input.keys.push([event.scanCode, event.released]);
      return key.call(this, event);
    };
    e.setMouseState = function(x, y, buttons, inside, press, release, ...rest) {
      if (press || release) window.input.mouse.push([buttons, press, release]);
      return mouse.call(this, x, y, buttons, inside, press, release, ...rest);
    };
    const pause = e.buttons.find(b => b.id === 3);
    return {x:r.x, y:r.y, pauseX:r.x+e.windowClientOffsetX+pause.x+10,
      pauseY:r.y+e.windowClientOffsetY+pause.y+10};
  });
  const client = await context.newCDPSession(page);
  const send = (type, x, y) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints:x == null ? [] : [{id:1,x,y}]
  });
  const swipe = async (dx,dy) => {
    const x = Math.round(win.x + 127), y = Math.round(win.y + 160);
    await send("touchStart",x,y);
    for(let i=1;i<=5;i++) await send("touchMove",x+dx*i/5,y+dy*i/5);
    await send("touchEnd");
  };
  return {win, swipe, input:()=>page.evaluate(()=>window.input)};
}

test("Tetris swipes move the piece and do not send stray mouse presses", async ({page,context}) => {
  const {win,swipe,input} = await startTetris(page,context);
  // Sample the middle of each 12px tile in the bundled 1.62 game.
  const cells = () => page.evaluate(() => {
    const {buffer32,width} = window.tetris.emulator.surface;
    const active = [];
    for(let row=0; row<24; row++) for(let col=0;col<17;col++) {
      if ((buffer32[(56+row*12)*width+36+col*12] & 0xFFFFFF) !== 0) active.push([col,row]);
    }
    return active;
  });
  await expect.poll(async()=>(await cells()).length).toBe(4);
  const minCol = async () => Math.min(...(await cells()).map(([col])=>col));
  const initial = await minCol();
  await swipe(-60,0);
  await expect.poll(minCol).toBe(initial-1);
  await swipe(60,0);
  await expect.poll(minCol).toBe(initial);
  await swipe(0,-60);
  await swipe(0,60);
  expect(await input()).toEqual({
    keys:[[75,false],[75,true],[77,false],[77,true],[72,false],[72,true],[80,false],[80,true]],
    mouse:[]
  });

  // Moving past the drag threshold but diagonally is not a swipe or a tap.
  await swipe(60,60);
  expect((await input()).mouse).toEqual([]);
  expect((await input()).keys).toHaveLength(8);
  await page.touchscreen.tap(win.pauseX,win.pauseY);
  await expect.poll(async ()=>(await input()).mouse).toEqual([[1,1,0],[0,0,1]]);
});

test("explicit mouse mode overrides Tetris's swipe arrows", async ({page,context}) => {
  const {swipe,input} = await startTetris(page,context,"?touch=mouse");
  await expect(page.getByRole("group",{name:"Game controls"})).toBeHidden();
  await swipe(-60,0);
  expect(await input()).toEqual({keys:[],mouse:[[1,1,0],[0,0,1]]});
});

test.describe("phone portrait", () => {
  test.use({viewport:{width:393, height:873}, deviceScaleFactor:2.75, isMobile:true, hasTouch:true});

  test("short swipes and on-screen arrows work after tapping the desktop Tetris icon", async ({page,context}) => {
    await page.goto(launcher);
    const icon = await page.waitForFunction(() => {
      const session = window.__app?.sessionManager;
      const surface = session?.desktopSurface;
      const rect = session?.desktopCanvasEl.getBoundingClientRect();
      if (!surface || !rect || surface.width !== 393) return null;
      const x = 358, y = surface.height - 138;
      let iconPixels = 0;
      for(let py=y-11;py<=y+11;py++) for(let px=x-11;px<=x+11;px++) {
        const color = surface.buffer32[py*surface.width+px];
        if (((color >>> 8) & 255) > 160) iconPixels++;
      }
      return iconPixels > 50 ? {x:rect.left+x, y:rect.top+y} : null;
    }, null, {timeout:30000}).then(h=>h.jsonValue());
    await page.touchscreen.tap(icon.x,icon.y);
    const windowOrigin = await page.waitForFunction(() => {
      const p = window.__app.sessionManager.processes.find(p =>
        p.processPath.toLowerCase() === "/sys/games/tetris" && p.displayReady);
      if (!p) return null;
      const r = p.shellEl.getBoundingClientRect();
      return {x:r.x,y:r.y};
    }).then(h=>h.jsonValue());
    const minCol = () => page.evaluate(() => {
      const p = window.__app.sessionManager.getActiveProcess();
      const {buffer32,width} = p.emulator.surface;
      const cells = [];
      for(let row=0; row<24; row++) for(let col=0;col<17;col++) {
        if ((buffer32[(56+row*12)*width+36+col*12] & 0xFFFFFF) !== 0) cells.push(col);
      }
      return cells.length === 4 ? Math.min(...cells) : null;
    });
    await expect.poll(minCol).not.toBeNull();
    const initial = await minCol();
    const x = windowOrigin.x + 121, y = windowOrigin.y + 157;
    const cdp = await context.newCDPSession(page);
    const send = (type, x) => cdp.send("Input.dispatchTouchEvent",{
      type, touchPoints:x == null ? [] : [{id:1,x,y}]
    });
    await send("touchStart",x);
    await page.waitForTimeout(130);
    await send("touchMove",x-12);
    await page.waitForTimeout(350);
    await send("touchMove",x-24);
    await send("touchEnd");
    await expect.poll(minCol).toBe(initial-1);

    const controls = page.getByRole("group",{name:"Game controls"});
    await expect(controls).toBeVisible();
    await controls.getByRole("button",{name:"Move right"}).tap();
    await expect.poll(minCol).toBe(initial);
    await controls.getByRole("button",{name:"Move left"}).tap();
    await expect.poll(minCol).toBe(initial-1);
    expect((await controls.getByRole("button",{name:"Move left"}).boundingBox()).height)
      .toBeGreaterThanOrEqual(44);

    await page.touchscreen.tap(22,400);
    await expect(controls).toBeHidden();
  });
});
