# KolibriOS browser IDE

- **Assemble & Run** (Ctrl+Enter or Cmd+Enter) assembles the current editor contents and launches the resulting KolibriOS executable.
- **Debug** assembles the same source but pauses at the program entry point. Use **Step** to execute an x86 instruction and inspect the registers, or **Resume** to continue.
- **Stop** cancels a build or stops the program and its threads. Build output shows the actual FASM diagnostics; **Go to line** jumps to a reported source line. The Log shows emulator errors; Program debug output shows guest writes to KolibriOS Debug Board (system call 63.1).
- Each build uses an isolated RAM disk with `macros.inc`, `struct.inc` and `lang.inc`. The shipped FASM binary is unchanged. The plain editor works even when the optional CodeMirror CDN is unavailable.

Browser regression: `node tools/autotest-ide-browser.js` with Playwright and its Chromium installed. Set `KOS_CHROMIUM` to use an existing Chromium executable or `KOS_STATIC_ROOT` to test a built Pages directory.
