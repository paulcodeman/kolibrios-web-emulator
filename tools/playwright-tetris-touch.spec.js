const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("playwright/test");

test.use({viewport:{width:430,height:800}, isMobile:true, hasTouch:true});
const launcher = pathToFileURL(path.resolve(__dirname, "../launcher.html")).href;

async function openControls(page) {
  await page.getByRole("button",{name:"Program settings"}).tap();
  return page.getByRole("dialog");
}
async function setSwipeMode(page, value) {
  const panel = await openControls(page);
  await panel.getByLabel("Swipe mode").selectOption(value);
  await panel.getByRole("button",{name:"Save"}).tap();
  await expect(panel).toBeHidden();
}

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
  const send = (type, points) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints:points
  });
  const swipe = async (dx,dy,fingers=2,secondDx=dx,secondDy=dy) => {
    const x = Math.round(win.x + 121), y = Math.round(win.y + 160);
    const points = (i) => [
      {id:1,x:x+dx*i/5,y:y+dy*i/5},
      ...(fingers===2 ? [{id:2,x:x+32+secondDx*i/5,y:y+secondDy*i/5}] : [])
    ];
    await send("touchStart",points(0).slice(0,1));
    if (fingers===2) await send("touchStart",points(0));
    for(let i=1;i<=5;i++) await send("touchMove",points(i));
    await send("touchEnd",[]);
  };
  return {win, swipe, input:()=>page.evaluate(()=>window.input)};
}

test("Tetris two-finger swipes steer without mouse presses and one finger drags", async ({page,context}) => {
  const {win,swipe,input} = await startTetris(page,context);
  await setSwipeMode(page,"both");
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
  await swipe(-50,0,2,50,0); // Pinch/spread.
  await swipe(-60,0,2,0,0); // One finger is stationary.
  expect((await input()).mouse).toEqual([]);
  expect((await input()).keys).toHaveLength(8);
  await swipe(-60,0,1);
  expect((await input()).keys).toHaveLength(8);
  expect((await input()).mouse).toEqual([[1,1,0],[0,0,1]]);
  await page.touchscreen.tap(win.pauseX,win.pauseY);
  await expect.poll(async ()=>(await input()).mouse).toEqual([[1,1,0],[0,0,1],[1,1,0],[0,0,1]]);
});

test("explicit mouse mode overrides Tetris's swipe arrows", async ({page,context}) => {
  const {swipe,input} = await startTetris(page,context,"?touch=mouse");
  await swipe(-60,0,2);
  expect(await input()).toEqual({keys:[],mouse:[]});
  await swipe(-60,0,1);
  expect(await input()).toEqual({keys:[],mouse:[[1,1,0],[0,0,1]]});
});

test("explicit arrows mode still handles single-finger swipes", async ({page,context}) => {
  const {swipe,input} = await startTetris(page,context,"?touch=arrows");
  await swipe(-60,0,1);
  expect(await input()).toEqual({keys:[[75,false],[75,true]],mouse:[]});
});

test("gesture preferences follow the active program and survive reload", async ({page,context}) => {
  await startTetris(page,context);
  await setSwipeMode(page,"both");
  const editor = await page.evaluate(async () => (await window.__app.sessionManager.launchPathAsync(
    "/sys/DEVELOP/CEDIT",{activate:true})).pid);
  await page.waitForFunction(pid=>window.__app.sessionManager.processByPid.get(pid)?.displayReady,editor);
  let panel=await openControls(page);
  await expect(panel.getByLabel("Swipe mode")).toHaveValue("auto");
  await panel.getByLabel("Swipe mode").selectOption("mouse");
  await panel.getByRole("button",{name:"Save"}).tap();
  await page.evaluate(()=>{ window.__app.sessionManager.setActiveProcess(window.tetris); });
  panel=await openControls(page);
  await expect(panel.getByLabel("Swipe mode")).toHaveValue("both");
  await panel.getByRole("button",{name:"Cancel"}).tap();
  await expect(page.getByRole("button",{name:"Show system keyboard"})).toBeEnabled();

  const {swipe,input}=await startTetris(page,context);
  panel=await openControls(page);
  await expect(panel.getByLabel("Swipe mode")).toHaveValue("both");
  await panel.getByRole("button",{name:"Cancel"}).tap();
  await swipe(-60,0);
  expect((await input()).keys).toEqual([[75,false],[75,true]]);
  await setSwipeMode(page,"auto");
  await swipe(60,0,1);
  expect((await input()).keys).toEqual([[75,false],[75,true],[77,false],[77,true]]);
});

test.describe("phone portrait", () => {
  test.use({viewport:{width:393, height:873}, deviceScaleFactor:2.75, isMobile:true, hasTouch:true});

  test("short two-finger swipes work in Tetris at phone pixel density", async ({page,context}) => {
    const {win:windowOrigin} = await startTetris(page,context);
    await setSwipeMode(page,"both");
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
    const send = (type, x, count) => cdp.send("Input.dispatchTouchEvent",{
      type, touchPoints:count ? [{id:1,x,y},
        ...(count === 2 ? [{id:2,x:x+26,y}] : [])] : []
    });
    await send("touchStart",x,1);
    await send("touchStart",x,2);
    await page.waitForTimeout(130);
    await send("touchMove",x-12,2);
    await page.waitForTimeout(350);
    await send("touchMove",x-24,2);
    await send("touchEnd",null,0);
    await expect.poll(minCol).toBe(initial-1);

    await expect(page.getByRole("group",{name:"Game controls"})).toHaveCount(0);
  });
});

for (const name of ["dino"]) {
  test(`${name} receives arrow presses and releases from a two-finger swipe`, async ({page,context}) => {
    await page.goto(launcher);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
    const pid = await page.evaluate(async path => (await window.__app.sessionManager.launchPathAsync(
      path, {activate:true})).pid, "/sys/games/"+name);
    const win = await page.waitForFunction(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid);
      if(!p?.displayReady) return null;
      const r=p.shellEl.getBoundingClientRect();
      if (r.width < 100 || r.height < 90) return null;
      return {x:r.x+r.width/2-16,y:r.y+Math.min(r.height/2,120)};
    },pid).then(h=>h.jsonValue());
    await setSwipeMode(page,"both");
    await page.evaluate(pid=>{
      const e=window.__app.sessionManager.processByPid.get(pid).emulator;
      const orig=e.queueBrowserKeyEvent;
      window.keys=[];
      e.queueBrowserKeyEvent=function(event) {
        window.keys.push([event.scanCode,event.released]);
        return orig.call(this,event);
      };
    },pid);
    const cdp=await context.newCDPSession(page);
    const x=Math.round(win.x),y=Math.round(win.y);
    const a={id:1,x,y}, b={id:2,x:x+32,y};
    const send=(type,...touchPoints)=>cdp.send("Input.dispatchTouchEvent",{type,touchPoints});
    await send("touchStart",a);
    await send("touchStart",a,b);
    await send("touchMove",{...a,y:y-24},{...b,y:y-24});
    await expect.poll(()=>page.evaluate(()=>window.keys)).toEqual([[72,false]]);
    await send("touchCancel");
    await expect.poll(()=>page.evaluate(()=>window.keys)).toEqual([[72,false],[72,true]]);
  });
}


test("custom swipe, tap and hold send their assigned keys and survive a reload", async ({page,context}) => {
  await startTetris(page,context);
  let panel=await openControls(page);
  await panel.getByLabel("Swipe mode").selectOption("both");
  await panel.getByLabel("Swipe right").selectOption("Enter");
  await panel.getByLabel("Tap",{exact:true}).selectOption("Space");
  await panel.getByLabel("Long press").selectOption("F2");
  await panel.getByRole("button",{name:"Save"}).tap();
  const {win,swipe,input}=await startTetris(page,context);
  panel=await openControls(page);
  await expect(panel.getByLabel("Swipe right")).toHaveValue("Enter");
  await panel.getByLabel("Tap",{exact:true}).selectOption("KeyZ");
  await panel.getByRole("button",{name:"Cancel"}).tap();
  await swipe(60,0);
  const x = Math.round(win.x+100), y = Math.round(win.y+165);
  await page.touchscreen.tap(x,y);
  const cdp=await context.newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{id:1,x,y}]});
  await expect.poll(async ()=>(await input()).keys).toEqual(
    [[28,false],[28,true],[57,false],[57,true],[60,false]]);
  await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  expect(await input()).toEqual({keys:[[28,false],[28,true],[57,false],[57,true],[60,false],[60,true]],mouse:[]});
});
