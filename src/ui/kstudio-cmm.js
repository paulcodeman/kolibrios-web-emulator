(() => {
  "use strict";
  const SOURCE_MAX = 128 * 1024;
  const OUTPUT_MAX = 4 * 1024 * 1024;
  const toolchainUrl = new URL("../../assets_kolibrios/kstudio-cmm-data.js", document.currentScript.src);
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

  function mountRunRoot(app, skinId) {
    const { KosEmu } = globalThis;
    const manifest = KosEmu.assets?.builtinKolibriRoot;
    if (!manifest) throw new Error("Bundled KolibriOS filesystem is missing.");
    const path = "/sys/KSTUDIO.SKN";
    let skin = null;
    if (skinId !== null && skinId !== undefined && skinId !== "") {
      const assets = KosEmu.assets;
      const skins = assets?.kstudioSkins;
      if (assets?.kstudioLegacySkinIndices && /^\d{1,3}$/.test(skinId)) {
        // Only the exact original ISO can safely interpret an old tab's position.
        skin = skins?.[Number(skinId)];
      } else {
        skin = skins?.find(theme => theme.id === skinId);
      }
      if (!skin) throw new Error("The selected KolibriOS skin changed. Save your project and reload KStudio.");
    }
    app.browserFsRoot = KosEmu.ui.bundledRoot.createBundledRoot(manifest, { persistent: false });
    if (skin) {
      const data = Uint8Array.from(atob(skin.base64), ch => ch.charCodeAt(0));
      if (app.browserFsRoot.mutationProvider("create-file", path, {data}).errorCode ||
          app.sessionManager.setSystemSkinPath(path) !== 0) {
        throw new Error("Could not activate the selected KolibriOS skin.");
      }
    }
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
        const buffer = await compile(app, data);
        if (data.run) {
          mountRunRoot(app, new URL(location.href).searchParams.get("kstudio-skin"));
          app.loadImageFromBuffer("app.kex", buffer, "Built by C--");
          app.launchCurrentImage();
          reply({ ok: true });
        } else {
          reply({ ok: true, buffer }, [buffer]);
        }
      } catch (error) {
        reply({ ok: false, error: String(error.message || error).slice(0, 2048) });
      }
    });
  }

  globalThis.KosEmu.ui.installKStudioCmm = install;
  globalThis.KosEmu.ui.mountKStudioRunRoot = mountRunRoot;
})();
