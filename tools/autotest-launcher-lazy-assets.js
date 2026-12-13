"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {chromium} = require("playwright");

const source = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "kolibri-launcher-lazy-"));
const baseline = process.env.KOS_BASELINE_DIR ? path.resolve(process.env.KOS_BASELINE_DIR) : null;
const mime = {".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css"};

function stage() {
  for (const item of ["launcher.html", "src", "assets_kolibrios"]) {
    fs.cpSync(path.join(source, item), path.join(root, item), {recursive: true});
  }
  const gen = spawnSync(process.execPath, [path.join(__dirname, "split-builtin-launcher-root.js"), root], {stdio: "inherit"});
  assert.equal(gen.status, 0);
}

const HEADER = 36;
const READ = 128;
const START = 192;
const READ_DATA = 256;
const RESULT = 288;
// Read the real 3DS file, launch the real PLASMA app, and park with their
// syscall results in guest memory. Keeping the caller alive means an async
// fetch must actually re-execute the guest int 0x40, not just load a file.
function guestProbe() {
  const img = Buffer.alloc(512);
  img.write("MENUET01");
  [1, HEADER, img.length, 65536, 65520].forEach((value, i) => img.writeUInt32LE(value, 8 + i * 4));
  let pos = HEADER;
  function bytes(...seq) { for (const n of seq) img[pos++] = n; }
  function u32(value) { img.writeUInt32LE(value, pos); pos += 4; }
  function fsCall(info, result) {
    bytes(0xb8); u32(70);             // mov eax,70
    bytes(0xbb); u32(info);           // mov ebx,info
    bytes(0xcd,0x40);                // int 0x40
    bytes(0xa3); u32(result);         // mov [result],eax
    bytes(0x89,0x1d); u32(result+4);  // mov [result+4],ebx
  }
  fsCall(READ, RESULT);
  fsCall(START, RESULT + 8);
  bytes(0xc7,0x05); u32(RESULT + 16); u32(1);
  bytes(0xb8); u32(5);
  bytes(0xbb); u32(100);
  bytes(0xcd,0x40,0xeb,0xf2);        // sleep, then repeat
  img.writeUInt32LE(12, READ + 12);
  img.writeUInt32LE(READ_DATA, READ + 16);
  img.write("/sys/3D/HOUSE.3DS\0", READ + 20);
  img.writeUInt32LE(7, START);
  img.write("/sys/DEMOS/PLASMA\0", START + 20);
  return [...img];
}

function serve(req, res) {
  const url = new URL(req.url, "http://localhost");
  const isBaseline = baseline && url.pathname.startsWith("/baseline/");
  const base = isBaseline ? baseline : root;
  const name = isBaseline ? url.pathname.slice("/baseline".length) : url.pathname;
  const absolute = path.resolve(base, "." + decodeURIComponent(name));
  if (!absolute.startsWith(base + path.sep) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", mime[path.extname(name)] || "application/octet-stream");
  res.setHeader("Content-Length", fs.statSync(absolute).size);
  fs.createReadStream(absolute).pipe(res);
}

async function newPage(browser, url, {fail = false, measure = false} = {}) {
  const context = await browser.newContext({viewport: {width: 1024, height: 768}});
  const page = await context.newPage();
  const requests = [];
  const pageErrors = [];
  const origin = new URL(url).origin;
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", req => requests.push(new URL(req.url()).pathname));
  await page.route("**/*", route => {
    const target = new URL(route.request().url());
    return target.origin !== origin || (fail && /\/launcher-root-3d-.*\.json$/.test(target.pathname))
      ? route.abort() : route.continue();
  });
  if (measure) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {offline: false, latency: 70, downloadThroughput: 400000, uploadThroughput: 300000});
  }
  await page.addInitScript(() => {
    const watchdog = setInterval(() => {
      const session = window.__app?.sessionManager;
      const taskbar = session?.processes?.find(p => !p.removed && p.displayPath?.toUpperCase() === "/SYS/@TASKBAR");
      if (taskbar?.displayReady && taskbar.emulator?.windowDefined) {
        window.__taskbarReadyMs = performance.now();
        clearInterval(watchdog);
      }
    }, 20);
  });
  await page.goto(url, {waitUntil: "domcontentloaded", timeout: 35000});
  await page.waitForFunction(() => window.__taskbarReadyMs > 0, null, {timeout: 35000});
  const clickAt = await page.evaluate(() => {
    const taskbar = window.__app.sessionManager.processes.find(p => p.displayPath?.toUpperCase() === "/SYS/@TASKBAR");
    const button = taskbar.emulator.buttons.find(b => b.x === 10 && b.y === 0);
    if (!button) throw new Error("Missing guest taskbar menu button");
    const r = taskbar.shellEl.getBoundingClientRect();
    return [r.left + button.x + button.width / 2, r.top + button.y + button.height / 2];
  });
  await page.mouse.click(...clickAt);
  await page.waitForFunction(() => window.__app.sessionManager.processes
    .some(p => p.displayPath?.toUpperCase() === "/SYS/@MENU" && p.displayReady), null, {timeout: 10000});
  const firstClickMs = await page.evaluate(() => performance.now());
  return {context, page, requests, pageErrors, firstClickMs};
}

async function verifyBoot(browser, origin, fail) {
  const {context, page, requests, pageErrors} = await newPage(browser, origin + "/launcher.html", {fail});
  try {
    assert(!requests.some(url => /launcher-root-.*\.json|builtin-root-data\.js/.test(url)), requests.join("\n"));
    const sizes = await page.evaluate(() => {
      const root = window.__app.browserFsRoot;
      const names = root.fileInfoProvider("/sys/3D", "list").entries.map(item => item.name);
      return {names, disk: root.fileCount, deferred: root.fileProvider("/sys/3D/HOUSE.3DS") === null};
    });
    assert(sizes.names.includes("HOUSE.3DS"));
    assert(sizes.disk > 100 && sizes.deferred);
    const pid = await page.evaluate(bytes => {
      const app = window.__app;
      app.loadImageFromBuffer("lazy-probe.kex", Uint8Array.from(bytes).buffer, "Regression");
      return app.launchCurrentImage().pid;
    }, guestProbe());
    await page.waitForFunction(({pid, result}) => window.__app.sessionManager.processByPid.get(pid)?.emulator.cpu.view.getUint32(result + 16, true) === 1,
      {pid, result: RESULT}, {timeout: 25000});
    const result = await page.evaluate(({pid, result, readData}) => {
      const app = window.__app;
      const view = app.sessionManager.processByPid.get(pid).emulator.cpu.view;
      const child = app.sessionManager.processByPid.get(view.getUint32(result + 8, true));
      return {readCode: view.getUint32(result, true), length: view.getUint32(result + 4, true), magic: view.getUint16(readData, true),
        childPath: child?.displayPath?.toUpperCase()};
    }, {pid, result: RESULT, readData: READ_DATA});
    assert.deepEqual(result, {readCode: 0, length: 12, magic: 0x4d4d, childPath: "/SYS/DEMOS/PLASMA"});
    assert.equal(requests.filter(url => /launcher-root-3d-.*\.json$/.test(url)).length, 1);
    assert.equal(requests.filter(url => /launcher-root-demos-.*\.json$/.test(url)).length, 1);
    assert.equal(requests.filter(url => /builtin-root-data\.js$/.test(url)).length, fail ? 1 : 0);
    assert.deepEqual(pageErrors, []);
    console.log(`PASS guest read and launch from cold optional groups (${fail ? "full-bundle recovery" : "normal"})`);
    if (!fail) {
      // Saving a bundled-disk change must not erase unopened payloads.
      const saved = await page.evaluate(() => {
        const root = window.__app.browserFsRoot;
        const code = root.mutationProvider("create-file", "/sys/LAZY-PROBE.TXT", {data: Uint8Array.of(42)});
        return code.errorCode;
      });
      assert.equal(saved, 0);
      await page.waitForFunction(() => Object.keys(localStorage).some(k => k.startsWith("kos-emu:builtin-root:")));
      await page.reload({waitUntil: "domcontentloaded"});
      await page.waitForFunction(() => window.__app?.browserFsRoot);
      const restored = await page.evaluate(async () => {
        const root = KosEmu.ui.browserFs.wrapWithHdMounts(window.__app.browserFsRoot);
        await root.prepareDeferredFile("/sys/GAMES/DINO");
        return {saved: root.fileProvider("/sys/LAZY-PROBE.TXT")?.[0], lazy: root.fileProvider("/sys/GAMES/DINO")?.length};
      });
      assert.deepEqual(restored, {saved: 42, lazy: 10119});
      console.log("PASS saved disk preserves unopened guest files after reload");
    }

  } finally { await context.close(); }
}

async function main() {
  stage();
  const server = http.createServer(serve);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({executablePath: process.env.KOS_CHROMIUM || undefined, args: ["--no-sandbox", "--enable-unsafe-swiftshader"]});
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    await verifyBoot(browser, origin, false);
    await verifyBoot(browser, origin, true);
    if (baseline) {
      const ms = {baseline: [], candidate: []};
      for (let i=0; i<3; i++) {
        for (const variant of i%2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
          const run = await newPage(browser, origin + (variant === "baseline" ? "/baseline" : "") + "/launcher.html", {measure: true});
          ms[variant].push([Math.round(await run.page.evaluate(() => window.__taskbarReadyMs)), Math.round(run.firstClickMs)]);
          console.log(variant, ms[variant].at(-1));
          await run.context.close();
        }
      }
      console.log("Cold [taskbar ready, first menu open] ms (400 kB/s, 70 ms latency):", JSON.stringify(ms));
    }
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exit(1); });
