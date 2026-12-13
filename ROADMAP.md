# Roadmap

Goal: Run KolibriOS 32-bit .kex apps in the browser using a JS x86 interpreter and sysfuncs.txt (int 0x40) with a static, no-server UI.

## Milestone 0 - Discovery
- Confirm .kex format details from upstream sources (MENUET01 header, version 1/2, KX extension).
- Document packing (KPCK/kpack) and decide initial support strategy (detect vs unpack).
- Define ABI details: entry point, stack/heap layout, memory map, alignment.
- Build a minimal syscall set from sysfuncs.txt needed for window + text + events.
- Pick 2-3 small test apps and record expected behavior.

## Milestone 1 - Browser Skeleton
- Create a static browser UI (no server) to load a .kex and start/stop execution.
- Implement a loader that parses MENUET01 headers and validates image sizes.
- Implement KPCK unpacking for packed .kex files.
- Provide a GPU-backed rendering surface (WebGL2 preferred, fallback to 2D).

## Milestone 2 - Core Emulator
- Implement an x86 32-bit interpreter core in the browser.
- Keep the core WASM-friendly (TypedArrays for state, numeric-only ops, clear core/IO boundary).
- Split execution/runtime, core-access, host/runtime, and syscall layers out of the shell before any WASM port.
- Keep CPU decode/execute in a single `core-*` source of truth; `emulator.js` should stay a shell/orchestration layer only.
- Start browser sessions on the JS interpreter with automatic WebAssembly acceleration and JS fallback. Keep explicit backend selection for tests.
- Compile nested loops with indirect bounds and check SYSPANEL startup and redraw against the JS framebuffer.
- Read the desktop through SF_GET_IMAGE and verify EasyShot PNG capture and timed recording with guest libraries.
- Key optimisation milestone: replaced the 170+-branch if-else opcode dispatch in `executeBasicInstruction` with a `switch (opcode)` jump table (JIT-compilable by V8), delivering ~2-5× speedup for decode-heavy workloads.
- Track cached code at exact byte masks inside 64-byte chunks so nearby data writes do not churn decode/basic-block caches; keep direct TypedArray blits for 8/24/32-bpp hot paths.
- Profile basic blocks and loop back edges across all guest programs. Share compiled WebAssembly modules within a page and bind instances to each process. Compare CPU state and guest library output against JS.
- WebGL2 and Canvas 2D upload the bounding rectangle of framebuffer changes. Direct buffer writers must mark changed regions before presenting.
- Use guest COFF libraries in normal sessions. Limit legacy JS adapters in `src/libs/` to explicit adapter tests.
- Map memory regions: code, data, bss, stack, heap, shared buffers.
- Hook int 0x40 and dispatch to JS syscall handlers.
- Add a harness for tracing registers, syscalls, and timing.
- Keep a deterministic hotspot benchmark for CPU decode, dispatch, memory, graphics, and headless slice responsiveness.

## Milestone 3 - UI and Graphics Syscalls
- Implement syscalls: 0 (create window), 1 (put pixel), 4 (draw text).
- Load and apply KolibriOS `.skn` themes for syscall 48 colors, margins, skin height, and window frame rendering.
- Implement time syscalls needed by early demos.
- Run a simple GUI demo end-to-end.

## Milestone 4 - Event Loop
- Implement wait/keyboard/mouse/event syscalls used by test apps.
- Add a minimal message pump to drive redraws and input.
- Verify an interactive app.

## Milestone 5 - Files and IPC
- Implement filesystem stubs or a host FS sandbox for file syscalls.
- Cover file I/O syscalls required by the test set.
- Add named shared-memory support for syscall 68.22/68.23 so CMM apps can use system-style shared resources.
- Add browser-side folder mounting so apps can work against a user-approved host directory from the UI.

## Milestone 6 - Compatibility and Tooling
- Expand syscall coverage by priority and real app needs.
- Add a headless UI harness for click-driven scenarios and structured window snapshots on top of the same emulator runtime.
- Add PNG frame dumps from the headless harness so GUI regressions can be checked visually, not only by surface hash.
- Add browser-style keyboard/scancode regression scenarios, including extended keys and key-release handling.
- Add a host-side session/workspace manager with one emulator instance per app window, shared FS/IPC services, and process syscalls that can grow into a near-real Kolibri desktop session.
- Add a bundled read-only Kolibri root plus a dedicated `launcher.html` desktop page so the browser build can boot straight into `LAUNCHER` out of the box.
- Add a dedicated `marketplace.html` catalog page on top of the same workspace/session manager so bundled apps can be browsed, downloaded, and launched directly from the browser UI.
- Add regression tests and golden screenshots.
- Add debugging tools (register view, memory dump, syscall trace).

## Milestone 6b - IDE / Development Environment
- Created `ide/` folder with CodeMirror-based editor, example sources, and FASM.KEX + includes.
- IDE page (`ide/index.html`) shows editor + emulator iframe side by side.
- Pre-compiled examples run directly via `?load=` URL parameter.
- FASM.KEX ready for future in-emulator compilation pipeline.

## Milestone 7 - KolibriOS 32-bit Core Completion
- Treat this as a KolibriOS userland target, not full IA-32 completeness.
- Build and maintain a corpus of stock Kolibri apps, launcher services, and SDK-built apps that exercise different runtime/library paths.
- Extend the headless runner to collect unknown opcodes, runtime traps, bad-flag cases, and repeatable crash signatures by app.
- Close the remaining 32-bit integer/core gaps used by real apps: flag accuracy, shift/rotate groups, bit-test family, atomics, cmpxchg/xadd paths, and string/`rep` corner cases.
- Finish the practical x87 subset needed by FASM, libc/newlib-style code, and common math-heavy Kolibri apps.
- Finish the practical MMX/SSE/SSE2 subset used by Kolibri binaries and SDK outputs; keep AVX, x64, and ring0 paths out of scope.
- Turn the corpus into a compatibility gate: app starts, first frame appears, scripted input works, and no unknown opcode/unhandled trap remains in the tested path.
- Keep syscall, FS, UI, timer and network bridges in JS. Accelerate guest CPU and memory operations with WebAssembly.

## Sound
- Syscalls 68.16/17 support INFINITY static mono and stereo PCM (8/16 bit) through Web Audio. Run `node tools/autotest-infinity.js` for upload, playback and cleanup checks. Streaming and ring buffers remain open.

## DEMOS regression coverage
- Check complete RAY, VIEW3DS, FREE3D04 and TinyGL GEARS frames with `node tools/autotest-3d-frames.js`. Use `--shading` to cycle the VIEW3DS shading modes and `--js` to verify the interpreter independently. Nested loops can use WASM SIMD, x87 stack locals and guarded direct calls when multiple WASM memories are available.
- Compare JS and automatic execution of all seven /3D programs at fixed instruction budgets with `node tools/autotest-demos.js --3d`. Check SSE2 packing and conversion with `node tools/autotest-sse2-3d.js`. Inspect the actual scenes with `tools/benchmark-demos.html?3d`.
- Guard register-stride stores and loops starting with a CALL. Compare memory, registers and flags with JS in `node tools/autotest-wasm-loops.js`.
- Compare JS and automatic execution of all bundled demos with `node tools/autotest-demos.js`. Fixed time and instruction budgets cover CPU checkpoints, guest RAM and the final framebuffer.
- Compile nested scalar SSE loops and direct leaf calls with a private WASM write journal when multiple memories are available. Run `node tools/autotest-buddhabrot.js` to check the first million samples against x86, the completed image and normal exit.
- Run `tools/benchmark-demos.html` for desktop launch, mouse motion and WebGL2 pixel comparisons. A successful launch does not imply a long computation has finished.
- Reuse guarded WASM loops for byte and word arithmetic, nested branches and scalar SSE. Batch x87 register operations in the interpreter.
- Preflight fixed-stride reads and writes for direct WASM stores. Compile balanced x87 expressions, register-only counted loops and invariant trigonometry. Verify TUBE frames and signed inter-frame shifts against an independent x86 reference with `node tools/autotest-tube.js`.
- Upload indexed, grayscale and BGR(A) images directly when possible. Keep CPU pixel reads and mixed drawing consistent with the guest snapshot.
- Check 16-bit ADC/SBB and the PONG3 ball trajectory after scoring with `node tools/autotest-pong3.js`. Run `tools/benchmark-demos.html?game=PONG3&frames=400` for a desktop check.
- Batch nested integer loops at outer iteration boundaries and combine byte additions with carry. Check UNVWATER against five x86 reference frames with `node tools/autotest-unvwater.js`.
