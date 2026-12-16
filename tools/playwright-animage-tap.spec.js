const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { test, expect } = require("playwright/test");

test.use({ viewport: {width: 430, height: 800}, isMobile: true, hasTouch: true });

for (const input of ["touch", "mouse"]) {
  test(`Animage ${input} clicks paint only dots and the next drag starts at its own position`, async ({page, context}) => {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href,
      {waitUntil: "domcontentloaded"});
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
    const pid = await page.evaluate(async () => (await window.__app.sessionManager.launchPathAsync(
      "/sys/MEDIA/ANIMAGE", {activate: true})).pid);
    const pencil = await page.waitForFunction(pid => {
      const p = window.__app.sessionManager.processByPid.get(pid);
      const b = p?.emulator.buttons.find(b => b.id === 10);
      if (!p?.displayReady || !b || !p.emulator.windowTitle.includes("ANIMAGE")) return null;
      const r = p.shellEl.getBoundingClientRect();
      return [r.x + p.emulator.windowClientOffsetX + b.x + b.width/2,
        r.y + p.emulator.windowClientOffsetY + b.y + b.height/2];
    }, pid).then(handle => handle.jsonValue());
    await page.mouse.click(...pencil);
    const box = await page.evaluate(pid => {
      const p = window.__app.sessionManager.processByPid.get(pid);
      const r = p.shellEl.getBoundingClientRect();
      return {x:r.x, y:r.y};
    }, pid);
    const points = [[105,165],[250,200],[155,266],[314,300]];
    const from = [45,290], to = [110,290];
    const client = await context.newCDPSession(page);
    const send = (type, x, y) => client.send("Input.dispatchTouchEvent", {
      type, touchPoints: x == null ? [] : [{id:1,x:box.x+x,y:box.y+y}]
    });
    const pixels = () => page.evaluate(({pid, points, from, to}) => {
      const e = window.__app.sessionManager.processByPid.get(pid).emulator;
      const {buffer32, width} = e.surface;
      const isBlack = (x,y) => (buffer32[y * width + x] & 0xFFFFFF) === 0;
      const expectedDots = new Set(points.map(([x,y]) => y * width + x));
      let dots=0, stroke=0, stray=0;
      for(let y=125;y<=325;y++) for(let x=45;x<=340;x++) {
        if (!isBlack(x,y)) continue;
        if (expectedDots.has(y * width + x)) dots++;
        else if(y === from[1] && x >= from[0] && x <= to[0]) stroke++;
        else stray++;
      }
      return {dots, stroke, stray};
    }, {pid, points, from, to});
    await expect.poll(pixels).toEqual({dots:0, stroke:0, stray:0});
    for (let i=0; i<points.length; i++) {
      const [x,y] = points[i];
      if(input === "mouse") await page.mouse.click(box.x+x, box.y+y, {delay:35});
      else {
        await send("touchStart", x,y);
        await page.waitForTimeout(35);
        await send("touchEnd");
      }
      await expect.poll(pixels).toEqual({dots:i+1, stroke:0, stray:0});
    }
    if(input === "mouse") {
      await page.mouse.move(box.x+from[0], box.y+from[1]);
      await page.mouse.down();
      await page.mouse.move(box.x+to[0], box.y+to[1], {steps:5});
      await page.mouse.up();
    } else {
      await send("touchStart", ...from);
      for(let x=from[0]+13;x<=to[0];x+=13) {
        await send("touchMove", x, from[1]);
        await page.waitForTimeout(40);
      }
      await send("touchEnd");
    }
    await expect.poll(pixels).toEqual({dots:points.length, stroke:to[0]-from[0]+1, stray:0});
  });
}
