"use strict";

// Offline baseline for a clean checkout: use only known, bundled fixtures.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

require("../assets_kolibrios/builtin-root-data.js");
const bundle = globalThis.KosEmu.assets.builtinKolibriRoot;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "kolibri-compat-"));
const checks = [
  ["system timer units", "time-counter", []],
  ["CPU code-cache invalidation", "code-cache-invalidation", []],
  ["CALC: multiply using mouse", "calc-ui", ["CALC", "7000"]],
  ["CALC: multiply using keyboard", "calc-keyboard", ["CALC", "7000"]],
  ["SCANCODE extended keys, LINES F2, and ZKEY launch", "keyboard-apps", [work]],
];

try {
  // Extract only the fixed app allowlist. Do not mount the checkout or a
  // host OS folder as the guest filesystem.
  for (const name of ["CALC", "DEVELOP/SCANCODE", "GAMES/LINES", "ZKEY"]) {
    const entry = bundle.files.find(file => file.path === "/" + name);
    if (!entry) throw new Error("Missing bundled /" + name);
    const bytes = Buffer.from(entry.base64, "base64");
    if (bytes.length !== entry.size || !bytes.length) throw new Error("Invalid bundled /" + name);
    const target = path.join(work, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: "wx" });
  }
  const executable = path.join(work, "CALC");

  let passed = 0;
  for (const [label, script, args] of checks) {
    const run = spawnSync(process.execPath, [
      path.join(__dirname, "autotest-" + script + ".js"),
      ...args.map(arg => arg === "CALC" ? executable : arg),
    ], {
      cwd: work,
      env: { ...process.env, KOS_ROOT: work },
      encoding: "utf8",
      timeout: 15000,
    });
    if (run.status === 0) {
      passed++;
      console.log("PASS " + label);
      process.stdout.write(run.stdout || "");
    } else {
      console.error("FAIL " + label + ": " + (run.error?.message || run.signal || run.status));
      process.stderr.write((run.stderr || run.stdout || "").slice(0, 4000));
    }
  }
  console.log(passed + "/" + checks.length + " checks passed; this is not full ABI or application coverage.");
  if (passed !== checks.length) process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
