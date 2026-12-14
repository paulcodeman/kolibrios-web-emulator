"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {HeadlessUiHarness, loadKosRuntime} = require("./ui-harness");
const runtime = loadKosRuntime();
require("../src/ui/fs-root.js");
require("../assets_kolibrios/builtin-root-data.js");
const manifest = runtime.assets.builtinKolibriRoot;
const book = "/tmp0/1/FB2-SMOKE.FB2";
const xml='<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><genre>sf</genre><author><nickname>Fixture</nickname></author><book-title>Тест Ёж</book-title><lang>ru</lang></title-info><document-info><author><nickname>Fixture</nickname></author><date>2026-12-14</date><id>fb2-smoke</id><version>1.0</version></document-info></description><body><section><title><p>ПЕРВАЯ СТРАНИЦА</p></title>'+Array.from({length:96},(_,i)=>'<p>'+String(i+1).padStart(3,"0")+' — Ёж читает книгу. Съешь ещё этих мягких французских булок.</p>').join("")+'</section><section><title><p>КОНЕЦ КНИГИ</p></title><p>Последняя строка.</p></section></body></FictionBook>';

// Crop out the caption, toolbar, and scrollbar: a spawn or loading frame is
// not a successful book open. The pinned fixture renders its numbered text.
const first = "7d838b0c44f58378f1186997cc4da05a225da2052ea1bd9e799efefb330c4fdf";
const second = "d0bb9c6755d887bff4993980e7f8843706a713757db25459fdeac84bdfaea47a";
function contentHash(surface) {
  const hash = createHash("sha256");
  for (let y=65; y<735; y++) {
    const row = y*surface.width;
    const pixels = surface.buffer32.subarray(row+8,row+608);
    hash.update(Buffer.from(pixels.buffer,pixels.byteOffset,pixels.byteLength));
  }
  return hash.digest("hex");
}

class ReaderHarness extends HeadlessUiHarness {
  constructor(cpuBackend) {
    super({width:1024,height:768,cpuBackend});
    this.root = runtime.ui.bundledRoot.createBundledRoot(manifest,{persistent:false});
    this.clock = 1788000000000;
    this.created = [];
  }
  installHooks(process) {
    super.installHooks(process);
    const emulator = process.emulator;
    emulator.fileProvider = this.root.fileProvider;
    emulator.fileInfoProvider = this.root.fileInfoProvider;
    emulator.fileMutationProvider = this.root.mutationProvider;
    emulator.scheduleStep = () => {};
    emulator.getWallClockMs = () => this.clock;
    this.created.push(process);
  }
  advance() {
    for (const {emulator} of this.processes.slice()) {
      if (!emulator.running) continue;
      emulator._perfCalibrated = true;
      emulator.maxInstructions = emulator.backgroundMaxInstructions = 500001;
      if (!emulator.waitEventDeadlineAt || emulator.waitEventDeadlineAt <= this.clock) {
        emulator.step();
      }
    }
    this.clock += 20;
  }
}

function verify(cpuBackend) {
  const h = new ReaderHarness(cpuBackend);
  const now = Date.now;
  const fetch = globalThis.fetch;
  try {
    assert.equal(h.root.mutationProvider("create-file",book,{data:Buffer.from(xml)}).errorCode,0);
    Date.now = () => h.clock;
    globalThis.fetch = () => Promise.reject(new Error("Offline book fixture"));
    const path = "/FB2READ";
    const file = manifest.files.find(file=>file.path===path);
    const bytes = Uint8Array.from(Buffer.from(file.base64,"base64"));
    const image = runtime.parseKex(bytes.buffer,"FB2READ");
    const parent = h.createProcess({image,fileName:"FB2READ",targetPath:path,processPath:"/sys"+path,
      processArgs:book,pid:h.nextPid++,slot:h.nextSlot++});
    let lastPresent = 0;
    const waitFor = (expected, limit) => {
      for (let i=0; i<limit; i++) {
        h.advance();
        assert(parent.emulator.running, parent.logs.slice(-5).join("\n"));
        if (parent.presentCount===lastPresent) continue;
        lastPresent = parent.presentCount;
        if (parent.surface.width>=608 && parent.surface.height>=735 &&
            contentHash(parent.surface)===expected) return;
      }
      assert.fail("Did not render the expected numbered FB2 text");
    };
    waitFor(first,1600);
    assert(h.created.some(p=>p!==parent&&p.emulator.lastStopReason==="terminated"));
    parent.emulator.queueKeyEvent(0,81,0,false);
    waitFor(second,500);
    parent.emulator.queueKeyEvent(0,73,0,false);
    waitFor(first,500);
    if(cpuBackend==="auto") assert(parent.emulator.wasmLoopIterations>0);
    console.log("PASS",cpuBackend,"FB2 text and PageDown/PageUp round trip");
  } finally {
    Date.now = now;
    globalThis.fetch = fetch;
    h.close();
  }
}

for (const backend of process.argv.includes("--auto") ? ["auto"] :
  process.argv.includes("--js") ? ["js"] : ["js","auto"]) verify(backend);
