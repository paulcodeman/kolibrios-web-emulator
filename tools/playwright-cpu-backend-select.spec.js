const path = require("path");
const { test, expect } = require("playwright/test");

const LAUNCHER_URL = `file:///${path.resolve(__dirname, "..", "launcher.html").replace(/\\/g, "/")}`;

test.setTimeout(60000);

async function waitForLauncherReady(page) {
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
}

for (const disableWasm of [false, true]) {
  test("automatic CPU acceleration with WebAssembly " + (disableWasm ? "disabled" : "enabled"), async ({ page }) => {
    await page.addInitScript(disable => {
      localStorage.setItem("kosemu.cpuBackendMode", disable ? "wasm" : "js");
      if (disable) Object.defineProperty(window, "WebAssembly", {value:undefined});
    }, disableWasm);
    await page.goto(LAUNCHER_URL);
    await waitForLauncherReady(page);
    await expect(page.locator("#cpuBackendSelect")).toHaveCount(0);
    const status = await page.evaluate(() => {
      const session = window.__app.sessionManager;
      const proc = session.launchPath("/sys/tinypad", {activate:true});
      const e = proc.emulator;
      return {running:e.running, active:e.cpuBackend, wasm:!!e.cpuWasmHelperBackend};
    });
    expect(status).toEqual({running:true, active:disableWasm ? "js" : "auto", wasm:!disableWasm});
  });
}
