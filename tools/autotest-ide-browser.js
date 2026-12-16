"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(process.env.KOS_STATIC_ROOT || path.join(__dirname, ".."));
const mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"};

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

function kex(body) {
  return `use32
org 0
db 'MENUET01'
dd 1, start_code, end_image, 0x10000, 0xfff0, 0, 0
start_code:
${body}
end_image:`;
}

async function main() {
  const server = http.createServer(serve);
  let browser;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch({executablePath: process.env.KOS_CHROMIUM || undefined,
      args: ["--no-sandbox", "--enable-unsafe-swiftshader"]});
    const page = await browser.newPage({viewport: {width: 1250, height: 800}});
    const exceptions = [];
    page.on("pageerror", error => exceptions.push(error.message));
    // Exercise the standalone editor even if all external CDNs are offline.
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/ide/index.html");
    const status = page.locator("#ideStatus");
    const source = page.locator("#source");
    const build = page.locator("#buildOutput");
    const run = page.locator("#compileRunBtn");
    const stop = page.locator("#ideStopBtn");
    async function waitState(state) {
      await page.waitForFunction(value => document.querySelector("#ideStatus").dataset.state === value,
        state, {timeout: 35000}).catch(async error => { throw new Error(`Waiting for ${state}: ${await status.textContent()} | ${await build.textContent()}`, {cause: error}); });
    }
    await page.waitForFunction(() => !document.querySelector("#exampleSelect").disabled);
    await page.evaluate(() => {
      const session = window.__app.sessionManager;
      const register = session.registerProcess.bind(session);
      window.ideLaunches = [];
      session.registerProcess = process => {
        window.ideLaunches.push(process.displayPath);
        return register(process);
      };
    });

    for (const [index, title] of ["Hello", "Template", "Text Demo", ""].entries()) {
      await page.selectOption("#exampleSelect", String(index));
      await run.click();
      await waitState("running");
      assert.match(await build.textContent(), /flat assembler[\s\S]+\d+ bytes\./i);
      await page.waitForFunction(title => window.__app.sessionManager.getActiveProcess()?.displayReady === true &&
        window.__app.sessionManager.getActiveProcess()?.emulator.windowTitle === title, title);
    }
    assert.deepEqual(await page.evaluate(() => window.ideLaunches), Array(4).fill("compiled.kex"));
    console.log("PASS all four templates compile and launch without a FASM window");

    await source.fill("use32\norg 0\nnot_an_opcode eax");
    await run.click();
    await waitState("build-error");
    assert.match(await build.textContent(), /source\.asm \[3\][\s\S]*illegal instruction/i);
    await page.getByRole("button", {name: "Go to line 3"}).click();
    assert.equal(await source.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd)), "not_an_opcode eax");
    assert.equal(await page.evaluate(() => window.ideLaunches.length), 4, "failed assembly must not run stale output");

    await source.fill(kex("mov eax, 42\ninc eax\nmov eax,63\nmov ebx,1\nmov ecx,'A'\nint 0x40\nmov ecx,10\nint 0x40\nor eax,-1\nint 0x40"));
    await page.getByRole("button", {name: "Debug", exact: true}).click();
    await waitState("paused");
    await page.getByRole("button", {name: "Step", exact: true}).click();
    await page.waitForFunction(() => document.querySelector("#regs").textContent.includes("EAX=0000002a"));
    await page.getByRole("button", {name: "Step", exact: true}).click();
    await page.waitForFunction(() => document.querySelector("#regs").textContent.includes("EAX=0000002b"));
    await page.getByRole("button", {name: "Resume", exact: true}).click();
    await page.waitForFunction(() => document.querySelector("#ideStatus").textContent === "Program exited");
    assert.match(await page.locator("#guestOutput").textContent(), /^A\n/);
    console.log("PASS source line, no stale output, pause at entry, single-step and program debug output");

    await source.fill(kex("ud2"));
    await run.click();
    await waitState("runtime-error");
    assert.match(await status.textContent(), /opcode|invalid|execution stopped|fault/i);
    assert.doesNotMatch(await build.textContent(), /error:/i);
    await stop.click();
    assert.equal(await status.textContent(), "Program stopped");

    await page.selectOption("#exampleSelect", "1");
    await source.focus();
    await source.press("Control+Enter");
    await waitState("running");
    await stop.click();
    await page.waitForFunction(() => !window.__app.sessionManager.hasProcesses());
    assert.deepEqual(exceptions, []);
    console.log("PASS runtime faults are separate from assembly errors; restart and Stop work");
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
