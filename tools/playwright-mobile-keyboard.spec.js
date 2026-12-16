const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("playwright/test");

test.use({viewport:{width:393,height:873},deviceScaleFactor:2.75,isMobile:true,hasTouch:true});

test("system keyboard button routes committed text and editing keys to CEdit", async ({page,context}) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href);
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
  const file = "/tmp0/1/mobile-keyboard.txt";
  const pid = await page.evaluate(async file => {
    const app = window.__app;
    const created = app.browserFsRoot.mutationProvider(
      "create-file", file, {data:new TextEncoder().encode("TAIL\r\n")});
    if (created.errorCode !== 0) throw new Error("Cannot write fixture");
    const editor = await app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT", {activate:true,processArgs:file});
    return editor.pid;
  }, file);
  await page.waitForFunction(pid=>{
    const p = window.__app.sessionManager.processByPid.get(pid);
    return p?.displayReady && p.emulator.windowTitle.includes("mobile-keyboard.txt") &&
      p.emulator.buttons.length > 20;
  }, pid);
  const keyboard = page.getByRole("button",{name:"Show system keyboard"});
  const field = page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
  await expect(keyboard).toBeEnabled();
  const box = await keyboard.boundingBox();
  expect(box.x+box.width).toBeLessThan(393);
  await keyboard.tap();
  await expect(field).toBeFocused();
  await expect(keyboard).toHaveAttribute("aria-pressed","true");

  await page.keyboard.insertText("abx");
  await page.keyboard.press("Backspace");
  // Exercise an IME commit, not a series of hardware keydown events.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Input.imeSetComposition",{text:"И",selectionStart:1,selectionEnd:1});
  await cdp.send("Input.insertText",{text:"Я"});
  await expect(field).toHaveValue("\u200b");
  await page.keyboard.press("Enter");
  await page.waitForFunction(pid => window.__app.sessionManager.processByPid.get(pid).emulator.keyBuffer.length === 0, pid);
  await page.keyboard.insertText("z");
  await page.waitForFunction(pid => window.__app.sessionManager.processByPid.get(pid).emulator.keyBuffer.length === 0, pid);
  await expect(field).toBeFocused();

  await keyboard.tap();
  await expect(keyboard).toHaveAttribute("aria-pressed","false");
  await expect(field).not.toBeFocused();
  const save = await page.evaluate(pid => {
    const r=window.__app.sessionManager.processByPid.get(pid).shellEl.getBoundingClientRect();
    return {x:r.x+84, y:r.y+62};
  },pid);
  await page.touchscreen.tap(save.x,save.y);
  await expect.poll(async () => page.evaluate(file => {
    const bytes=window.__app.browserFsRoot.fileProvider(file);
    return new TextDecoder("ibm866").decode(bytes);
  }, file)).toBe("abЯ\r\nzTAIL\r\n");
});
