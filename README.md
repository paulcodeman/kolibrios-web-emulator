# KolibriOS Web Emulator

Browser-first JavaScript emulator for KolibriOS `.kex` applications.

Runs as a static HTML/JS app (no server required). Supports both browser and headless Node.js execution.

## Features

- JS x86 interpreter with optional WebAssembly compilation of hot loops
- WebGL2 rendering with partial texture uploads and a Canvas 2D fallback
- `int 0x40` syscall dispatch with live tracing toggles
- KPCK-packed .kex unpacking via in-browser LZMA
- Speed control with auto-calibration (measures baseline, cubic ratio mapping)
- FASM IDE with syntax highlighting and compile-and-run
- App marketplace with download/launch management

## Live Demo

```text
https://paulcodeman.github.io/kolibrios-web-emulator/
```

## Pages

| Page | Description |
|---|---|
| `index.html` | Landing page with 4 cards (Desktop / IDE / Apps / Marketplace) |
| `launcher.html` | Full KolibriOS desktop environment (auto-boots bundled OS) |
| `apps.html` | Individual .kex app launcher with side panel and speed control |
| `marketplace.html` | App catalog with download and one-click launch |
| `ide/index.html` | FASM code editor with compile-and-run via embedded emulator |

## Run Locally

The app is static. For consistent loading of local resources, serve the checkout:

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Open `http://127.0.0.1:8000/`. Direct `file://` opening is browser-dependent;
resource requests and optional features can be subject to browser restrictions.

### Performance

Every browser launch starts with the JS interpreter. When WebAssembly is
available it compiles frequently executed guest code automatically. If the browser blocks
WebAssembly, execution continues in JS. No selector or saved CPU preference
is required. For headless comparisons set `KOS_CPU_BACKEND=js`.

The launcher, apps, marketplace, IDE and default Node harness load requested
COFF libraries from the guest filesystem. They do not register JS versions
of LIBIMG, CNV_PNG, LIBINI or HTTP. The old adapters remain available for
isolated tests. The emulator still implements the kernel ABI in JavaScript.

The runtime counts basic block executions and taken backward branches in
every application and library. A frequently called function can qualify
without a loop. Tiny blocks stay on the decoded JS path. Supported loops
run in bounded WebAssembly batches, including some forward branches,
direct calls, byte and word arithmetic, nested loops, scalar SSE operations,
memory copies and balanced x87 expressions.

When a specialized translation does not fit, the integer IR tier decodes
the hot block or straight-line loop into width-aware register, memory,
arithmetic, and control-flow operations. It lowers these operations to
WASM, joins forward branches in the region, and executes back edges with
a bounded guest instruction budget. It returns an exact guest PC at any
side exit. A failing memory access or a store into the running translation
rolls back the batch before the interpreter retries. Unsupported instructions,
system calls, and traces still use the existing paths. The current IR
covers common 8/16/32-bit integer instructions; scalar SSE, x87, and tuned
loops continue to use their existing specialized translators or JS.
Straight-line generic translations need at least eight decoded instructions
to amortize the JS/WASM boundary. Shorter prefixes stay on the existing
JS path; loop batches and specialized translators are not affected.
The demo runner reports executed IR instructions separately.

Cached floating-point batches also cover x87 setup and stack rotation,
packed SSE arithmetic with guarded special values, and SSE2 MOVQ
transfers. Memory and unusual encodings that fail a guard use the
reference decoder. Run `node tools/autotest-float-run.js` for state and
bit-pattern parity, or `node tools/benchmark-float-run.js` for a synthetic
comparison of the scalar, packed, and x87 paths.

Each page keeps up to 256 immutable modules per translation cache.
Integer IR modules use relative offsets and can be reused after relocation.
Each process binds its own RAM and write journal. Code is checked before
entry and cached blocks are invalidated on writes. Reloading clears the
caches. Memory operations need page-aligned WASM-backed guest RAM;
the register-only IR can also compile without it. Tracing opcodes or
registers disables batching.
WebGL2 or Canvas 2D presents changed regions. Processes without windows
do not allocate a graphics context. WebGL2 can upload large indexed,
grayscale and BGR(A) images in their original format. CPU reads expand
the saved pixels on demand.

[The DEMOS check](tools/benchmark-demos.html) launches each bundled demo,
moves the pointer, captures the window and compares WebGL pixels with CPU
pixels. Append `?demo=TUBE,WEB` to run a subset. The check allows up to
60 seconds for each launch and samples up to 10 seconds after the window
appears. The check waits longer for CPU-bound startup before the first
event poll, within the same 60 second limit. Use `?demo=BUDHBROT&frames=2`
to measure the interval between the blank and completed images.
During startup the window shows elapsed CPU time after 500 ms without a
system call. Closing first sends the usual button event. Before the first
event poll, another 500 ms of CPU without a syscall cancels a busy launch
if the close request is still pending.
Use `?local=1&frames=60` to select a local KEX. Add `&key=Space` to
send Space after the first frame. When the program uses static INFINITY
buffers, the test reports Web Audio state, peak and buffer durations.
Use `?3d` for the seven programs under /3D or `?3d=GEARS,VIEW3DS` for
a subset. The test allows up to 180 seconds per scene before checking
close, compares pixel changes and shows thumbnails for visual inspection.
FPS counts guest presentations, which may exceed the display refresh rate.
For a sustained frame-rate sample, append `?demo=TUBE&frames=100`. The
test counts image presentations, including guest waits between frames,
and reports the time spent in emulator steps. The first frame starts
the timer. The Node test compares JS and automatic execution at fixed instruction
budgets with a simulated clock. Use `--repeat=3` for median timings. The
test reports compiled WASM counters for every Auto sample. Ordinary parity
allows a JS fallback. Use `node tools/autotest-demos.js --require-wasm --repeat=3 PLASMA`
to require compiled execution in every sample of a known hot demo. The smoke check also
requires WASM for the bundled FIREWORK integer blocks and CROWNSCR counted
pixel loops, and requires execution through the generic IR in MOVBACK.
It also checks 3DWAV parity with the JS interpreter.

To sweep every bundled executable offline, run
`node tools/autotest-bundled-launch-catalog.js` (or add `--backend=js`).
The JSON-lines report separates window/frame output, normal exit, no
window within the instruction budget, and errors. Add `--slices=240`
and a full bundle path to retry a slow startup. This checks startup,
not interactive features, hardware or networking.

The desktop and benchmark accept an optional `cpuMHz` query parameter
(integer 1 to 4294, default 2400). It sets the frequency reported to all
guests in the page. Timer ticks and instruction budgets stay unchanged.
For example, UNVWATER requests an 80 ms sleep at 2400 MHz and no sleep
at 200 MHz. Compare `?demo=UNVWATER&frames=60` with
`?demo=UNVWATER&frames=60&cpuMHz=200` on the DEMOS check.

[The Eolite benchmark](tools/benchmark-eolite.html) measures launch and
16 selection moves in the bundled file manager. It compares frame checksums
across JS, automatic acceleration and a second accelerated launch, then
reports cache reuse and time inside emulator steps.

Open [the desktop benchmark](tools/benchmark-desktop.html) to launch
CALCPLUS, TINYPAD and SHELL during desktop startup. It checks guest DLLs,
measures idle activity and times screen ownership and color lookups.

With the local server running, open [the PLASMA benchmark](tools/benchmark-browser.html)
or append `?cpu=js` to compare. The page measures time inside emulator steps
and elapsed time up to the first wait, then checks partial updates by reading
pixels back. This measures startup for one app, not sustained FPS.

```sh
node tools/autotest-wasm-loops.js
node tools/autotest-infinity.js
node tools/autotest-sse2-3d.js
node tools/autotest-demos.js --3d
node tools/autotest-buddhabrot.js
node tools/autotest-demos.js --repeat=3
node tools/autotest-tube.js
node tools/autotest-guest-libraries.js
node tools/benchmark-hotspots.js
```

### Headless

```bash
node tools/node-runner.js <file.kex> [max_ms]
```

### Autotests

```bash
node tools/autotest-bcdclk.js [path-to-bcdclk.kex] [max_ms]
```

## Project Layout

- `src/` — emulator core, GPU surface, UI modules, bundled vendor libs
- `ide/` — FASM code editor (CodeMirror), examples, includes
- `tools/` — headless runner, autotests, benchmarking, build scripts

Hotspot benchmark: `node tools/benchmark-hotspots.js` (add `--headless temp_plasma.kex` to measure headless timer starvation).
- `assets_kolibrios/` — built-in KolibriOS root filesystem
- `.github/workflows/pages.yml` — GitHub Actions deploy to Pages
- `sysfuncs.txt` — primary `int 0x40` syscall reference

## License

MIT. See [LICENSE](LICENSE).

## Status

CPU instruction, FPU and KolibriOS syscall coverage is incomplete. The demo URL,
page names, `.kex` paths and SDK-facing interfaces are kept stable. An available
web page is not proof that every KolibriOS application runs correctly; binary
execution and hardware compatibility were not tested during documentation work.

### Bundled compatibility smoke test

Run `node tools/autotest-bundled-compatibility.js` from a fresh checkout. The
runner extracts four bundled apps into a temporary directory, then checks
CALC through mouse and keyboard, extended keys in SCANCODE, the F2 game
shortcut in LINES, the ZKEY window, and CPU cache and timer behavior. No
external Kolibri root or separate compiler is required. This is a regression
baseline, not a count of the working system calls or applications.

The Pages build splits the desktop's built-in disk into a boot index and optional
groups (games, 3D, demos, and other apps). Directory entries are available
immediately; the first guest open or launch downloads that group. The browser
can retry a failed group using the original full disk. The Apps, Marketplace, IDE
and unbuilt local launcher still use the full bundle. For browser automation
that opens an optional app directly rather than through the guest, use
`await session.launchPathAsync(path)`.

To test the generated launcher with Playwright/Chromium, run
`node tools/autotest-launcher-lazy-assets.js`. Set `KOS_CHROMIUM` to an installed
Chromium executable if Playwright's browser is unavailable. Optionally point
`KOS_BASELINE_DIR` at an unmodified static checkout to compare cold taskbar and
first-click times under a fixed network throttle.

### Touch controls

On the browser desktop and in application windows, tap for a left click, hold
still for about half a second for a right click, and drag with one finger as
you would with the left mouse button held down. Move two fingers together to
scroll horizontally or vertically in applications that accept the mouse wheel.
On touch devices, the navbar's gesture selector applies to the active
program and remembers its choice. **Mouse** uses a one-finger drag and
two-finger scrolling. **Arrows** turns a one-finger swipe into a direction
key. **Both** keeps the one-finger pointer and uses two fingers moving
together for arrows. **Auto** retains program defaults (arrows in Tetris,
mouse elsewhere). Taps continue to click buttons. On touch devices, the
keyboard button next to the site name requests the phone's system keyboard
for the active guest window. Text input uses the guest's CP866 character
set; keep using swipes for games if the system keyboard has no arrow keys. Use `?touch=arrows` to force arrow swipes for other keyboard games, or
`?touch=mouse` to force normal pointer controls everywhere.
