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

test("MineSweeper reveals all mines without replaying a hover backlog", async ({ page }) => {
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
  await page.mouse.click(position.x + 19, position.y + 87);
  // Board layout of the unchanged bundled MineSweeper v0.62, column major.
  // Read only: the first real click places forty mines at random.
  await page.waitForFunction(() => {
    const m = window.mine.emulator.cpu.mem;
    return Array.from({length: 256}, (_, i) => m[0xed8 + i * 4])
      .filter((value) => value === 255).length === 40;
  });
  const tile = await page.evaluate(() => {
    const p = window.mine;
    const m = p.emulator.cpu.mem;
    const cell = Array.from({length: 256}, (_, i) => i).find((i) => m[0xed8 + i * 4] === 255);
    const x = 19 + 21 * Math.floor(cell / 16);
    const y = 66 + 21 * (cell % 16);
    // Model a host pointer burst arriving between two guest CPU slices.
    for (let j = 0; j < 80; j++) {
      p.emulator.setMouseState(x + j % 3, y, 0, true, 0, 0, 0, 0, true);
    }
    const queued = p.emulator.mouseEventBuffer.filter((packet) =>
      packet.moved && !packet.buttons && !packet.pressMask && !packet.releaseMask).length;
    return {x, y, queued};
  });
  expect(tile.queued).toBe(1);
  await page.mouse.click(position.x + tile.x, position.y + tile.y);
  await page.waitForFunction(() => {
    const m = window.mine.emulator.cpu.mem;
    return Array.from({length: 256}, (_, i) => 0xed8 + i * 4)
      .filter((address) => m[address] === 255 && m[address + 1] !== 0).length === 40;
  }, null, {timeout: 2000});
  expect(await page.evaluate(() => window.mine.emulator.running)).toBe(true);
});
