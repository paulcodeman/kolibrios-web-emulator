const { pathToFileURL } = require("node:url");
const path = require("node:path");
const crypto = require("node:crypto");
const { test, expect } = require("playwright/test");

test("MineSweeper receives fast clicks after a hover", async ({ page }) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href,
    {waitUntil: "domcontentloaded"});
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    (p) => /\/@TASKBAR$/i.test(p.displayPath) && p.emulator?.windowDefined));
  await page.evaluate(async () => {
    window.mine = await window.__app.sessionManager.launchPathAsync("/sys/games/mine", {activate: true});
  });
  await page.waitForFunction(() => window.mine?.displayReady);
  const position = await page.evaluate(() => {
    const {x, y} = window.mine.shellEl.getBoundingClientRect();
    return {x, y};
  });
  const tile = {x: position.x + 27, y: position.y + 84, width: 18, height: 18};
  const checksum = async () => crypto.createHash("sha256")
    .update(await page.screenshot({clip: tile})).digest("hex");
  await page.mouse.move(tile.x + 7, tile.y + 7);
  await page.waitForTimeout(120);
  const covered = await checksum();
  await page.mouse.click(tile.x + 7, tile.y + 7, {button: "right"});
  await expect.poll(checksum, {timeout: 2000}).not.toBe(covered);
  const flag = await checksum();
  await page.mouse.click(tile.x + 7, tile.y + 7, {button: "right"});
  await expect.poll(checksum, {timeout: 2000}).not.toBe(flag);
  await page.mouse.click(tile.x + 7, tile.y + 7, {button: "right"});
  await expect.poll(checksum, {timeout: 2000}).toBe(covered);
  await page.mouse.click(tile.x + 7, tile.y + 7);
  await expect.poll(checksum, {timeout: 2000}).not.toBe(covered);
});
