const path = require("node:path");
const { test, expect } = require("playwright/test");
const LAUNCHER_URL = `file:///${path.resolve(__dirname, "..", "launcher.html").replace(/\\/g, "/")}`;

test.use({ viewport: { width: 1280, height: 840 } });
test.setTimeout(50000);

for (const [command, row, expected] of [
  ["Свойства", -15, { path: "/file managers/eolite", args: "-p /tmp0/1/Aclock", title: "Свойства" }],
  ["Открыть с помощью", 36, { path: "/sys/@open", args: "~/tmp0/1/Aclock", title: "Открыть с помощью" }],
  ["Открыть", 13, { path: "/tmp0/1/aclock", args: "", title: "Clock" }]
]) {
  test(`EOLite executes ${command} immediately after dismissing its popup`, async ({ page }) => {
    await page.goto(LAUNCHER_URL);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      (p) => /\/SYS\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined
    ), null, { timeout: 20000 });
    await page.evaluate(async () => {
      const session = window.__app.sessionManager;
      const data = window.__app.getFileProvider()("/sys/Aclock");
      const entry = window.__app.browserFsRoot.mutationProvider("create-file", "/tmp0/1/Aclock", { data });
      if (entry.errorCode !== 0 || !data?.length) throw new Error("Unable to copy the bundled test app");
      window.__eolite = await session.launchPathAsync("/File Managers/EOLITE", {
        activate: true, processArgs: "/tmp0/1"
      });
    });
    await page.waitForFunction(() => window.__eolite?.displayReady);
    await page.waitForTimeout(500);
    const origin = await page.evaluate(() => {
      const p = window.__eolite;
      p.setWindowPosition(80, 90, true);
      const r = p.shellEl.getBoundingClientRect();
      return { x: r.x, y: r.y };
    });
    // Use the first row so the native popup cannot overlap the taskbar.
    await page.mouse.click(origin.x + 420, origin.y + 92, { button: "right", delay: 50 });
    await page.waitForFunction(() => window.__app.sessionManager.processes.some(
      (p) => !p.removed && p.displayReady && /\/develop\/menu$/i.test(p.displayPath)
    ), null, { timeout: 8000 });
    await page.waitForTimeout(500);
    const target = await page.evaluate((offset) => {
      const menu = window.__app.sessionManager.processes.find(
        (p) => p.displayReady && /\/develop\/menu$/i.test(p.displayPath)
      );
      const rect = menu.shellEl.getBoundingClientRect();
      return { x: rect.x + 70, y: (offset < 0 ? rect.bottom : rect.y) + offset, pid: menu.pid };
    }, row);
    await page.mouse.move(target.x, target.y);
    await page.waitForTimeout(100);
    await page.mouse.click(target.x, target.y, { delay: 50 });
    // No motion or keyboard event to coax the original window to wake up.
    await page.waitForFunction(({ path, args, title }) => window.__app.sessionManager.processes.some(
      (p) => p.displayReady && !p.removed && p.pid !== window.__eolite.pid &&
        p.displayPath?.toLowerCase() === path && p.processArgs === args && p.emulator?.windowTitle === title
    ), expected, { timeout: 10000 });
    expect(await page.evaluate(
      (pid) => window.__app.sessionManager.processByPid.has(pid), target.pid
    )).toBe(false);
  });
}
