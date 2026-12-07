(() => {
  "use strict";
  const SOURCE_MAX = 128 * 1024;
  const OUTPUT_MAX = 4 * 1024 * 1024;
  const candidateRevision = document.querySelector('meta[name="kstudio-cmm-revision"]')?.content;
  // Without a Pages revision (e.g. development or mixed deployment), always compile.
  const revision = /^[0-9a-f]{64}$/.test(candidateRevision) ? candidateRevision : '';
  const toolchainUrl = new URL("../../assets_kolibrios/kstudio-cmm-data.js", document.currentScript.src);
  if (revision) toolchainUrl.searchParams.set("revision", revision);
  let toolchainPromise;
  function loadToolchain() {
    return toolchainPromise ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = toolchainUrl.href;
      script.onload = () => {
        const files = globalThis.KosEmu.assets?.kstudioCmmToolchain;
        if (!Array.isArray(files)) return reject(new Error("C-- toolchain is missing."));
        resolve(files);
      };
      script.onerror = () => reject(new Error("Could not load the C-- toolchain."));
      document.head.append(script);
    });
  }

  function encodeGuestSource(text) {
    // The pinned C-- toolchain passes string literal bytes to KolibriOS, whose
    // generated window and control drawing calls use the native CP866 charset.
    const map = new Map(Array.from(new TextDecoder("ibm866").decode(
      Uint8Array.from({ length: 128 }, (_, i) => i + 128)
    )).map((character, i) => [character, i + 128]));
    const out = [];
    for (const character of text) {
      const code = character.codePointAt(0);
      if (code > 0 && code < 128) out.push(code);
      else if (map.has(character)) out.push(map.get(character));
      else throw new Error("Unsupported character in C-- source: " + JSON.stringify(character));
    }
    return Uint8Array.from(out);
  }

  async function compile(app, request) {
    const { KosEmu } = globalThis;
    // The pinned compiler recognizes CRLF line boundaries for // comments and diagnostics.
    const source = encodeGuestSource(request.source.replace(/\r\n|\r|\n/g, "\r\n"));
    if (!source.byteLength || source.byteLength > SOURCE_MAX) throw new Error("Source must be 1–128 KiB.");
    const files = await loadToolchain();
    const root = KosEmu.ui.bundledRoot.createBundledRoot({ label: "C-- build (memory only)", files }, { persistent: false });
    // The compiler gets only this fresh guest disk. There is no host mount or async backing store.
    app.browserFsRoot = {
      summaryText: () => root.summaryText(),
      fileProvider: root.fileProvider.bind(root),
      fileInfoProvider: root.fileInfoProvider.bind(root),
      mutationProvider: root.mutationProvider.bind(root)
    };
    const sourcePath = "/sys/develop/c--/source";
    try {
      if (root.mutationProvider("create-file", sourcePath + ".c", { data: source }).errorCode) {
        throw new Error("Could not write source to the temporary disk.");
      }
      const proc = app.sessionManager.launchPath("/kolibrios/develop/c--/c--", {
        processArgs: "-D=LANG_ENG -IP=/kolibrios/develop/lib/ source.c"
      });
      const deadline = performance.now() + 40000;
      while (!proc.stopped && app.sessionManager.processByPid.has(proc.pid)) {
        if (performance.now() > deadline) throw new Error("C-- build timed out.");
        await new Promise(resolve => setTimeout(resolve, 80));
      }
      const bytes = root.fileProvider(sourcePath + ".com");
      if (!bytes?.length || bytes.length > OUTPUT_MAX) {
        const detail = root.fileProvider(sourcePath + ".err");
        const diagnostic = detail?.length ? new TextDecoder("ibm866").decode(detail.subarray(0, 2048)).trim() : "";
        throw new Error(diagnostic || "C-- did not produce a valid executable. Check the compiler output.");
      }
      const buffer = bytes.slice().buffer;
      KosEmu.parseKex(buffer, "app.kex");
      return buffer;
    } finally {
      app.sessionManager.stopAllProcesses("stopped");
      app.browserFsRoot = null;
    }
  }

  function mountRunRoot(app) {
    const { KosEmu } = globalThis;
    const manifest = KosEmu.assets?.builtinKolibriRoot;
    if (!manifest) throw new Error("Bundled KolibriOS filesystem is missing.");
    app.browserFsRoot = KosEmu.ui.bundledRoot.createBundledRoot(manifest, { persistent: false });
    app.updateFsRootStatus();
  }

  function install(app) {
    if (window.parent === window) return;
    let used = false;
    const hostOrigin = location.origin;
    addEventListener("message", async event => {
      if (event.source !== parent || event.origin !== hostOrigin || used) return;
      const data = event.data;
      if (data?.type !== "kstudio-cmm-request" || typeof data.id !== "string" ||
          typeof data.source !== "string" || data.source.length > SOURCE_MAX || typeof data.run !== "boolean") return;
      used = true;
      const reply = (fields, transfer = []) => parent.postMessage({ type: "kstudio-cmm-result", id: data.id, ...fields }, hostOrigin, transfer);
      try {
        const candidate = data.reuse;
        let buffer, reused = false;
        if (revision && candidate?.revision === revision && candidate.source === data.source &&
            candidate.buffer instanceof ArrayBuffer && candidate.buffer.byteLength >= 36 &&
            candidate.buffer.byteLength <= OUTPUT_MAX) {
          try {
            globalThis.KosEmu.parseKex(candidate.buffer, "app.kex");
            buffer = candidate.buffer;
            reused = true;
          } catch {
            // Discard a malformed cached executable rather than trying to run it.
          }
        }
        if (!buffer) {
          if (candidate) parent.postMessage({type:"kstudio-cmm-progress",id:data.id,phase:"compiling"}, hostOrigin);
          buffer = await compile(app, data);
        }
        if (data.run) {
          mountRunRoot(app);
          app.loadImageFromBuffer("app.kex", buffer, reused ? "Reusing unchanged C-- build" : "Built by C--");
          app.launchCurrentImage();
        }
        if (!data.run || revision) {
          // The running image gets its own storage; transferring this reply must not detach it.
          const replyBuffer = data.run ? buffer.slice(0) : buffer;
          reply({ok: true, buffer: replyBuffer, revision, reused}, [replyBuffer]);
        } else reply({ok: true});
      } catch (error) {
        reply({ ok: false, error: String(error.message || error).slice(0, 2048) });
      }
    });
  }

  globalThis.KosEmu.ui.installKStudioCmm = install;
  globalThis.KosEmu.ui.mountKStudioRunRoot = mountRunRoot;
})();
