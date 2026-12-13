"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(process.env.KOS_STATIC_ROOT || path.join(__dirname, ".."));
const mime = {".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css"};
const initial = [
  "int main() {", "    int alpha = 123456789;", "    int beta = 987654321;", "    return alpha - beta;", "}", ""
].join("\r\n");
const measureLatency = process.argv.includes("--latency");
const cases = [
  {name: "forward", from: [16, 1], to: [25, 1], expected: initial.replace("123456789", "z")},
  {name: "reverse", from: [25, 1], to: [16, 1], expected: initial.replace("123456789", "z")},
  {name: "multiline", from: [16, 1], to: [15, 2], expected: initial.replace("123456789;\r\n    int beta = ", "z")},
  {name: "outside window", from: [16, 1], to: [0, 1], outside: true, expected: initial.replace("123456789;", "z")}
];

function serve(req, res) {
  const relative = new URL(req.url, "http://localhost").pathname;
  const file = path.resolve(root, "." + decodeURIComponent(relative));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
}

async function testSelection(page, scenario) {
  const info = await page.evaluate(async ({initial, file}) => {
    const app = window.__app;
    const created = app.browserFsRoot.mutationProvider("create-file", file, {data: new TextEncoder().encode(initial)});
    if (created.errorCode !== 0) throw new Error(`Fixture could not create ${file}`);
    const process = await app.sessionManager.launchPathAsync("/sys/DEVELOP/CEDIT", {activate: true, processArgs: file});
    return process.pid;
  }, {initial, file: "/tmp0/1/selection.c"});
  await page.waitForFunction(pid => {
    const p = window.__app.sessionManager.processByPid.get(pid);
    return p?.displayReady && p.emulator.windowTitle?.includes("selection.c") && p.emulator.buttons.length > 20;
  }, info, {timeout: 20000});
  await page.waitForTimeout(1000);
  const box = await page.evaluate(pid => {
    const r = window.__app.sessionManager.processByPid.get(pid).shellEl.getBoundingClientRect();
    return {x:r.x, y:r.y, width:r.width, height:r.height};
  }, info);
  // Bundled CEdit's default monospace grid: (26,116) at the first character,
  // then 8 px per column and 18 px per row, relative to its whole window.
  const point = ([col,row]) => [box.x + 26 + 8 * col, box.y + 116 + 18 * row];
  if (measureLatency) await timeMenus(page, info, box);
  const target = point(scenario.to);
  if (scenario.outside) target[0] = box.x + box.width + 40;
  await page.mouse.move(...point(scenario.from));
  await page.mouse.down();
  // CEdit deliberately waits ten centiseconds before extending a selection.
  await page.waitForTimeout(250);
  if (measureLatency) {
    await page.evaluate(pid => {
      const probe = window.__ceditLatency;
      const e = window.__app.sessionManager.processByPid.get(pid).emulator;
      // Background pixel between glyphs, inside the selected digits.
      probe.pixel = 26 + 8 * 18 + e.surface.width * (116 + 18 + 5);
      probe.original = e.surface.buffer32[probe.pixel];
      probe.trackDrag = true;
    }, info);
    await page.mouse.move(...target);
    await page.waitForFunction(() => window.__ceditLatency.selectionDelay != null, null, {timeout: 5000});
    console.log("SELECTION", await page.evaluate(() => window.__ceditLatency.selectionDelay));
  } else {
    await page.mouse.move(...target, {steps: 10});
    await page.waitForTimeout(220);
  }
  await page.mouse.up();
  await page.waitForTimeout(350);
  await page.keyboard.press("z");
  await page.waitForTimeout(400);
  // Use CEdit's toolbar Save button, not a browser/guest clipboard shortcut.
  await page.mouse.click(box.x + 84, box.y + 62);
  await page.waitForFunction(initial => {
    const saved = new TextDecoder().decode(window.__app.browserFsRoot.fileProvider("/tmp0/1/selection.c"));
    return saved !== initial;
  }, initial, {timeout: 8000});
  const saved = await page.evaluate(() => new TextDecoder().decode(window.__app.browserFsRoot.fileProvider("/tmp0/1/selection.c")));
  assert.equal(saved, scenario.expected, scenario.name);
  console.log(`PASS CEdit ${scenario.name} drag replaced exactly the selected text`);
  await page.evaluate(pid => window.__app.sessionManager.processByPid.get(pid)?.stop("stopped"), info);
}

// Timing starts at DOM input, stops at first presentation. Only the
// output and final saved text are asserted; wall time depends on the host.
async function timeMenus(page, pid, box) {
  await page.evaluate(pid => {
    const p = window.__app.sessionManager.processByPid.get(pid);
    const e = p.emulator;
    const probe = window.__ceditLatency = {events: [], pressAt: 0};
    p.shellEl.addEventListener("mousedown", () => {
      probe.pressAt = performance.now();
      probe.events.length = 0;
    }, true);
    p.shellEl.addEventListener("mousemove", () => {
      if (probe.trackDrag && probe.moveAt == null) probe.moveAt = performance.now();
    }, true);
    const proto = Object.getPrototypeOf(p);
    const reveal = proto.revealWindow;
    proto.revealWindow = function () {
      const wasReady = this.displayReady;
      const result = reveal.call(this);
      if (!wasReady && this.displayReady && this.pid !== pid && this.threadGroupId === p.threadGroupId) {
        const {width, height, buffer32} = this.surface;
        let hash = 2166136261;
        for (let i=0; i<width*height; i++) hash = Math.imul(hash ^ buffer32[i], 16777619);
        probe.events.push({time: performance.now() - probe.pressAt, width, height, hash: hash >>> 0});
      }
      return result;
    };
    const present = e.surface.present;
    e.surface.present = function () {
      const result = present.call(this);
      if (probe.moveAt != null && probe.selectionDelay == null && this.buffer32[probe.pixel] !== probe.original) {
        probe.selectionDelay = performance.now() - probe.moveAt;
      }
      return result;
    };
  }, pid);
  await page.waitForTimeout(2200);
  const menus = [];
  for (const x of [360, 418, 360, 418, 360, 418]) {
    await page.mouse.click(box.x + x, box.y + 35);
    await page.waitForFunction(() => window.__ceditLatency.events.length > 0, null, {timeout: 5000});
    const result = await page.evaluate(() => window.__ceditLatency.events[0]);
    assert(result.width > 100 && result.height > 60);
    menus.push(result);
    await page.waitForTimeout(350);
  }
  assert.equal(new Set(menus.filter((_,i) => i % 2 === 0).map(m => m.hash)).size, 1);
  assert.equal(new Set(menus.filter((_,i) => i % 2 === 1).map(m => m.hash)).size, 1);
  assert.notEqual(menus[0].hash, menus[1].hash);
  console.log("MENUS", JSON.stringify(menus));
  await page.keyboard.press("Escape");
  await page.waitForFunction(pid => {
    const sm = window.__app.sessionManager, p = sm.processByPid.get(pid);
    return p.active && !sm.processes.some(q => q.pid !== pid && q.threadGroupId === p.threadGroupId && q.displayReady);
  }, pid, {timeout: 5000});
}

async function main() {
  const server = http.createServer(serve);
  let browser;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({executablePath: process.env.KOS_CHROMIUM || undefined, args: ["--no-sandbox", "--enable-unsafe-swiftshader"]});
    for (const test of measureLatency ? cases.slice(0, 1) : cases) {
      // Start each gesture with its own focused editor and unmodified file.
      const page = await browser.newPage({viewport: {width: 1100, height: 800}});
      try {
        await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await page.goto(origin + "/launcher.html");
        await page.waitForFunction(() => window.__app?.sessionManager?.processes
          ?.some(p => p.displayReady && p.displayPath?.toUpperCase() === "/SYS/@TASKBAR"), null, {timeout: 25000});
        await testSelection(page, test);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
