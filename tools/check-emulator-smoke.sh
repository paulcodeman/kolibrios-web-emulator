#!/usr/bin/env bash
# Small deterministic regressions that gate Pages deployment.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
node tools/autotest-x87-d9f-ops.js
node tools/autotest-x87-fprem-helpers.js
node tools/autotest-x87-special-values.js
node tools/autotest-float-run.js
node tools/autotest-cedit-bundled.js
node tools/autotest-mouse-event-buffer.js
node tools/autotest-shared-address-space.js
node tools/autotest-temp-file-write-slice.js
node tools/autotest-time-counter.js
node tools/autotest-speaker-play.js
node tools/autotest-speaker-timing.js
node tools/autotest-pcm-waveout.js
node tools/autotest-window-exposure-redraw.js
node tools/autotest-send-window-message.js
node tools/autotest-easyshot.js --js
node tools/autotest-easyshot.js
node tools/autotest-syspanel.js --js
node tools/autotest-syspanel.js
node tools/autotest-wasm-loops.js
node tools/autotest-x86-hot-ir.js
node tools/autotest-libimg-opaque-mask.js
node tools/autotest-demos.js --require-wasm --repeat=3 PLASMA
node tools/autotest-demos.js --require-wasm FIREWORK
node tools/autotest-demos.js --3d --require-wasm CROWNSCR
node tools/autotest-demos.js --require-ir MOVBACK
node tools/autotest-demos.js --3d 3DWAV
node tools/autotest-bundled-launch-catalog.js --expect=window /DOCPACK
node tools/autotest-bundled-launch-catalog.js --expect=exited /SEARCHAP
node tools/autotest-bundled-launch-catalog.js --expect=window "/File Managers/KFM2"
