(function() {

  const examples = [
    {name: 'Hello World', file: 'hello.asm'},
    {name: 'GUI Template', file: 'template.asm'},
    {name: 'Text Demo', file: 'text.asm'},
    {name: 'Eyes Demo', file: 'eyes.asm'},
  ];

  const exampleSelect = document.getElementById('exampleSelect');
  const compileRunBtn = document.getElementById('compileRunBtn');
  const debugRunBtn = document.getElementById('debugRunBtn');
  const pauseBtn = document.getElementById('idePauseBtn');
  const stepBtn = document.getElementById('ideStepBtn');
  const statusEl = document.getElementById('ideStatus');
  const stopBtn = document.getElementById('ideStopBtn');
  const buildOutput = document.getElementById('buildOutput');
  const errorButton = document.getElementById('jumpToError');
  const sourceField = document.getElementById('source');
  const guestOutput = document.getElementById('guestOutput');
  const log = document.getElementById('log');

  let editor;
  let app;
  let build;
  let process;
  let errorLine;
  let errorSource;
  let markedLine;
  let paused = false;
  let debugBuffer = [];
  let debugDropped = 0;
  let debugTimer;
  let debugText = '';
  const decoder = new TextDecoder('ibm866');

  function setStatus(kind, text) {
    statusEl.dataset.state = kind;
    statusEl.textContent = text;
  }

  function clearMarker() {
    if (editor && markedLine !== undefined) editor.removeLineClass(markedLine, 'background', 'asm-error-line');
    markedLine = undefined;
    errorButton.hidden = true;
  }

  function sourceText() {
    return editor ? editor.getValue() : sourceField.value;
  }

  function initEditor() {
    if (typeof globalThis.CodeMirror !== 'function' ||
        typeof globalThis.CodeMirror.defineSimpleMode !== 'function') return;
    try {
      const builtins = new Set('org use32 use16 use64 align db dd dw dp dt rb rd rw rp rt include incbin macro end virtual repeat while if else match restore purge struc ends format section segment public extrn assume even times load store fixed float du ru rp display assert postpone namespace iterate rept irp irps calminstruction'.split(' '));
      const registers = new Set('eax ebx ecx edx esi edi esp ebp eip ax bx cx dx si di sp bp al ah bl bh cl ch dl dh sil dil bpl spl r8 r9 r10 r11 r12 r13 r14 r15 mm0 mm1 mm2 mm3 mm4 mm5 mm6 mm7 xmm0 xmm1 xmm2 xmm3 xmm4 xmm5 xmm6 xmm7 ymm0 ymm1 ymm2 ymm3 ymm4 ymm5 ymm6 ymm7 st0 st1 st2 st3 st4 st5 st6 st7 cr0 cr1 cr2 cr3 cr4 dr0 dr1 dr2 dr3 dr4 dr5 dr6 dr7'.split(' '));
      const instructions = new Set('mov add sub mul div imul idiv inc dec and or xor not neg shl shr sal sar rol ror rcl rcr push pop pusha popa pushf popf pushad popad call ret retf retn jmp je jne jz jnz jg jl jge jle ja jb jae jbe jo jno js jns jp jnp jcxz jecxz loop loope loopne int into int3 syscall sysenter sysexit cmp test xchg cmpxchg xadd bsf bsr lea nop hlt cli sti cld std cmc clc stc lahf sahf cbw cwd cdq cwde cdqe movsb movsw movsd movsq stosb stosw stosd stosq lodsb lodsw lodsd lodsq scasb scasw scasd scasq cmpsb cmpsw cmpsd cmpsq insb insw insd outsb outsw outsd rep repe repne repz repnz enter leave bound invlpg cpuid rdtsc rdtscp rdmsr wrmsr rdpmc in out fadd fsub fmul fdiv fcom fcomp fcompp fild fist fistp fld fst fstp fldz fld1 fldpi fchs fabs fsqrt frndint fpatan fptan fprem fprem1 f2xm1 fyl2x fyl2xp1 fscale fsin fcos fsincos fxch fxam fincstp fdecstp fstenv fldenv fsave frstor fstsw fstcw fldcw wait fnop fclex emms pause bswap bt bts btr btc sete setne setz setnz setg setl setge setle seta setb setae setbe seto setno sets setns'.split(' '));

      CodeMirror.defineSimpleMode('fasm', {
        start: [
          { regex: /;.*$/, token: 'comment' },
          { regex: /0x[0-9a-fA-F]+/, token: 'number' },
          { regex: /\d+/, token: 'number' },
          { regex: /'[^']*'/, token: 'string' },
          { regex: /"[^"]*"/, token: 'string' },
          { regex: /[a-zA-Z_.][\w.]*:/, token: 'tag' },
          {
            regex: /[a-zA-Z_.][\w.]*/,
            token: function(match) {
              var word = match[0].toLowerCase().replace(/\s+/g, '_');
              if (builtins.has(word)) return 'builtin';
              if (registers.has(word)) return 'variable-2';
              if (instructions.has(word)) return 'keyword';
              return 'variable';
            }
          }
        ],
        meta: { lineComment: ';' }
      });

      editor = CodeMirror.fromTextArea(sourceField, {
        mode: 'fasm',
        theme: 'monokai',
        lineNumbers: true,
        indentUnit: 2,
        tabSize: 2,
        matchBrackets: true,
        viewportMargin: 30
      });

      editor.on('change', clearMarker);
    } catch (error) {
      console.warn('Using the plain assembly editor:', error);
    }
  }

  function showBuild(kind, text, diagnostics, snapshot) {
    setStatus(kind, text);
    buildOutput.textContent = diagnostics || text;
    if (kind !== 'build-error') return;
    const match = diagnostics?.match(/source\.asm\s*\[(\d+)\]/i);
    if (!match || snapshot !== sourceText()) return;
    errorLine = Number(match[1]) - 1;
    if (errorLine < 0 || errorLine >= snapshot.split(/\r?\n/).length) return;
    errorSource = snapshot;
    errorButton.hidden = false;
    errorButton.textContent = `Go to line ${errorLine + 1}`;
    if (editor) {
      markedLine = errorLine;
      editor.addLineClass(markedLine, 'background', 'asm-error-line');
    }
  }

  function jumpToError() {
    if (errorSource !== sourceText()) return;
    if (editor) {
      editor.setCursor(errorLine, 0);
      editor.scrollIntoView({line: errorLine, ch: 0}, 80);
      editor.focus();
    } else {
      const lines = sourceField.value.split('\n');
      const start = lines.slice(0, errorLine).reduce((sum, line) => sum + line.length + 1, 0);
      sourceField.focus();
      sourceField.setSelectionRange(start, start + lines[errorLine].length);
      sourceField.scrollTop = Math.max(0, errorLine * 20 - 40);
    }
  }

  function flushDebug() {
    clearTimeout(debugTimer);
    debugTimer = undefined;
    if (!debugBuffer.length && !debugDropped) return;
    debugText = (debugText + decoder.decode(Uint8Array.from(debugBuffer)).replace(/\r\n?/g, '\n') +
      (debugDropped ? `\n[${debugDropped} debug bytes omitted]\n` : '')).slice(-48000);
    debugBuffer = [];
    debugDropped = 0;
    guestOutput.textContent = debugText;
    guestOutput.scrollTop = guestOutput.scrollHeight;
  }

  function connectApp() {
    app = window.__app;
    if (!app) {
      setStatus('runtime-error', 'The emulator did not initialize.');
      return;
    }
    const manifest = globalThis.KosEmu.assets?.builtinKolibriRoot;
    if (manifest) {
      app.browserFsRoot = KosEmu.ui.bundledRoot.createBundledRoot(manifest, {persistent: false});
      app.updateSessionState();
    }
    const session = app.sessionManager;
    const writeBoardByte = session.writeDebugBoardByte.bind(session);
    session.writeDebugBoardByte = (byte, guest) => {
      if (process && guest?.processId && session.processByPid.get(guest.processId)?.threadGroupId === process.threadGroupId) {
        if (debugBuffer.length < 8192) debugBuffer.push(byte & 255);
        else debugDropped++;
        debugTimer ??= setTimeout(flushDebug, 60);
      }
      return writeBoardByte(byte, guest);
    };
    new MutationObserver(() => { log.scrollTop = log.scrollHeight; }).observe(log, {childList: true});
    compileRunBtn.disabled = debugRunBtn.disabled = false;
    setStatus('ready', 'Ready');
  }

  function stopProgram() {
    const current = process;
    process = null;
    if (current) {
      for (const member of [...app.sessionManager.processes]) {
        if (member.threadGroupId === current.threadGroupId) member.stop('stopped');
      }
    }
    paused = false;
    syncControls();
    app.updateSessionState();
  }

  function stop() {
    if (build) {
      build.abort();
      stopBtn.disabled = true;
      return;
    }
    stopProgram();
    flushDebug();
    stopBtn.disabled = true;
    setStatus('ready', 'Program stopped');
  }

  function controlTarget() {
    return process && !process.stopped && !process.removed && process.emulator.cpu ? process.emulator : null;
  }

  function syncControls() {
    const target = controlTarget();
    pauseBtn.disabled = !target;
    pauseBtn.textContent = paused && target ? 'Resume' : 'Pause';
    stepBtn.disabled = !target || !paused;
  }

  function togglePause(forcePause = !paused) {
    const emu = controlTarget();
    if (!emu) return;
    paused = forcePause;
    emu.running = !paused;
    if (paused) emu.cancelScheduledStep();
    else emu.scheduleStep(0);
    setStatus(paused ? 'paused' : 'running', paused ? 'Paused (Step or Resume)' : 'Program running');
    syncControls();
    app.updateRegisters();
  }

  function step() {
    const emu = controlTarget();
    if (!paused || !emu) return;
    const reg = KosEmu.emu.REG;
    const ip = emu.readReg(reg.EIP) >>> 0;
    emu.running = true;
    try {
      if (emu.isDirectSyscallInstruction(ip)) {
        emu.repeatCurrentInstruction = false;
        emu.handleSyscall();
        if (!emu.repeatCurrentInstruction && emu.cpu) emu.writeReg(reg.EIP, (ip + 2) >>> 0);
        emu.repeatCurrentInstruction = false;
      } else if (!emu.executeBasicBlockInstruction(ip)) {
        emu.handleUnknownOpcodeAt(ip);
      }
    } catch (error) {
      app.log(`Interpreter error at 0x${ip.toString(16)}: ${error.message}`);
      emu.emitStopped('runtime-error');
    } finally {
      emu.running = false;
      emu.cancelScheduledStep();
      syncControls();
      app.updateRegisters();
    }
  }

  async function compileAndRun(startPaused = false) {
    if (!app || build) return;
    const snapshot = sourceText();
    stopProgram();
    flushDebug();
    debugText = '';
    guestOutput.textContent = 'No debug output yet.';
    app.logLines.length = 0;
    log.textContent = 'Waiting for the program…';
    clearMarker();
    const controller = new AbortController();
    build = controller;
    compileRunBtn.disabled = debugRunBtn.disabled = true;
    stopBtn.disabled = false;
    showBuild('building', 'Assembling in the background…');
    try {
      const {buffer, diagnostics} = await KosEmu.ideAssemble(snapshot, controller.signal);
      buildOutput.textContent = diagnostics || `Assembled ${buffer.byteLength} bytes.`;
      controller.signal.throwIfAborted();
      try {
        app.loadImageFromBuffer('compiled.kex', buffer, 'Built');
        const launched = app.launchCurrentImage();
        if (!launched) throw new Error('No program was launched.');
        process = launched;
        const onStopped = process.emulator.onStopped;
        process.emulator.onStopped = reason => {
          flushDebug();
          if (process === launched) {
            stopBtn.disabled = false;
            if (reason === 'terminated' || reason === 'stopped') {
              setStatus('ready', reason === 'terminated' ? 'Program exited' : 'Program stopped');
              if (reason === 'terminated') {
                stopBtn.disabled = !app.sessionManager.processes.some(member =>
                  member !== launched && !member.removed && member.threadGroupId === launched.threadGroupId);
              }
            } else {
              const last = app.logLines.findLast(line => /Interpreter error|Unhandled opcode|Unknown opcode|unsupported|invalid|fault/i.test(line));
              const ip = launched.emulator.readReg(KosEmu.emu.REG.EIP) >>> 0;
              const detail = `Execution stopped: ${reason} (EIP 0x${ip.toString(16)}).`;
              app.log(detail);
              setStatus('runtime-error', last?.replace(/^\[\d\d:\d\d:\d\d\] /, '') || detail);
            }
          }
          onStopped?.(reason);
          paused = false;
          syncControls();
        };
        if (startPaused) togglePause(true);
        else {
          setStatus('running', 'Program running');
          syncControls();
        }
      } catch (error) {
        app.log(`Run failed: ${error.message}`);
        setStatus('runtime-error', `Run failed: ${error.message}`);
      }
    } catch (error) {
      if (controller.signal.aborted) showBuild('ready', 'Build cancelled');
      else showBuild('build-error', error.message, error.diagnostics, snapshot);
    } finally {
      build = null;
      compileRunBtn.disabled = debugRunBtn.disabled = false;
      stopBtn.disabled = !process || process.removed;
    }
  }

  function init() {
    initEditor();
    exampleSelect.add(new Option('Load an example…', ''));
    exampleSelect.disabled = true;
    examples.forEach((example, i) => {
      const option = new Option(example.name, String(i));
      option.disabled = true;
      exampleSelect.add(option);
    });
    function loadExample() {
      if (!exampleSelect.value) return;
      const example = examples[Number(exampleSelect.value)];
      if (typeof example?.source !== 'string') return;
      clearMarker();
      if (editor) editor.setValue(example.source);
      else sourceField.value = example.source;
    }
    void Promise.allSettled(examples.map(async (example, i) => {
      const response = await fetch(`examples/${example.file}`);
      if (!response.ok) throw new Error(`Sample ${example.file} not available`);
      example.source = await response.text();
      exampleSelect.options[i + 1].disabled = false;
    })).then(() => {
      const i = examples.findIndex(example => example.source);
      if (i < 0) return;
      exampleSelect.disabled = false;
      if (!sourceText()) {
        exampleSelect.value = String(i);
        loadExample();
      }
    });
    exampleSelect.addEventListener('change', loadExample);
    sourceField.addEventListener('input', clearMarker);
    errorButton.addEventListener('click', jumpToError);
    compileRunBtn.addEventListener('click', () => void compileAndRun());
    debugRunBtn.addEventListener('click', () => void compileAndRun(true));
    pauseBtn.addEventListener('click', () => togglePause());
    stepBtn.addEventListener('click', step);
    stopBtn.addEventListener('click', stop);
    document.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.repeat) {
        event.preventDefault();
        void compileAndRun();
      }
    });
    connectApp();
  }

  window.addEventListener('DOMContentLoaded', init, {once: true});
})();
