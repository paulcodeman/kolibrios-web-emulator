(() => {
  "use strict";
  const SOURCE = "/tmp0/1/source.asm";
  const OUTPUT = "/tmp0/1/out.kex";
  const MAX_SOURCE = 128 * 1024;
  const MAX_OUTPUT = 4 * 1024 * 1024;
  const MAX_LOG = 8192;
  const localUrl = new URL(".", document.currentScript.src);
  let inputs;

  async function fetchBytes(name) {
    const url = new URL(name, localUrl);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${name} (HTTP ${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }

  function buildError(message, diagnostics = "") {
    return Object.assign(new Error(message), {diagnostics});
  }

  async function assemble(text, signal) {
    const source = new TextEncoder().encode(text.replace(/\r\n|\r|\n/g, "\r\n"));
    if (!text.trim() || source.length > MAX_SOURCE) {
      throw buildError("Enter assembly source between 1 byte and 128 KiB.");
    }
    inputs ??= Promise.all([
      fetchBytes("fasm.kex"),
      ...["macros.inc", "struct.inc", "lang.inc"].map(file => fetchBytes("includes/" + file))
    ]).catch(error => {
      inputs = null;
      throw error;
    });
    const [compiler, macros, structs, lang] = await inputs;
    signal?.throwIfAborted();

    const { KosEmu } = globalThis;
    const root = KosEmu.ui.bundledRoot.createBundledRoot({label: "IDE build", files: []}, {persistent: false});
    for (const [file, data] of [[SOURCE, source], ["/tmp0/1/macros.inc", macros],
      ["/tmp0/1/struct.inc", structs], ["/tmp0/1/lang.inc", lang]]) {
      if (root.mutationProvider("create-file", file, {data}).errorCode !== 0) {
        throw buildError(`Could not write ${file} on the temporary build disk.`);
      }
    }

    const output = [];
    let omitted = false;
    let fault = "";
    const emulator = new KosEmu.Emulator(KosEmu.createHeadlessSurface(1, 1), message => {
      if (/^(Interpreter error|Unhandled opcode)/i.test(message)) fault = message;
    });
    emulator.processPathOverride = "/sys/DEVELOP/FASM";
    // The native port treats a leading '/' as a GUI launch. It expects
    // comma-separated input, output and directory (including trailing slash).
    emulator.processArgs = "source.asm,out.kex,/tmp0/1/";
    emulator.fileProvider = root.fileProvider.bind(root);
    emulator.fileInfoProvider = root.fileInfoProvider.bind(root);
    emulator.fileMutationProvider = root.mutationProvider.bind(root);
    emulator.writeDebugBoardByte = value => {
      if (output.length < MAX_LOG) output.push(value & 255);
      else omitted = true;
      return true;
    };
    const diagnostics = () => new TextDecoder("ibm866").decode(Uint8Array.from(output))
      .replace(/\x00/g, "").replace(/\r\n?|\n/g, "\n").trim() + (omitted ? "\n[More FASM output omitted]" : "");
    emulator.load(KosEmu.parseKex(compiler.buffer, "FASM"));
    const reason = await new Promise((resolve, reject) => {
      const stop = () => emulator.stop("cancelled");
      const timeout = setTimeout(() => emulator.stop("timeout"), 30000);
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", stop);
      };
      emulator.onStopped = reason => {
        cleanup();
        resolve(reason);
      };
      signal?.addEventListener("abort", stop, {once: true});
      try {
        signal?.throwIfAborted();
        emulator.run();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    signal?.throwIfAborted();
    if (reason !== "terminated") {
      throw buildError(reason === "timeout" ? "FASM build timed out." : (fault || `FASM stopped: ${reason}.`), diagnostics());
    }
    const bytes = root.fileProvider(OUTPUT);
    if (!bytes?.length) throw buildError("Assembly failed.", diagnostics());
    if (bytes.length > MAX_OUTPUT) throw buildError("The generated executable exceeds 4 MiB.", diagnostics());
    const buffer = bytes.slice().buffer;
    try {
      KosEmu.parseKex(buffer, "compiled.kex");
    } catch (error) {
      throw buildError(`FASM output is not a KolibriOS executable: ${error.message}`, diagnostics());
    }
    return {buffer, diagnostics: diagnostics()};
  }

  globalThis.KosEmu.ideAssemble = assemble;
})();
