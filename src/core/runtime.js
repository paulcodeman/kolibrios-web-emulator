(() => {
  const KosEmu = globalThis.KosEmu;
  const DECODE_CACHE_SPAN = 15;
  const CODE_CACHE_CHUNK_SHIFT = 6;

  function codeRangeMask(startBit, endBit) {
    const width = (endBit - startBit) | 0;
    if (width <= 0) return 0;
    if (width >= 32) return 0xffffffff >>> 0;
    return ((0xffffffff >>> (32 - width)) << startBit) >>> 0;
  }

  function markCodeCacheRange(emulator, startAddr, endAddr) {
    const masks = emulator && emulator.codeCacheChunkMasks;
    const start = startAddr >>> 0;
    const end = endAddr >>> 0;
    if (!masks || end <= start) return;
    if (end > emulator.trackedCodeEnd) emulator.trackedCodeEnd = end;
    const firstChunk = start >>> CODE_CACHE_CHUNK_SHIFT;
    const lastChunk = (end - 1) >>> CODE_CACHE_CHUNK_SHIFT;
    for (let chunk = firstChunk; chunk <= lastChunk; chunk += 1) {
      let pair = masks.get(chunk);
      if (!pair) {
        emulator.codePageFilter[(chunk >>> (12 - CODE_CACHE_CHUNK_SHIFT)) & 4095] = 1;
        pair = new Uint32Array(2);
        masks.set(chunk, pair);
      }
      const rangeStart = chunk === firstChunk ? (start & 63) : 0;
      const rangeEnd = chunk === lastChunk ? (((end - 1) & 63) + 1) : 64;
      pair[0] |= codeRangeMask(Math.min(rangeStart, 32), Math.min(rangeEnd, 32));
      pair[1] |= codeRangeMask(Math.max(0, rangeStart - 32), Math.max(0, rangeEnd - 32));
    }
  }

  function codeMaskOverlapsRange(pair, chunk, start, end) {
    if (!pair) return false;
    const chunkStart = chunk << CODE_CACHE_CHUNK_SHIFT;
    const rangeStart = Math.max(0, start - chunkStart);
    const rangeEnd = Math.min(64, end - chunkStart);
    const low = codeRangeMask(Math.min(rangeStart, 32), Math.min(rangeEnd, 32));
    const high = codeRangeMask(Math.max(0, rangeStart - 32), Math.max(0, rangeEnd - 32));
    return (((pair[0] & low) | (pair[1] & high)) >>> 0) !== 0;
  }

  function installCoreRuntime(Emulator, shared) {
    if (!Emulator || !Emulator.prototype) {
      throw new Error("installCoreRuntime requires an Emulator class.");
    }
    const REG = shared && shared.REG;
    const formatHex = shared && shared.formatHex;
    const SIMPLE_BLOCK_OPS = shared && shared.SIMPLE_BLOCK_OPS;
    const SIMPLE_BLOCK_RECORD_WORDS = shared && shared.SIMPLE_BLOCK_RECORD_WORDS;
    const executeSimpleBlockJsFast = shared && shared.executeSimpleBlockJsFast;
    if (
      !REG ||
      typeof formatHex !== "function" ||
      !SIMPLE_BLOCK_OPS ||
      !(SIMPLE_BLOCK_RECORD_WORDS > 0)
    ) {
      throw new Error("installCoreRuntime requires shared REG, formatHex, and simple block helpers.");
    }

    Object.assign(Emulator.prototype, {
      getInterpreterBudget() {
        if (!this.windowDefined) {
          return Math.max(this.maxInstructions | 0, this.backgroundMaxInstructions | 0) | 0;
        }
        return Math.max(1, this.maxInstructions | 0) | 0;
      },

      getInterpreterSliceBudgetMs() {
        const foreground = Math.max(0, this.maxSliceMs | 0) | 0;
        if (this.windowDefined) {
          if (!this.displayReady) {
            const preDisplay = Math.max(0, this.preDisplayMaxSliceMs | 0) | 0;
            if (preDisplay > 0) {
              return preDisplay;
            }
          }
          return foreground;
        }
        return Math.max(foreground, this.backgroundMaxSliceMs | 0) | 0;
      },

      beginInterpreterSlice(startMs) {
        const budgetMs = Math.max(
          0,
          typeof this.getInterpreterSliceBudgetMs === "function"
            ? (this.getInterpreterSliceBudgetMs() | 0)
            : 0
        );
        this.sliceDeadlineAt = budgetMs > 0 ? ((Number(startMs) || 0) + budgetMs) : 0;
        this.sliceTimeCheckCounter = Math.max(1, this.sliceTimeCheckInterval | 0);
      },

      shouldYieldForTimeslice() {
        const deadline = Number(this.sliceDeadlineAt) || 0;
        if (!(deadline > 0) || !this.running || this.yieldRequested) {
          return false;
        }
        const nextCounter = (this.sliceTimeCheckCounter | 0) - 1;
        if (nextCounter > 0) {
          this.sliceTimeCheckCounter = nextCounter;
          return false;
        }
        this.sliceTimeCheckCounter = Math.max(1, this.sliceTimeCheckInterval | 0);
        const now = typeof this.getWallClockMs === "function" ? this.getWallClockMs() : Date.now();
        if (now < deadline) {
          return false;
        }
        this.yieldRequested = true;
        this.yieldMode = "";
        return true;
      },

      stepInterpreter() {
        if (!this.running || !this.cpu) {
          return;
        }
        const regs = this.cpu.regs;
        this.yieldRequested = false;
        this.yieldDelay = 0;
        this.yieldMode = "";
        this.presentYieldPending = false;
        let executed = 0;
        const busyStart = typeof this.getWallClockMs === "function" ? this.getWallClockMs() : Date.now();
        this.cpuBusyActiveStartMs = busyStart;
        this.beginInterpreterSlice(busyStart);
        if (!this._perfCalibrated) {
          this.maxInstructions = 10000000;
        }
        const budget = Math.max(
          1,
          typeof this.getInterpreterBudget === "function"
            ? (this.getInterpreterBudget() | 0)
            : (this.maxInstructions | 0)
        );
        try {
          while (executed < budget && this.running && !this.yieldRequested) {
            this.shouldYieldForTimeslice();
            if (this.yieldRequested) break;
            const eip = regs[REG.EIP] >>> 0;
            this.lastEip = eip;
            if (this.syscallSiteSet.has(eip)) {
              this.repeatCurrentInstruction = false;
              this.handleSyscall();
              if (!this.repeatCurrentInstruction) {
                regs[REG.EIP] = (eip + 2) >>> 0;
              }
              this.repeatCurrentInstruction = false;
              executed += 1;
              continue;
            }
            // Resolve direct branches from live code. Conditional back
            // edges terminate do/while loops, JMP can close a while loop.
            const mem = this.cpu.mem;
            const opcode = mem[eip];
            const loop16 = opcode === 0x67 && mem[eip+1] === 0xe2;
            // Plain LOOP also has MMX handlers in the instruction decoder.
            // Profile it here, then let that decoder execute the instruction.
            if (opcode === 0xe2 && regs[REG.ECX] !== 1 && this.cpuBackend === "auto" &&
                this.cpuWasmHelperBackend && KosEmu.emu.compileIntegerLoop && this.wasmLoopCompiles < 64 &&
                !this.traceOpcodes && !this.traceRegs && !this.hostCallStubs?.has(eip)) {
              const target = eip + 2 + ((mem[eip+1] << 24) >> 24);
              if (target >= 0 && target < eip) this.noteIntegerBackEdge(target,eip);
            }
            const jump = opcode === 0xeb || opcode === 0xe9;
            const nearJcc = opcode === 0x0f && mem[eip+1] >= 0x80 && mem[eip+1] <= 0x8f;
            if ((loop16 || jump || nearJcc || (opcode >= 0x70 && opcode <= 0x7f)) &&
                eip + (nearJcc ? 6 : opcode === 0xe9 ? 5 : loop16 ? 3 : 2) <= mem.length &&
                !this.traceOpcodes && !this.traceRegs && !this.hostCallStubs?.has(eip)) {
              const next = eip + (nearJcc ? 6 : opcode === 0xe9 ? 5 : loop16 ? 3 : 2);
              const cc = (nearJcc ? mem[eip+1] : opcode) & 15;
              let taken;
              if (loop16) {
                const count = (regs[REG.ECX]-1) & 65535;
                regs[REG.ECX] = (regs[REG.ECX] & -65536) | count;
                taken = count !== 0;
              } else taken = jump || shared.evalJccConditionJs(cc, regs[REG.EFLAGS]);
              const offset = nearJcc || opcode === 0xe9
                ? this.cpu.view.getInt32(next - 4, true) : (mem[next - 1] << 24) >> 24;
              regs[REG.EIP] = taken ? next + offset : next;
              executed++;
              if (taken && regs[REG.EIP] < eip &&
                  this.cpuBackend === "auto" && this.cpuWasmHelperBackend &&
                  KosEmu.emu.compileIntegerLoop && this.wasmLoopCompiles < 64) {
                this.noteIntegerBackEdge(regs[REG.EIP], eip);
              }
              continue;
            }
            // A direct call or return at block entry needs no decoder or
            // instruction cache. Read the displacement before pushing the PC.
            if ((opcode === 0xc3 || (opcode === 0xc2 && eip + 3 <= mem.length) || (opcode === 0xe8 && eip + 5 <= mem.length)) &&
                !this.traceOpcodes && !this.traceRegs && !this.hostCallStubs?.has(eip)) {
              const esp = regs[REG.ESP] >>> 0;
              if (opcode === 0xe8) {
                const loop = this.callLoopCache.get(eip);
                if (loop) {
                  const n = loop(budget-executed);
                  if (n) {
                    executed+=n;
                    this.sliceTimeCheckCounter-=n-1;
                    continue;
                  }
                }
                const next = eip + 5;
                const target = next + this.cpu.view.getInt32(eip + 1, true);
                this.writeMem32((esp - 4) >>> 0, next);
                regs[REG.ESP] = esp - 4;
                regs[REG.EIP] = target;
              } else {
                regs[REG.EIP] = this.readMem32(esp);
                regs[REG.ESP] = esp + 4 + (opcode === 0xc2 ? this.cpu.view.getUint16(eip+1,true) : 0);
              }
              executed++;
              continue;
            }
            const softSite = this.softInstructions ? this.getSoftInstructionSite(eip) : null;
            const allowSoftBasicBlock = !!(softSite && this.canExecuteSoftInstructionInBasicBlock(softSite));
            if (allowSoftBasicBlock) {
              const cached = this.executeCachedBasicBlock(eip, budget - executed);
              if (cached > 0) {
                executed += cached;
                continue;
              }
              if (!this.running) {
                break;
              }
              const built = this.executeAndBuildBasicBlock(eip, budget - executed);
              if (built > 0) {
                executed += built;
                continue;
              }
              if (!this.running) {
                break;
              }
            }
            if (softSite && this.handleSoftInstruction(eip, softSite)) {
              executed += 1;
              continue;
            }
            if (this.invokeHostCallStub && this.invokeHostCallStub(eip)) {
              executed += 1;
              continue;
            }
            const b0 = this.readMem8(eip);
            if (b0 === 0xcd && this.readMem8((eip + 1) >>> 0) === 0x40) {
              this.repeatCurrentInstruction = false;
              this.handleSyscall();
              if (!this.repeatCurrentInstruction) {
                this.writeReg(REG.EIP, (eip + 2) >>> 0);
              }
              this.repeatCurrentInstruction = false;
              executed += 1;
              continue;
            }
            const cached = this.executeCachedBasicBlock(eip, budget - executed);
            if (cached > 0) {
              executed += cached;
              continue;
            }
            if (!this.running) {
              break;
            }
            const built = this.executeAndBuildBasicBlock(eip, budget - executed);
            if (built > 0) {
              executed += built;
              continue;
            }
            if (!this.running) {
              break;
            }
            const ok = this.executeBasicInstruction(eip);
            if (!ok) {
              if (this.handleUnknownOpcodeAt(eip)) {
                executed += 1;
                continue;
              }
              break;
            }
            executed += 1;
          }
        } catch (err) {
          this.cpuBusyActiveStartMs = 0;
          this.sliceDeadlineAt = 0;
          this.sliceTimeCheckCounter = 0;
          if (executed > 0 && typeof this.noteCpuBusyTime === "function") {
            const busyEnd = typeof this.getWallClockMs === "function" ? this.getWallClockMs() : Date.now();
            this.noteCpuBusyTime(Math.max(0, busyEnd - busyStart));
          }
          this.log(`Interpreter error: ${err}`);
          this.running = false;
          if (this.emitStopped) {
            this.emitStopped("runtime-error");
          }
          return;
        }
        this.cpuBusyActiveStartMs = 0;
        this.sliceDeadlineAt = 0;
        this.sliceTimeCheckCounter = 0;
        if (executed > 0 && typeof this.noteCpuBusyTime === "function") {
          const busyEnd = typeof this.getWallClockMs === "function" ? this.getWallClockMs() : Date.now();
          this.noteCpuBusyTime(Math.max(0, busyEnd - busyStart));
        }
        if (this.onStartupProgress) this.onStartupProgress();
        if (!this.running) {
          return;
        }
        const deferredPresentPending = !!this.presentYieldPending;
        if (deferredPresentPending && this.surfaceDirty && !this.inRedraw) {
          this.presentIfNeeded(true);
        }
        this.presentYieldPending = false;
        const delay = this.yieldRequested ? this.yieldDelay : 0;
        // Browser event producers wake blocked guests through queueEvent.
        // Leave timed waits and standalone runners on their normal clocks.
        if (!(this.isBrowserMainThread && this.yieldMode === "wait" && !this.waitEventDeadlineAt)) {
          this.scheduleStep(delay);
        }
        if (!this._perfCalibrated && executed > 0) {
          if (!this._perfSamples) this._perfSamples = [];
          this._perfSamples.push(executed);
          if (this._perfSamples.length >= 120) {
            let sum = 0;
            for (let i = 0; i < this._perfSamples.length; i++) sum += this._perfSamples[i];
            this._perfBaseline = Math.round(sum / this._perfSamples.length);
            this._perfCalibrated = true;
            this._perfSamples = [];
            if (typeof this.onPerfCalibrated === "function") {
              this.onPerfCalibrated(this._perfBaseline);
            }
          }
        }
      },

      handleUnknownOpcodeAt(eip) {
        if (this.invokeUnknownOpcodeHandler(eip)) {
          return true;
        }
        this.reportUnknownOpcode(eip);
        return false;
      },

      reportUnknownOpcode(eip) {
        const opcode = this.readMem8(eip);
        if (this.traceOpcodes) {
          const bytes = this.readMemBlock(eip, 12);
          const detail = bytes ? ` bytes=${formatHex(bytes, 12)}` : "";
          this.log(`Unknown opcode 0x${opcode.toString(16)} at 0x${eip.toString(16)}${detail}`);
        } else {
          this.log(`Interpreter: unhandled opcode 0x${opcode.toString(16)} at 0x${eip.toString(16)}`);
        }
        const count = this.opcodeCounts.get(opcode) || 0;
        this.opcodeCounts.set(opcode, count + 1);
        this.running = false;
        if (this.emitStopped) {
          this.emitStopped("unknown-opcode");
        }
      },

      isDirectSyscallInstruction(addr) {
        return this.readMem8(addr >>> 0) === 0xcd && this.readMem8((addr + 1) >>> 0) === 0x40;
      },

      isBasicBlockTerminatorAt(addr, depth) {
        if (!this.cpu || (depth | 0) > 8) {
          return true;
        }
        const start = addr >>> 0;
        const opcode = this.readMem8(start);
        if (
          opcode === 0x67 ||
          opcode === 0x66 ||
          opcode === 0xf0 ||
          opcode === 0x2e ||
          opcode === 0x36 ||
          opcode === 0x3e ||
          opcode === 0x26 ||
          opcode === 0x64 ||
          opcode === 0x65
        ) {
          return this.isBasicBlockTerminatorAt((start + 1) >>> 0, (depth | 0) + 1);
        }
        if (opcode === 0xf2 || opcode === 0xf3) {
          const next = (start + 1) >>> 0;
          const op2 = this.readMem8(next);
          if (op2 === 0x66) {
            const op3 = this.readMem8((start + 2) >>> 0);
            if (
              (op3 >= 0xa4 && op3 <= 0xaf) ||
              (op3 >= 0x6c && op3 <= 0x6f)
            ) {
              return true;
            }
          }
          if (
            (op2 >= 0xa4 && op2 <= 0xaf) ||
            (op2 >= 0x6c && op2 <= 0x6f)
          ) {
            return true;
          }
          return this.isBasicBlockTerminatorAt(next, (depth | 0) + 1);
        }
        if ((opcode >= 0x70 && opcode <= 0x7f) || (opcode >= 0xe0 && opcode <= 0xe3)) {
          return true;
        }
        if (
          opcode === 0x9a ||
          opcode === 0xc2 ||
          opcode === 0xc3 ||
          opcode === 0xca ||
          opcode === 0xcb ||
          opcode === 0xcc ||
          opcode === 0xcd ||
          opcode === 0xce ||
          opcode === 0xcf ||
          opcode === 0xe8 ||
          opcode === 0xe9 ||
          opcode === 0xea ||
          opcode === 0xeb ||
          opcode === 0xf1 ||
          opcode === 0xf4
        ) {
          return true;
        }
        if (opcode === 0xff) {
          const modrm = this.readMem8((start + 1) >>> 0);
          const reg = (modrm >>> 3) & 7;
          return reg >= 2 && reg <= 5;
        }
        if (opcode === 0x0f) {
          const op2 = this.readMem8((start + 1) >>> 0);
          if ((op2 >= 0x80 && op2 <= 0x8f) || op2 === 0x05 || op2 === 0x34 || op2 === 0x35) {
            return true;
          }
        }
        return false;
      },

      getCachedBasicBlockStartState(addr) {
        if (!this.cpu || !this.basicBlockStartCache) {
          return null;
        }
        const start = addr >>> 0;
        const mem = this.cpu.mem;
        if (!mem) {
          return null;
        }
        if ((start + 8) > (mem.length >>> 0) && !this.checkInterpreterMem(start, 8)) {
          return null;
        }
        const sig0 =
          (mem[start] & 0xff) |
          ((mem[(start + 1) >>> 0] & 0xff) << 8) |
          ((mem[(start + 2) >>> 0] & 0xff) << 16) |
          ((mem[(start + 3) >>> 0] & 0xff) << 24);
        const sig1 =
          (mem[(start + 4) >>> 0] & 0xff) |
          ((mem[(start + 5) >>> 0] & 0xff) << 8) |
          ((mem[(start + 6) >>> 0] & 0xff) << 16) |
          ((mem[(start + 7) >>> 0] & 0xff) << 24);
        const cached = this.basicBlockStartCache.get(start);
        if (cached && cached.sig0 === (sig0 >>> 0) && cached.sig1 === (sig1 >>> 0)) {
          this.basicBlockStartHits = ((this.basicBlockStartHits | 0) + 1) | 0;
          return cached;
        }
        let canStart = true;
        if (this.syscallSiteSet.has(start)) {
          canStart = false;
        }
        if (canStart) {
          const softSites = this.softInstructions ? this.softInstructionSites : null;
          if (softSites) {
            const site = softSites.get(start);
            if (site && !this.canExecuteSoftInstructionInBasicBlock(site)) {
              canStart = false;
            }
          }
        }
        if (canStart) {
          const hostCallStubs = this.hostCallStubs;
          if (hostCallStubs && hostCallStubs.has(start)) {
            canStart = false;
          }
        }
        if (canStart && (mem[start] & 0xff) === 0xcd && (mem[(start + 1) >>> 0] & 0xff) === 0x40) {
          canStart = false;
        }
        const state = {
          sig0: sig0 >>> 0,
          sig1: sig1 >>> 0,
          canStart: canStart && !this.isBasicBlockTerminatorAt(start, 0)
        };
        if (this.basicBlockStartCache.size >= (this.basicBlockStartCacheMax | 0)) {
          this.basicBlockStartCache.clear();
          if (this.basicBlockStartPageSet) {
            this.basicBlockStartPageSet.clear();
          }
        }
        this.basicBlockStartCache.set(start, state);
        if (this.basicBlockStartPageSet) {
          this.basicBlockStartPageSet.add(start >>> CODE_CACHE_CHUNK_SHIFT);
        }
        markCodeCacheRange(this, start, (start + DECODE_CACHE_SPAN) >>> 0);
        this.basicBlockStartMisses = ((this.basicBlockStartMisses | 0) + 1) | 0;
        return state;
      },

      canStartBasicBlockAt(addr) {
        const start = addr >>> 0;
        if (!this.cpu || !this.running) {
          return false;
        }
        const state = this.getCachedBasicBlockStartState(start);
        return !!(state && state.canStart);
      },

      getBasicBlockEntryLength(addr, next) {
        const start = addr >>> 0;
        if (!this.cpu || !this.cpu.mem || start >= (this.cpu.mem.length >>> 0)) {
          return 0;
        }
        const mem = this.cpu.mem;
        const opcode = mem[start] & 0xff;
        if (
          opcode === 0x90 ||
          opcode === 0xc3 ||
          opcode === 0xf8 ||
          opcode === 0xf9 ||
          opcode === 0xaa ||
          opcode === 0xac ||
          opcode === 0xd7 ||
          (opcode >= 0x40 && opcode <= 0x5f)
        ) {
          return 1;
        }
        if (
          opcode === 0xa8 ||
          opcode === 0xeb ||
          (opcode >= 0x70 && opcode <= 0x7f)
        ) {
          return 2;
        }
        if (opcode === 0xe8 || opcode === 0xe9) {
          return 5;
        }
        if (
          opcode === 0x0f &&
          (start + 1) < (mem.length >>> 0)
        ) {
          const op2 = mem[(start + 1) >>> 0] & 0xff;
          if (op2 >= 0x80 && op2 <= 0x8f) {
            return 6;
          }
        }
        const end = next >>> 0;
        if (end < start) {
          return 0;
        }
        const len = (end - start) >>> 0;
        return len > 0 && len <= 8 ? len : 0;
      },

      noteBasicBlockHotness(start) {
        const key = start >>> 0;
        if (this.basicBlockCache.has(key)) {
          return this.basicBlockHotThreshold;
        }
        if (this.basicBlockHotCounts.size >= this.basicBlockHotCountMax) {
          this.basicBlockHotCounts.clear();
        }
        const prev = this.basicBlockHotCounts.get(key) || 0;
        const next = prev < 0xffff ? (prev + 1) : 0xffff;
        this.basicBlockHotCounts.set(key, next);
        if (next < this.basicBlockHotThreshold) {
          this.basicBlockWarmups += 1;
        }
        return next;
      },

      canExecuteSoftInstructionInBasicBlock(site) {
        if (!site || !site.bytes || !site.bytes.length) {
          return false;
        }
        const first = site.bytes[0] & 0xff;
        return !(
          first === 0x66 ||
          first === 0x67 ||
          first === 0xf0 ||
          first === 0xf2 ||
          first === 0xf3 ||
          first === 0x2e ||
          first === 0x36 ||
          first === 0x3e ||
          first === 0x26 ||
          first === 0x64 ||
          first === 0x65
        );
      },

      getSoftInstructionSite(addr) {
        if (!this.softInstructions) {
          return null;
        }
        const current = addr >>> 0;
        const softInstructionSites = this.softInstructionSites;
        if (softInstructionSites) {
          const site = softInstructionSites.get(current);
          if (site) {
            return site;
          }
        }
        const decodeCache = this.decodeCache;
        if (decodeCache) {
          const cached = decodeCache.get(current);
          if (cached && cached.softSiteKnown === 1) {
            return cached.softSite;
          }
        }
        const cpu = this.cpu;
        if (!cpu || !cpu.mem || typeof this.getDynamicSoftInstructionSite !== "function") {
          return null;
        }
        const mem = cpu.mem;
        const memLen = mem.length >>> 0;
        if (current >= memLen) {
          return null;
        }
        const opcode = mem[current] & 0xff;
        const isDynamicCandidate =
          (opcode >= 0x70 && opcode <= 0x7f) ||
          opcode === 0xe8 ||
          opcode === 0xe9 ||
          opcode === 0xeb ||
          opcode === 0xc3 ||
          opcode === 0xe3 ||
          opcode === 0xe0 ||
          opcode === 0xe1 ||
          opcode === 0xe2 ||
          (
            opcode === 0x0f &&
            (current + 1) < memLen &&
            ((mem[current + 1] & 0xff) >= 0x80 && (mem[current + 1] & 0xff) <= 0x8f)
          );
        if (!isDynamicCandidate) {
          return null;
        }
        return this.getDynamicSoftInstructionSite(current);
      },

      executeBasicBlockInstruction(addr) {
        const current = addr >>> 0;
        if (this.softInstructions) {
          const site = this.getSoftInstructionSite(current);
          if (this.canExecuteSoftInstructionInBasicBlock(site) && this.handleSoftInstruction(current, site)) {
            return true;
          }
        }
        const hostCallStubs = this.hostCallStubs;
        if (this.invokeHostCallStub && hostCallStubs && hostCallStubs.has(current)) {
          return !!this.invokeHostCallStub(current);
        }
        return this.executeBasicInstruction(current);
      },

      executeLinearBasicBlock(eip, budget, entryLimit, entries, startVerified) {
        const start = eip >>> 0;
        const regs = this.cpu && this.cpu.regs ? this.cpu.regs : null;
        let canContinue = !!startVerified;
        if (budget <= 0 || entryLimit <= 0) {
          return 0;
        }
        if (!canContinue) {
          canContinue = this.canStartBasicBlockAt(start);
          if (!canContinue) {
            return 0;
          }
        }
        let executed = 0;
        let current = start;
        while (
          canContinue &&
          executed < budget &&
          executed < entryLimit &&
          this.running &&
          !this.yieldRequested
        ) {
          this.lastEip = current >>> 0;
          const ok = this.executeBasicBlockInstruction(current);
          if (!ok) {
            this.handleUnknownOpcodeAt(current);
            return executed;
          }
          executed += 1;
          const next = regs ? (regs[REG.EIP] >>> 0) : (this.readReg(REG.EIP) >>> 0);
          if (entries) {
            entries.push({
              addr: current >>> 0,
              next
            });
          }
          if (this.shouldYieldForTimeslice()) {
            break;
          }
          if (next === current) {
            break;
          }
          canContinue = this.canStartBasicBlockAt(next);
          if (!canContinue) {
            break;
          }
          current = next >>> 0;
        }
        return executed;
      },

      noteIntegerBackEdge(start, end) {
        const block = this.basicBlockCache.get(start);
        // A direct CALL terminates a block, so a loop starting with one
        // has no normal cache entry. The compiler can still inline it.
        let indexedFillProbe = false, carryMaskProbe = false;
        if (!block) {
          if (this.cpu.mem[start]!==0xe8 || this.callLoopCache.has(start) ||
              this.noteBasicBlockHotness(start)!==64) return;
        } else {
          if (block.wasmLoop || block.integerWarmup <= 0) return;
          const remaining = --block.integerWarmup;
          // Try the cheap indexed-fill recognizer once before this code
          // can be taken over by warmed straight-line blocks.
          indexedFillProbe = remaining === 32 && end-start === 34;
          // A hot decoded block can take over before a wide unrolled
          // bit-expansion loop reaches the normal back-edge threshold.
          if (remaining === 32 && end-start >= 64 && this.cpu.mem[end] === 0x72) {
            const mem = this.cpu.mem;
            for (let pc=start;pc<start+12;pc++) {
              if (mem[pc]===0xd1 && (mem[pc+1]&0xf8)===0xe8 &&
                  mem[pc+2]===0x19 && (mem[pc+3]&0xc0)===0xc0 &&
                  (mem[pc+3]&7)===((mem[pc+3]>>>3)&7)) {
                carryMaskProbe = true;
                break;
              }
            }
          }
          if (remaining !== 0 && !indexedFillProbe && !carryMaskProbe) return;
        }
        try {
          const run = indexedFillProbe ? KosEmu.emu.compileIndexedFill?.(this,start,end,shared) :
            KosEmu.emu.compileIntegerLoop(this, start, end, shared) ||
            KosEmu.emu.compileHotInteger?.(this,start,end);
          if (!run) return;
          if (block) {
            block.wasmLoop = run;
            // A block decoded on the first pass can include the loop header.
            // Split it so fall-through enters WASM on the first iteration.
            const starts = this.basicBlockPageMap.get(start >>> CODE_CACHE_CHUNK_SHIFT);
            if (starts) for (const key of Array.from(starts)) {
              const prior = this.basicBlockCache.get(key);
              if (!prior || key >= start || prior.end <= start || prior.wasmLoop) continue;
              const index = prior.entries.findIndex(entry => entry.addr === start);
              if (index <= 0 || prior.entries[index-1].next !== start) continue;
              this.invalidateBasicBlock(key);
              this.cacheBasicBlock(prior.entries.slice(0,index));
            }
          }
          else this.callLoopCache.set(start,run);
          this.wasmLoopCompiles++;
        } catch (error) {
          this.log("WASM integer loop skipped. " + error);
        }
      },

      // Short leaf functions and their callers often alternate integer and
      // floating point instructions. Follow the live code across forward
      // branches and calls. Back edges return to the loop profiler.
      executeHotPath(start, budget) {
        const {regs,mem,view} = this.cpu;
        if (this.segOverride || this.addrSizeOverride===16) return 0;
        const limit = Math.min(256,budget);
        let pc = start, count = 0, last = start;
        while (count<limit && pc+12<=mem.length) {
          if ((this.syscallSiteFilter[pc&4095] && this.syscallSiteSet.has(pc)) ||
              (this.hostCallStubs.size && this.hostCallStubs.has(pc))) break;
          const op = mem[pc], m = mem[pc+1];
          let next = pc+1;
          if ((op>=0xd8 && op<=0xdf) || ((op===0xf3 || op===0x66) && m===0x0f &&
               mem[pc+2]===(op===0xf3 ? 0x7e : 0xd6))) {
            const n = this.executeFloatRun(null,0,limit-count,pc);
            if (!n) break;
            count += n;
            last = this.lastEip;
            pc = regs[8];
            continue;
          } else if (op===0xe8) {
            const sp = (regs[4]-4)>>>0;
            if (sp+4>mem.length) break;
            next = (pc+5+view.getInt32(pc+1,true))>>>0;
            this.writeMem32(sp,pc+5);
            regs[4] = sp;
          } else if (op===0xc3) {
            if (regs[4]+4>mem.length) break;
            next = view.getUint32(regs[4],true);
            regs[4] += 4;
          } else if ((op>=0x70 && op<=0x7f) || op===0xeb) {
            const take=op===0xeb || shared.evalJccConditionJs(op&15,regs[9]);
            if (take && m>=128) break;
            next = pc+2+(take ? m : 0);
          } else if (op===0x0f && m>=0x80 && m<=0x8f) {
            const disp=view.getInt32(pc+2,true);
            if (disp<0) break;
            next=pc+6+(shared.evalJccConditionJs(m&15,regs[9]) ? disp : 0);
          } else if (op===0xf3 && m===0xab && !(regs[9]&0x400) && !this.segES &&
                     !(regs[7]&3) && this.cpu.u32 && regs[7]+4*regs[1]<=mem.length) {
            const first=regs[7]>>>2, end=first+regs[1];
            this.invalidateBasicBlocksForWrite(regs[7],4*regs[1]);
            this.cpu.u32.fill(regs[0],first,end);
            regs[7]=end*4;
            regs[1]=0;
            next=pc+2;
          } else if (op>=0x50 && op<=0x57) {
            const sp=(regs[4]-4)>>>0;
            if (sp+4>mem.length) break;
            this.writeMem32(sp,regs[op&7]);
            regs[4]=sp;
          } else if (op>=0x58 && op<=0x5f) {
            const sp=regs[4]>>>0;
            if (sp+4>mem.length) break;
            const value=view.getUint32(sp,true);
            regs[4]=sp+4;
            regs[op&7]=value;
          } else if (op===0x8f && m===5) {
            // POP to an absolute address. ESP-relative destinations use
            // the decoder, since their address depends on the new ESP.
            const sp=regs[4]>>>0, addr=view.getUint32(pc+2,true);
            if (sp+4>mem.length || addr+4>mem.length) break;
            const value=view.getUint32(sp,true);
            regs[4]=sp+4;
            this.writeMem32(addr,value);
            next=pc+6;
          } else if (op===0x0d || op===0x25 || op===0x35 || op===0xa9) {
            const a=regs[0], b=view.getUint32(pc+1,true);
            const value=op===0x0d ? a|b : op===0x35 ? a^b : a&b;
            regs[9]=shared.updateLogicFlags32Js(regs[9],value);
            if (op!==0xa9) regs[0]=value;
            next=pc+5;
          } else if (op>=0xb8 && op<=0xbf) {
            regs[op&7] = view.getUint32(pc+1,true);
            next = pc+5;
          } else if (op===0xa1 || op===0xa3) {
            const addr = view.getUint32(pc+1,true);
            if (addr+4>mem.length) break;
            if (op===0xa1) regs[0] = view.getUint32(addr,true);
            else this.writeMem32(addr,regs[0]);
            next = pc+5;
          } else if (op>=0x40 && op<=0x4f) {
            const i=op&7, a=regs[i], inc=op<0x48;
            const value=inc ? a+1 : a-1;
            const flags=inc ? shared.updateAddFlags32Js(regs[9],a,1,value) :
              shared.updateSubFlags32Js(regs[9],a,1,value);
            regs[9]=(flags&~1)|(regs[9]&1);
            regs[i]=value;
          } else if (op===0xff && (m===5 || m===13)) {
            const addr=view.getUint32(pc+2,true);
            if (addr+4>mem.length) break;
            const a=view.getUint32(addr,true), value=m===5 ? a+1 : a-1;
            const flags=m===5 ? shared.updateAddFlags32Js(regs[9],a,1,value) :
              shared.updateSubFlags32Js(regs[9],a,1,value);
            regs[9]=(flags&~1)|(regs[9]&1);
            this.writeMem32(addr,value);
            next=pc+6;
          } else if ((op===0xc1 || op===0xd1) && m>=224 && (m>>3)!==30) {
            const shift=shared.shiftRotateJs(regs[m&7],op===0xd1 ? 1 : mem[pc+2],32,(m>>3)&7,regs[9]);
            if (!shift.ok) break;
            regs[m&7]=shift.result;
            regs[9]=shift.flags;
            next=pc+(op===0xd1?2:3);
          } else if (op===0x83 && m>=0xd0 && m<=0xd7 && mem[pc+2]===0) {
            // ADC r32,0 is either ADD 1 or ADD 0; both give the exact flags.
            const dst=m&7, a=regs[dst], c=regs[9]&1;
            regs[9]=shared.updateAddFlags32Js(regs[9],a,c,a+c);
            regs[dst]=a+c;
            next=pc+3;
          } else if ((op===0x08 || op===0x38 || op===0x84) && m>=192) {
            const d=m&7, r=(m>>3)&7, shift=d>=4 ? 8 : 0;
            const a=(regs[d&3]>>>shift)&255, b=(regs[r&3]>>>(r>=4 ? 8:0))&255;
            if(op===0x38) regs[9]=shared.updateSubFlags8Js(regs[9],a,b,a-b);
            else {
              const value=op===0x08 ? (a|b) : (a&b);
              regs[9]=shared.updateLogicFlags8Js(regs[9],value);
              if(op===0x08) regs[d&3]=(regs[d&3]&~(255<<shift))|(value<<shift);
            }
            next=pc+2;
          } else if (op===0xf7 && (m&0xf8)===0xf0 && !regs[2] && regs[m&7]) {
            const divisor=regs[m&7], dividend=regs[0];
            regs[0]=Math.floor(dividend/divisor);
            regs[2]=dividend%divisor;
            next=pc+2;
          } else if ((op===0x69 || op===0x6b) && m>=192) {
            const a=regs[m&7]|0;
            const b=op===0x69 ? view.getInt32(pc+2,true) : view.getInt8(pc+2);
            const value=Math.imul(a,b);
            regs[(m>>3)&7]=value;
            regs[9]=(regs[9]&~0x801)|(a*b!==value ? 0x801 : 0);
            next=pc+(op===0x69 ? 6 : 3);
          } else if (op===0x05 || op===0x3d || op===0x2d) {
            const a=regs[0], b=view.getUint32(pc+1,true);
            const result=op===0x05 ? a+b : a-b;
            regs[9]=op===0x05 ? shared.updateAddFlags32Js(regs[9],a,b,result) :
              shared.updateSubFlags32Js(regs[9],a,b,result);
            if (op!==0x3d) regs[0]=result;
            next=pc+5;
          } else if (op===0x89 || op===0x8b || op===0x39 || op===0x3b || op===0x8d || op===0x8a ||
                     op===1 || op===3 || op===0x29 || op===0x2b || op===0x31 || op===0x09 || op===0x85 ||
                     op===0x83 || (op===0x0f && (m===0xaf || m===0xb6 || m===0xb7))) {
            const mul=op===0x0f && m===0xaf;
            const zx=op===0x0f && !mul, byte=op===0x8a || (zx && m===0xb6);
            const mod=op===0x0f ? mem[pc+2] : m;
            const r=(mod>>3)&7, b=mod&7;
            if (op===0x83 && r!==0 && r!==5 && r!==7) break;
            next=pc+(op===0x0f?3:2);
            let addr=0;
            if (mod<192) {
              if (b===4) {
                const sib=mem[next++], index=(sib>>3)&7;
                if (index!==4) addr=regs[index]<<(sib>>6);
                if ((sib&7)!==5 || mod>=64) addr+=regs[sib&7];
                else { addr+=view.getInt32(next,true); next+=4; }
              } else if (b===5 && mod<64) {
                addr=view.getUint32(next,true);
                next+=4;
              } else addr=regs[b];
              if (mod>=128) { addr+=view.getInt32(next,true); next+=4; }
              else if (mod>=64) addr+=view.getInt8(next++);
              addr >>>= 0;
              if (op!==0x8d && addr+(byte?1:zx?2:4)>mem.length) break;
            }
            if (op===0x8d || zx || op===0x8a) {
              if(op===0x8d) {
                if(mod>=192) break;
                regs[r]=addr;
              } else {
                const value=mod>=192 ? (byte ? ((regs[b&3]>>>(b>=4 ? 8 : 0))&255) : regs[b]&65535) :
                  byte ? mem[addr] : view.getUint16(addr,true);
                if (zx) regs[r]=value;
                else {
                  const shift=r>=4 ? 8 : 0;
                  regs[r&3]=(regs[r&3]&~(255<<shift))|(value<<shift);
                }
              }
              last=pc;
              pc=next;
              count++;
              continue;
            }
            const rm=mod>=192 ? regs[b] : view.getUint32(addr,true);
            const destReg=op!==0x83 && !!(op&2);
            const left=destReg ? regs[r] : rm;
            const right=op===0x83 ? view.getInt8(next++)>>>0 : destReg ? rm : regs[r];
            let value=right;
            if (mul) {
              value=Math.imul(left,right);
              const overflow=(left|0)*(right|0)!==value;
              regs[9]=(regs[9]&~0x801)|(overflow?0x801:0);
            } else if (op===1 || op===3 || (op===0x83 && r===0)) {
              value=left+right;
              regs[9]=shared.updateAddFlags32Js(regs[9],left,right,value);
            } else if (op===0x31 || op===0x09 || op===0x85) {
              value=op===0x31 ? left^right : op===0x09 ? left|right : left&right;
              regs[9]=shared.updateLogicFlags32Js(regs[9],value);
            } else if (op!==0x89 && op!==0x8b) {
              value=left-right;
              regs[9]=shared.updateSubFlags32Js(regs[9],left,right,value);
            }
            if (op!==0x39 && op!==0x3b && op!==0x85 && !(op===0x83 && r===7)) {
              if (destReg) regs[r]=value;
              else if (mod>=192) regs[b]=value;
              else this.writeMem32(addr,value);
            }
          } else break;
          count++;
          last=pc;
          pc=next;
        }
        if (count) {
          regs[8]=pc;
          this.lastEip=last;
          this.sliceTimeCheckCounter -= count-1;
        }
        return count;
      },

      executeCachedBasicBlock(eip, budget) {
        if (!this.basicBlockCache.size || budget <= 0) {
          return 0;
        }
        const regs = this.cpu && this.cpu.regs ? this.cpu.regs : null;
        const start = eip >>> 0;
        const block = this.basicBlockCache.get(start);
        if (!block) {
          this.basicBlockMisses += 1;
          return 0;
        }
        this.basicBlockHits += 1;
        if (block.jitEnabled && !this.traceOpcodes && !this.traceRegs) {
          // Profile all basic blocks, including straight-line code shared by
          // many callers. A loop can supersede an individual block later.
          const hits = ++block.executions;
          if (hits === 1 && KosEmu.emu.reuseWasmCode) {
            try {
              block.wasmLoop = KosEmu.emu.reuseWasmCode(this, block, shared, false);
              if (block.wasmLoop) block.loopWarmup = 0;
              else if (block.blockThreshold) block.wasmBlock = KosEmu.emu.reuseWasmCode(this, block, shared, true);
            } catch (error) {
              this.log("WASM cache lookup skipped. " + error);
            }
          }
          if (hits === block.blockThreshold && !block.wasmLoop && !block.wasmBlock && this.wasmBlockCompiles < 64) {
            try {
              // A single call must amortize code guards and the JS/WASM
              // boundary. Short generic prefixes can cost more than the
              // cached JS hot path; loop batches use a separate threshold.
              const MIN_GENERIC_BLOCK_OPS = 8;
              block.wasmBlock = KosEmu.emu.compileIntegerLoop(this, block.start, block.end, shared, block.entries) ||
                KosEmu.emu.compileHotInteger?.(this, block.start, block.end, block.entries, MIN_GENERIC_BLOCK_OPS);
              if (block.wasmBlock) this.wasmBlockCompiles++;
            } catch (error) {
              this.log("WASM block skipped. " + error);
            }
          }
          if (block.loopWarmup && --block.loopWarmup === 0 && this.wasmLoopCompiles < 64) {
            try {
              block.wasmLoop = KosEmu.emu.compileWasmLoop(this, block, shared);
              if (block.wasmLoop) this.wasmLoopCompiles++;
            } catch (error) {
              this.log("WASM loop compilation skipped. " + error);
            }
          }
          const compiled = block.wasmLoop || block.wasmBlock;
          if (compiled) {
            const count = compiled(budget);
            if (count) {
              this.sliceTimeCheckCounter -= count - 1;
              return count;
            }
          } else if (hits>=32 && hits>=block.blockThreshold && budget>1) {
            const count = this.executeHotPath(start,budget);
            if (count) return count;
          }
        }
        if (
          block.simplePlan &&
          (block.entries.length >>> 0) <= (budget >>> 0)
        ) {
          const fastExecuted = this.executeSimpleCachedBasicBlock(block);
          if (fastExecuted > 0) {
            return fastExecuted;
          }
        }
        let executed = 0;
        const entries = block.entries;
        for (let i = 0; i < entries.length && executed < budget && this.running && !this.yieldRequested; i += 1) {
          const entry = entries[i];
          if ((regs ? (regs[REG.EIP] >>> 0) : (this.readReg(REG.EIP) >>> 0)) !== entry.addr) {
            break;
          }
          this.lastEip = entry.addr >>> 0;
          if (block.floatOps && !this.traceOpcodes && !this.traceRegs) {
            const opcode = this.cpu.mem[entry.addr];
            if ((opcode >= 0xd8 && opcode <= 0xdf) || opcode === 0x0f || opcode === 0xf3 ||
                (opcode === 0x66 && this.cpu.mem[entry.addr+1]===0x0f && this.cpu.mem[entry.addr+2]===0xd6)) {
              const count = this.executeFloatRun(entries,i,Math.min(entries.length,i+budget-executed));
              if (count) {
                i += count-1;
                executed += count;
                this.sliceTimeCheckCounter -= count-1;
                if (this.shouldYieldForTimeslice()) break;
                continue;
              }
            }
          }
          const ok = this.executeBasicBlockInstruction(entry.addr);
          if (!ok) {
            this.invalidateBasicBlock(block.start);
            this.handleUnknownOpcodeAt(entry.addr);
            return executed;
          }
          executed += 1;
          if (this.shouldYieldForTimeslice()) {
            break;
          }
          if ((regs ? (regs[REG.EIP] >>> 0) : (this.readReg(REG.EIP) >>> 0)) !== entry.next) {
            break;
          }
        }
        return executed;
      },

      executeAndBuildBasicBlock(eip, budget) {
        const start = eip >>> 0;
        if (budget <= 1 || !this.canStartBasicBlockAt(start)) {
          return 0;
        }
        const entries = [];
        const executed = this.executeLinearBasicBlock(
          start,
          budget,
          this.basicBlockMaxEntries,
          entries,
          true
        );
        const precomputedSimplePlan = entries.length > 0 ? this.buildSimpleBasicBlockPlan(entries) : null;
        const canCacheSingleEntry = entries.length === 1;
        if (entries.length < 2 && !canCacheSingleEntry) {
          return executed;
        }
        const preferImmediateGenericSingleEntry =
          entries.length === 1 &&
          !precomputedSimplePlan &&
          this.cpuBackend === "js";
        let shouldCache =
          preferImmediateGenericSingleEntry ||
          (entries.length === 1 && !!precomputedSimplePlan) ||
          entries.length >= this.basicBlockImmediateCacheEntries;
        if (!shouldCache) {
          const hotCount = this.noteBasicBlockHotness(start);
          shouldCache = hotCount >= this.basicBlockHotThreshold;
        }
        if (shouldCache && this.cacheBasicBlockWithPlan(entries, precomputedSimplePlan)) {
          this.basicBlockPromotions += 1;
        }
        return executed;
      },

      clearBasicBlockCache() {
        this.basicBlockCache.clear();
        this.callLoopCache.clear();
        this.basicBlockPageMap.clear();
      },

      cacheBasicBlock(entries) {
        return this.cacheBasicBlockWithPlan(entries, null);
      },

      cacheBasicBlockWithPlan(entries, precomputedSimplePlan, codeBytes = this.cpu?.mem || this.imageData) {
        const plan = precomputedSimplePlan || this.buildSimpleBasicBlockPlan(entries);
        if (!entries || !entries.length) {
          return false;
        }
        const start = entries[0].addr >>> 0;
        const lastEntry = entries[entries.length - 1];
        const end = (lastEntry.end !== undefined ? lastEntry.end : lastEntry.next) >>> 0;
        if (end <= start) {
          return false;
        }
        if (this.basicBlockCache.size >= this.basicBlockCacheMax) {
          this.clearBasicBlockCache();
        }
        if (this.basicBlockCache.has(start)) {
          return false;
        }
        const block = {
          start,
          end,
          entries,
          pages: [],
          simplePlan: plan,
          floatOps: this.cpuBackend === "auto" && entries.length >= 2 && entries.some(entry => {
            const op = codeBytes?.[entry.addr];
            return (op >= 0xd8 && op <= 0xdf) || op === 0xf3 || op === 0x0f ||
              (op===0x66 && codeBytes[entry.addr+1]===0x0f && codeBytes[entry.addr+2]===0xd6);
          }),
          loopWarmup: this.cpuBackend === "auto" && this.cpuWasmHelperBackend &&
            KosEmu.emu.compileWasmLoop && codeBytes?.[end] === 0x75 ? 32 : 0,
          jitEnabled: !!(this.cpuBackend === "auto" && this.cpuWasmHelperBackend && KosEmu.emu.compileIntegerLoop),
          executions: 0,
          // Tiny blocks are cheaper to replay from the decoded JS plan.
          // Amortize compilation over at least 1,024 guest instructions.
          blockThreshold: entries.length >= (plan ? 8 : 4) ? Math.max(64, Math.ceil(1024 / entries.length)) : 0,
          wasmBlock: null,
          wasmLoop: null,
          integerWarmup: 64,
          preferWasmSimpleBackend: false
        };
        if (
          this.cpuBackend === "auto" &&
          block.simplePlan &&
          !block.simplePlan.jsOnly &&
          this.constructor &&
          typeof this.constructor.shouldPreferWasmSimpleBlock === "function"
        ) {
          block.preferWasmSimpleBackend = !!this.constructor.shouldPreferWasmSimpleBlock(block.simplePlan, entries.length);
        }
        if (
          (this.cpuBackend === "wasm" || (this.cpuBackend === "auto" && block.preferWasmSimpleBackend)) &&
          block.simplePlan &&
          !block.simplePlan.jsOnly &&
          (this.cpuBackend === "wasm" ? this.cpuHelperBackend : this.cpuWasmHelperBackend) &&
          typeof (this.cpuBackend === "wasm" ? this.cpuHelperBackend : this.cpuWasmHelperBackend).prepareSimpleBlockPlan === "function"
        ) {
          const prepareBackend = this.cpuBackend === "wasm" ? this.cpuHelperBackend : this.cpuWasmHelperBackend;
          block.simplePlan.prepared = prepareBackend.prepareSimpleBlockPlan(
            block.simplePlan.words,
            block.simplePlan.wordCount
          );
        }
        const startPage = start >>> CODE_CACHE_CHUNK_SHIFT;
        const endPage = Math.max(start, end - 1) >>> CODE_CACHE_CHUNK_SHIFT;
        for (let page = startPage; page <= endPage; page += 1) {
          let set = this.basicBlockPageMap.get(page);
          if (!set) {
            set = new Set();
            this.basicBlockPageMap.set(page, set);
          }
          set.add(start);
          block.pages.push(page);
        }
        markCodeCacheRange(this, start, end);
        this.basicBlockCache.set(start, block);
        this.basicBlockBuilds += 1;
        return true;
      },

      canSoftSiteFallThrough(site) {
        if (!site || !site.type) {
          return false;
        }
        return !(
          site.type === "loop" ||
          site.type === "call-rel32" ||
          site.type === "ret" ||
          site.type === "jcc" ||
          site.type === "jmp"
        );
      },

      prewarmSoftBasicBlocks(siteMap, limit) {
        if (!(siteMap instanceof Map) || !siteMap.size) {
          return 0;
        }
        const maxStarts = Math.max(0, limit | 0) | 0;
        if (!maxStarts) {
          return 0;
        }
        const fallthroughTargets = new Set();
        for (const [addr, site] of siteMap.entries()) {
          if (!this.canSoftSiteFallThrough(site) || !(site.len > 0)) {
            continue;
          }
          fallthroughTargets.add(((addr >>> 0) + (site.len >>> 0)) >>> 0);
        }
        let prepared = 0;
        for (const [addr] of siteMap.entries()) {
          if (prepared >= maxStarts) {
            break;
          }
          const start = addr >>> 0;
          if (fallthroughTargets.has(start) || this.basicBlockCache.has(start)) {
            continue;
          }
          const entries = [];
          const words = [];
          let current = start;
          while (
            entries.length < (this.basicBlockMaxEntries | 0) &&
            siteMap.has(current)
          ) {
            const site = siteMap.get(current);
            if (
              !this.canExecuteSoftInstructionInBasicBlock(site) ||
              !(site && site.len > 0) ||
              !this.canSoftSiteFallThrough(site)
            ) {
              break;
            }
            const next = (current + (site.len >>> 0)) >>> 0;
            if (!this.appendSimpleBlockRecordForSoftSite(site, words)) {
              break;
            }
            entries.push({
              addr: current >>> 0,
              next
            });
            current = next >>> 0;
          }
          if (entries.length < 2) {
            continue;
          }
          const plan = {
            words: Uint32Array.from(words),
            wordCount: words.length >>> 0
          };
          // Prewarming happens in load(), before the interpreter owns guest RAM.
          if (this.cacheBasicBlockWithPlan(entries, plan, this.imageData)) {
            prepared += 1;
          }
        }
        return prepared;
      },

      appendSimpleBlockRecord(target, kind, a, b, c, d) {
        target.push(kind >>> 0, a >>> 0, b >>> 0, c >>> 0, d >>> 0);
      },

      appendSimpleBlockRecordForSoftSite(site, target) {
        if (!site || !site.type || !target) {
          return false;
        }
        const bytes = site.bytes;
        if (!bytes || !bytes.length) {
          return false;
        }
        if (site.type === "inc-r32") {
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.INC_R32, site.reg & 7, 0, 0, 0);
          return true;
        }
        if (site.type === "dec-r32") {
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.DEC_R32, site.reg & 7, 0, 0, 0);
          return true;
        }
        if (site.type === "bswap") {
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.BSWAP_R32, site.reg & 7, 0, 0, 0);
          return true;
        }
        if (site.type === "and-al-imm8") {
          if ((site.len | 0) !== 2 || bytes.length < 2) {
            return false;
          }
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.ALU_AL_IMM8, 4, bytes[1] & 0xff, 1, 0);
          return true;
        }
        if (
          site.type === "mov8-rm-r" ||
          site.type === "mov8-r-rm"
        ) {
          if ((site.len | 0) !== 2 || bytes.length < 2) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const reg = (modrm >>> 3) & 7;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          this.appendSimpleBlockRecord(
            target,
            SIMPLE_BLOCK_OPS.MOV_R8_R8,
            site.type === "mov8-rm-r" ? rm : reg,
            site.type === "mov8-rm-r" ? reg : rm,
            0,
            0
          );
          return true;
        }
        if (site.type === "testb-imm8") {
          if ((site.len | 0) !== 3 || bytes.length < 3) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.ALU_R8_IMM8, rm, bytes[2] & 0xff, 8, 0);
          return true;
        }
        if (site.type === "shlb-mem1") {
          if ((site.len | 0) !== 2 || bytes.length < 2) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.SHIFT_R8_IMM, rm, 1, 4, 0);
          return true;
        }
        if (site.type === "shrb-mem-imm") {
          if ((site.len | 0) < 3 || bytes.length < 3) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          this.appendSimpleBlockRecord(
            target,
            SIMPLE_BLOCK_OPS.SHIFT_R8_IMM,
            rm,
            bytes[bytes.length - 1] & 0x1f,
            5,
            0
          );
          return true;
        }
        if (site.type === "shl32-imm" || site.type === "shr32-imm") {
          if ((site.len | 0) < 3 || bytes.length < 3) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          this.appendSimpleBlockRecord(
            target,
            SIMPLE_BLOCK_OPS.SHIFT_R32_IMM,
            rm,
            bytes[bytes.length - 1] & 0x1f,
            site.type === "shr32-imm" ? 5 : 4,
            0
          );
          return true;
        }
        if (
          site.type === "mov32-rm-r" ||
          site.type === "mov32-r-rm" ||
          site.type === "xor32-rm-r" ||
          site.type === "or32-rm-r"
        ) {
          if ((site.len | 0) !== 2 || bytes.length < 2) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const reg = (modrm >>> 3) & 7;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          if (site.type === "mov32-rm-r") {
            this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.MOV_R32_R32, rm, reg, 0, 0);
            return true;
          }
          if (site.type === "mov32-r-rm") {
            this.appendSimpleBlockRecord(target, SIMPLE_BLOCK_OPS.MOV_R32_R32, reg, rm, 0, 0);
            return true;
          }
          this.appendSimpleBlockRecord(
            target,
            SIMPLE_BLOCK_OPS.ALU_R32_R32,
            rm,
            reg,
            site.type === "xor32-rm-r" ? 6 : 1,
            1
          );
          return true;
        }
        if (site.type === "alu-imm") {
          const opcode = site.opcode & 0xff;
          const regField = site.regField & 7;
          if (opcode === 0x80 || opcode === 0x82) {
            if (
              (regField !== 0 && regField !== 1 && regField !== 2 && regField !== 3 && regField !== 4 && regField !== 5 && regField !== 6 && regField !== 7) ||
              (site.len | 0) < 3 ||
              bytes.length < 3
            ) {
              return false;
            }
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const rm = modrm & 7;
            if (mod !== 3) {
              return false;
            }
            this.appendSimpleBlockRecord(
              target,
              SIMPLE_BLOCK_OPS.ALU_R8_IMM8,
              rm,
              bytes[bytes.length - 1] & 0xff,
              regField,
              regField === 7 ? 0 : 1
            );
            return true;
          }
          if (
            (opcode !== 0x81 && opcode !== 0x83) ||
            (regField !== 0 && regField !== 1 && regField !== 2 && regField !== 3 && regField !== 4 && regField !== 5 && regField !== 6 && regField !== 7)
          ) {
            return false;
          }
          if (
            (opcode === 0x81 && ((site.len | 0) !== 6 || bytes.length < 6)) ||
            (opcode === 0x83 && ((site.len | 0) !== 3 || bytes.length < 3))
          ) {
            return false;
          }
          const modrm = bytes[1] & 0xff;
          const mod = (modrm >>> 6) & 3;
          const rm = modrm & 7;
          if (mod !== 3) {
            return false;
          }
          const imm = opcode === 0x81
            ? (
              (bytes[2] & 0xff) |
              ((bytes[3] & 0xff) << 8) |
              ((bytes[4] & 0xff) << 16) |
              ((bytes[5] & 0xff) << 24)
            ) >>> 0
            : ((bytes[2] << 24) >> 24) >>> 0;
          this.appendSimpleBlockRecord(
            target,
            SIMPLE_BLOCK_OPS.ALU_R32_IMM32,
            rm,
            imm,
            regField,
            regField === 7 ? 0 : 1
          );
          return true;
        }
        return false;
      },

      buildSimpleBasicBlockPlan(entries) {
        if (!entries || !entries.length) {
          return null;
        }
        const words = [];
        let jsOnly = false;
        const push = (kind, a, b, c, d) => this.appendSimpleBlockRecord(words, kind, a, b, c, d);
        const pushJsOnly = (kind, a, b, c, d) => {
          jsOnly = true;
          push(kind, a, b, c, d);
        };
        const allowJsOnlyOps = this.cpuBackend !== "wasm";
        const packSimpleMem32Operand = (modrmInfo) => {
          if (!modrmInfo || (modrmInfo.mod | 0) === 3 || (modrmInfo.addrSize | 0) !== 32) {
            return null;
          }
          const scale = modrmInfo.scale | 0;
          if (scale !== 1 && scale !== 2 && scale !== 4 && scale !== 8) {
            return null;
          }
          const base = modrmInfo.baseReg >= 0 ? (((modrmInfo.baseReg & 7) + 1) & 0xff) : 0;
          const index = modrmInfo.indexReg >= 0 ? (((modrmInfo.indexReg & 7) + 1) & 0xff) : 0;
          return ((base & 0xff) | ((index & 0xff) << 8) | ((scale & 0xff) << 16)) >>> 0;
        };
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          const addr = entry.addr >>> 0;
          const next = entry.next >>> 0;
          const isLastEntry = i === (entries.length - 1);
          const len = this.getBasicBlockEntryLength(addr, next) >>> 0;
          if (!len || len > 8) {
            return null;
          }
          if (
            this.softInstructionSites &&
            this.softInstructionSites.has(addr)
          ) {
            const site = this.softInstructionSites.get(addr);
            if (
              site &&
              (site.len >>> 0) === len &&
              this.canExecuteSoftInstructionInBasicBlock(site) &&
              this.appendSimpleBlockRecordForSoftSite(site, words)
            ) {
              continue;
            }
          }
          const bytes = this.readMemBlock(addr, len);
          if (!bytes || bytes.length < len) {
            return null;
          }
          const opcode = bytes[0] & 0xff;
          if (opcode === 0x90 && len === 1) {
            push(SIMPLE_BLOCK_OPS.NOP, 0, 0, 0, 0);
            continue;
          }
          if (opcode >= 0x70 && opcode <= 0x7f && len === 2) {
            if (!allowJsOnlyOps || !isLastEntry) {
              return null;
            }
            const fallthrough = next >>> 0;
            const taken = (fallthrough + ((bytes[1] << 24) >> 24)) >>> 0;
            pushJsOnly(SIMPLE_BLOCK_OPS.JCC, opcode & 0x0f, taken, fallthrough, 0);
            continue;
          }
          if (opcode === 0xeb && len === 2) {
            if (!allowJsOnlyOps || !isLastEntry) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.JMP, (next + ((bytes[1] << 24) >> 24)) >>> 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xe9 && len === 5) {
            if (!allowJsOnlyOps || !isLastEntry) {
              return null;
            }
            const rel =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            pushJsOnly(SIMPLE_BLOCK_OPS.JMP, (next + rel) >>> 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xe8 && len === 5) {
            if (!allowJsOnlyOps || !isLastEntry) {
              return null;
            }
            const rel =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            pushJsOnly(SIMPLE_BLOCK_OPS.CALL_REL32, (next + rel) >>> 0, next >>> 0, 0, 0);
            continue;
          }
          if (opcode === 0xc3 && len === 1) {
            if (!allowJsOnlyOps || !isLastEntry) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.RET, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xac && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.LODSB, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xad && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.LODSD, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xaa && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.STOSB, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xab && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.STOSD, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xd7 && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.XLAT, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xa1 && len === 5) {
            if (!allowJsOnlyOps) {
              return null;
            }
            const imm =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            pushJsOnly(SIMPLE_BLOCK_OPS.MOV_R32_MEM32, REG.EAX, 0, imm >>> 0, 0);
            continue;
          }
          if (opcode === 0xa3 && len === 5) {
            if (!allowJsOnlyOps) {
              return null;
            }
            const imm =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            pushJsOnly(SIMPLE_BLOCK_OPS.MOV_MEM32_R32, REG.EAX, 0, imm >>> 0, 0);
            continue;
          }
          if (opcode >= 0x50 && opcode <= 0x57 && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.PUSH_R32, opcode & 7, 0, 0, 0);
            continue;
          }
          if (opcode >= 0x58 && opcode <= 0x5f && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.POP_R32, opcode & 7, 0, 0, 0);
            continue;
          }
          if (opcode >= 0x40 && opcode <= 0x47 && len === 1) {
            push(SIMPLE_BLOCK_OPS.INC_R32, opcode & 7, 0, 0, 0);
            continue;
          }
          if (opcode >= 0x48 && opcode <= 0x4f && len === 1) {
            push(SIMPLE_BLOCK_OPS.DEC_R32, opcode & 7, 0, 0, 0);
            continue;
          }
          if (opcode >= 0xb8 && opcode <= 0xbf && len === 5) {
            const imm =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            push(SIMPLE_BLOCK_OPS.MOV_R32_IMM32, opcode & 7, imm, 0, 0);
            continue;
          }
          if (opcode >= 0xb0 && opcode <= 0xb7 && len === 2) {
            push(SIMPLE_BLOCK_OPS.MOV_R8_IMM8, opcode & 7, bytes[1] & 0xff, 0, 0);
            continue;
          }
          if (opcode === 0xa8 && len === 2) {
            push(SIMPLE_BLOCK_OPS.ALU_AL_IMM8, 8, bytes[1] & 0xff, 0, 0);
            continue;
          }
          if (opcode === 0xc7 && len === 6) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField !== 0) {
              return null;
            }
            const imm =
              (bytes[2] & 0xff) |
              ((bytes[3] & 0xff) << 8) |
              ((bytes[4] & 0xff) << 16) |
              ((bytes[5] & 0xff) << 24);
            push(SIMPLE_BLOCK_OPS.MOV_R32_IMM32, rm, imm, 0, 0);
            continue;
          }
          if (opcode === 0xc6 && len === 3) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField !== 0) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.MOV_R8_IMM8, rm, bytes[2] & 0xff, 0, 0);
            continue;
          }
          if (
            allowJsOnlyOps &&
            (
              opcode === 0x00 ||
              opcode === 0x01 ||
              opcode === 0x02 ||
              opcode === 0x03 ||
              opcode === 0x08 ||
              opcode === 0x09 ||
              opcode === 0x0a ||
              opcode === 0x0b ||
              opcode === 0x10 ||
              opcode === 0x11 ||
              opcode === 0x12 ||
              opcode === 0x13 ||
              opcode === 0x18 ||
              opcode === 0x19 ||
              opcode === 0x1a ||
              opcode === 0x1b ||
              opcode === 0x20 ||
              opcode === 0x21 ||
              opcode === 0x22 ||
              opcode === 0x23 ||
              opcode === 0x28 ||
              opcode === 0x29 ||
              opcode === 0x2a ||
              opcode === 0x2b ||
              opcode === 0x30 ||
              opcode === 0x31 ||
              opcode === 0x32 ||
              opcode === 0x33 ||
              opcode === 0x38 ||
              opcode === 0x39 ||
              opcode === 0x3a ||
              opcode === 0x84 ||
              opcode === 0x85 ||
              opcode === 0x8b ||
              opcode === 0x88 ||
              opcode === 0x89 ||
              opcode === 0x8a ||
              opcode === 0x8d ||
              opcode === 0x3b ||
              opcode === 0x80 ||
              opcode === 0x82 ||
              opcode === 0x83 ||
              opcode === 0xc6 ||
              opcode === 0xfe ||
              opcode === 0xf6 ||
              opcode === 0xf7
            )
          ) {
            const modrmInfo = this.getCachedModRmInfo(addr, bytes, 1);
            const packedMem = packSimpleMem32Operand(modrmInfo);
            if (packedMem !== null) {
              const aluOp =
                (opcode === 0x01 || opcode === 0x03) ? 0
                  : ((opcode === 0x09 || opcode === 0x0b) ? 1
                    : ((opcode === 0x11 || opcode === 0x13) ? 2
                      : ((opcode === 0x19 || opcode === 0x1b) ? 3
                        : ((opcode === 0x21 || opcode === 0x23) ? 4
                          : ((opcode === 0x29 || opcode === 0x2b) ? 5
                            : ((opcode === 0x31 || opcode === 0x33) ? 6
                              : ((opcode === 0x39 || opcode === 0x3b) ? 7
                                : (opcode === 0x85 ? 8 : -1))))))));
              if (opcode === 0x8d && len === (1 + modrmInfo.size)) {
                pushJsOnly(SIMPLE_BLOCK_OPS.LEA_R32_MEM32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                continue;
              }
              if (
                len === (1 + modrmInfo.size) &&
                (
                  opcode === 0x01 ||
                  opcode === 0x09 ||
                  opcode === 0x11 ||
                  opcode === 0x19 ||
                  opcode === 0x21 ||
                  opcode === 0x29 ||
                  opcode === 0x31 ||
                  opcode === 0x39 ||
                  opcode === 0x85
                )
              ) {
                pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM32_R32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, aluOp);
                continue;
              }
              if (
                len === (1 + modrmInfo.size) &&
                (
                  opcode === 0x03 ||
                  opcode === 0x0b ||
                  opcode === 0x13 ||
                  opcode === 0x1b ||
                  opcode === 0x23 ||
                  opcode === 0x2b ||
                  opcode === 0x33
                )
              ) {
                pushJsOnly(SIMPLE_BLOCK_OPS.ALU_R32_MEM32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, aluOp);
                continue;
              }
              const byteAluOp =
                (opcode === 0x00 || opcode === 0x02) ? 0
                  : ((opcode === 0x08 || opcode === 0x0a) ? 1
                    : ((opcode === 0x10 || opcode === 0x12) ? 2
                      : ((opcode === 0x18 || opcode === 0x1a) ? 3
                        : ((opcode === 0x20 || opcode === 0x22) ? 4
                          : ((opcode === 0x28 || opcode === 0x2a) ? 5
                            : ((opcode === 0x30 || opcode === 0x32) ? 6
                              : ((opcode === 0x38 || opcode === 0x3a) ? 7
                                : (opcode === 0x84 ? 8 : -1))))))));
              if (opcode === 0x88 && len === (1 + modrmInfo.size)) {
                pushJsOnly(SIMPLE_BLOCK_OPS.MOV_MEM8_R8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                continue;
              }
              if (opcode === 0x8a && len === (1 + modrmInfo.size)) {
                pushJsOnly(SIMPLE_BLOCK_OPS.MOV_R8_MEM8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                continue;
              }
              if (
                len === (1 + modrmInfo.size) &&
                (
                  opcode === 0x00 ||
                  opcode === 0x08 ||
                  opcode === 0x10 ||
                  opcode === 0x18 ||
                  opcode === 0x20 ||
                  opcode === 0x28 ||
                  opcode === 0x30 ||
                  opcode === 0x38 ||
                  opcode === 0x84
                )
              ) {
                pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM8_R8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, byteAluOp);
                continue;
              }
              if (
                len === (1 + modrmInfo.size) &&
                (
                  opcode === 0x02 ||
                  opcode === 0x0a ||
                  opcode === 0x12 ||
                  opcode === 0x1a ||
                  opcode === 0x22 ||
                  opcode === 0x2a ||
                  opcode === 0x32 ||
                  opcode === 0x3a
                )
              ) {
                pushJsOnly(SIMPLE_BLOCK_OPS.ALU_R8_MEM8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, byteAluOp);
                continue;
              }
              if ((opcode === 0x8b || opcode === 0x89 || opcode === 0x3b) && len === (1 + modrmInfo.size)) {
                if (opcode === 0x8b) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.MOV_R32_MEM32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
                if (opcode === 0x89) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.MOV_MEM32_R32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
                pushJsOnly(SIMPLE_BLOCK_OPS.CMP_R32_MEM32, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, 0);
                continue;
              }
              if ((opcode === 0x80 || opcode === 0x82 || opcode === 0x83 || opcode === 0xc6) && len === (1 + modrmInfo.size + 1)) {
                const imm8 = bytes[1 + modrmInfo.size] & 0xff;
                if (opcode === 0xc6) {
                  if ((modrmInfo.reg & 7) !== 0) {
                    return null;
                  }
                  pushJsOnly(SIMPLE_BLOCK_OPS.MOV_MEM8_IMM8, 0, packedMem, modrmInfo.disp >>> 0, imm8);
                  continue;
                }
                if (opcode === 0x83) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM32_IMM8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, imm8);
                  continue;
                }
                pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM8_IMM8, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, imm8);
                continue;
              }
              if (opcode === 0xfe) {
                const regField = modrmInfo.reg & 7;
                if (regField === 0 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM8, 2, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
                if (regField === 1 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM8, 3, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
              }
              if (opcode === 0xf6) {
                const regField = modrmInfo.reg & 7;
                if ((regField === 0 || regField === 1) && len === (1 + modrmInfo.size + 1)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM8_IMM8, 8, packedMem, modrmInfo.disp >>> 0, bytes[1 + modrmInfo.size] & 0xff);
                  continue;
                }
                if (regField === 2 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM8, 0, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
                if (regField === 3 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM8, 1, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
              }
              if (opcode === 0xf7) {
                const regField = modrmInfo.reg & 7;
                if ((regField === 0 || regField === 1) && len === (1 + modrmInfo.size + 4)) {
                  const imm =
                    (bytes[1 + modrmInfo.size] & 0xff) |
                    ((bytes[2 + modrmInfo.size] & 0xff) << 8) |
                    ((bytes[3 + modrmInfo.size] & 0xff) << 16) |
                    ((bytes[4 + modrmInfo.size] & 0xff) << 24);
                  pushJsOnly(SIMPLE_BLOCK_OPS.ALU_MEM32_IMM32, 8, packedMem, modrmInfo.disp >>> 0, imm >>> 0);
                  continue;
                }
                if (regField === 2 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM32, 0, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
                if (regField === 3 && len === (1 + modrmInfo.size)) {
                  pushJsOnly(SIMPLE_BLOCK_OPS.UNARY_MEM32, 1, packedMem, modrmInfo.disp >>> 0, 0);
                  continue;
                }
              }
            }
          }
          if (opcode === 0x0f && len === 2) {
            const op2 = bytes[1] & 0xff;
            if (op2 >= 0xc8 && op2 <= 0xcf) {
              push(SIMPLE_BLOCK_OPS.BSWAP_R32, op2 & 7, 0, 0, 0);
              continue;
            }
            return null;
          }
          if (opcode === 0xf8 && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.CLC, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0xf9 && len === 1) {
            if (!allowJsOnlyOps) {
              return null;
            }
            pushJsOnly(SIMPLE_BLOCK_OPS.STC, 0, 0, 0, 0);
            continue;
          }
          if (opcode === 0x0f && len >= 3) {
            const op2 = bytes[1] & 0xff;
            const modrm = bytes[2] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (op2 >= 0x80 && op2 <= 0x8f && len === 6) {
              if (!allowJsOnlyOps || !isLastEntry) {
                return null;
              }
              const rel =
                (bytes[2] & 0xff) |
                ((bytes[3] & 0xff) << 8) |
                ((bytes[4] & 0xff) << 16) |
                ((bytes[5] & 0xff) << 24);
              pushJsOnly(SIMPLE_BLOCK_OPS.JCC, op2 & 0x0f, (next + rel) >>> 0, next >>> 0, 0);
              continue;
            }
            if (allowJsOnlyOps && (op2 === 0xb6 || op2 === 0xb7 || op2 === 0xbe || op2 === 0xbf) && mod !== 3) {
              const modrmInfo = this.getCachedModRmInfo(addr, bytes, 2);
              const packedMem = packSimpleMem32Operand(modrmInfo);
              if (packedMem !== null && len === (2 + modrmInfo.size)) {
                const mode = op2 === 0xb6 ? 0 : (op2 === 0xb7 ? 1 : (op2 === 0xbe ? 2 : 3));
                pushJsOnly(SIMPLE_BLOCK_OPS.MOVX_R32_MEM, modrmInfo.reg & 7, packedMem, modrmInfo.disp >>> 0, mode);
                continue;
              }
            }
            if (mod !== 3) {
              return null;
            }
            if (op2 >= 0x40 && op2 <= 0x4f && len === 3) {
              push(SIMPLE_BLOCK_OPS.CMOVCC_R32_R32, reg, rm, op2 & 0x0f, 0);
              continue;
            }
            if (op2 >= 0x90 && op2 <= 0x9f && len === 3) {
              push(SIMPLE_BLOCK_OPS.SETCC_R8, rm, op2 & 0x0f, 0, 0);
              continue;
            }
            if (op2 === 0xaf && len === 3) {
              push(SIMPLE_BLOCK_OPS.IMUL_R32_R32, reg, rm, 0, 0);
              continue;
            }
            if ((op2 === 0xb6 || op2 === 0xb7 || op2 === 0xbe || op2 === 0xbf) && len === 3) {
              const mode = op2 === 0xb6 ? 0 : (op2 === 0xb7 ? 1 : (op2 === 0xbe ? 2 : 3));
              push(SIMPLE_BLOCK_OPS.MOVX_R32_R, reg, rm, mode, 0);
              continue;
            }
            if ((op2 === 0xbc || op2 === 0xbd) && len === 3) {
              push(SIMPLE_BLOCK_OPS.BITSCAN_R32_R32, reg, rm, op2 === 0xbd ? 1 : 0, 0);
              continue;
            }
            if ((op2 === 0xa3 || op2 === 0xab || op2 === 0xb3 || op2 === 0xbb) && len === 3) {
              const op = op2 === 0xa3 ? 4 : (op2 === 0xab ? 5 : (op2 === 0xb3 ? 6 : 7));
              push(SIMPLE_BLOCK_OPS.BITTEST_R32_R32, rm, reg, op, 0);
              continue;
            }
            if (op2 === 0xba && len === 4) {
              if (reg !== 4 && reg !== 5 && reg !== 6 && reg !== 7) {
                return null;
              }
              push(SIMPLE_BLOCK_OPS.BITTEST_R32_IMM, rm, bytes[3] & 0xff, reg, 0);
              continue;
            }
            if (op2 === 0xb1 && len === 3) {
              push(SIMPLE_BLOCK_OPS.CMPXCHG_R32_R32, rm, reg, 0, 0);
              continue;
            }
            if (op2 === 0xc0 && len === 3) {
              push(SIMPLE_BLOCK_OPS.XADD_R8_R8, rm, reg, 0, 0);
              continue;
            }
            if (op2 === 0xc1 && len === 3) {
              push(SIMPLE_BLOCK_OPS.XADD_R32_R32, rm, reg, 0, 0);
              continue;
            }
            return null;
          }
          if (
            (opcode === 0x04 ||
              opcode === 0x0c ||
              opcode === 0x14 ||
              opcode === 0x24 ||
              opcode === 0x2c ||
              opcode === 0x34 ||
              opcode === 0x3c) &&
            len === 2
          ) {
            const op = opcode === 0x04 ? 0
              : (opcode === 0x0c ? 1
                : (opcode === 0x14 ? 2
                  : (opcode === 0x24 ? 4
                    : (opcode === 0x2c ? 5
                      : (opcode === 0x34 ? 6 : 7)))));
            push(SIMPLE_BLOCK_OPS.ALU_AL_IMM8, op, bytes[1] & 0xff, opcode === 0x3c ? 0 : 1, 0);
            continue;
          }
          if ((opcode === 0x80 || opcode === 0x82 || opcode === 0xf6) && len === 3) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            if (opcode === 0xf6) {
              if (regField !== 0) {
                return null;
              }
              push(SIMPLE_BLOCK_OPS.ALU_R8_IMM8, rm, bytes[2] & 0xff, 8, 0);
              continue;
            }
            if (regField !== 0 && regField !== 1 && regField !== 2 && regField !== 3 && regField !== 4 && regField !== 5 && regField !== 6 && regField !== 7) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.ALU_R8_IMM8, rm, bytes[2] & 0xff, regField, regField === 7 ? 0 : 1);
            continue;
          }
          if (
            (opcode === 0x05 ||
              opcode === 0x0d ||
              opcode === 0x15 ||
              opcode === 0x25 ||
              opcode === 0x2d ||
              opcode === 0x35 ||
              opcode === 0x3d) &&
            len === 5
          ) {
            const imm =
              (bytes[1] & 0xff) |
              ((bytes[2] & 0xff) << 8) |
              ((bytes[3] & 0xff) << 16) |
              ((bytes[4] & 0xff) << 24);
            const op = opcode === 0x05 ? 0
              : (opcode === 0x0d ? 1
                : (opcode === 0x15 ? 2
                  : (opcode === 0x25 ? 4
                    : (opcode === 0x2d ? 5
                      : (opcode === 0x35 ? 6 : 7)))));
            push(SIMPLE_BLOCK_OPS.ALU_R32_IMM32, REG.EAX, imm, op, opcode === 0x3d ? 0 : 1);
            continue;
          }
          if ((opcode === 0x81 && len === 6) || (opcode === 0x83 && len === 3)) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            if (regField !== 0 && regField !== 1 && regField !== 2 && regField !== 3 && regField !== 4 && regField !== 5 && regField !== 6 && regField !== 7) {
              return null;
            }
            const imm = opcode === 0x81
              ? (
                (bytes[2] & 0xff) |
                ((bytes[3] & 0xff) << 8) |
                ((bytes[4] & 0xff) << 16) |
                ((bytes[5] & 0xff) << 24)
              ) >>> 0
              : ((bytes[2] << 24) >> 24) >>> 0;
            push(SIMPLE_BLOCK_OPS.ALU_R32_IMM32, rm, imm, regField, regField === 7 ? 0 : 1);
            continue;
          }
          if (
            opcode === 0x88 ||
            opcode === 0x8a
          ) {
            if (len !== 2) {
              return null;
            }
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.MOV_R8_R8, opcode === 0x88 ? rm : reg, opcode === 0x88 ? reg : rm, 0, 0);
            continue;
          }
          if (opcode === 0xd0 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R8_IMM, rm, 1, regField, 0);
            continue;
          }
          if (opcode === 0xd2 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R8_IMM, rm, 0, regField, 1);
            continue;
          }
          if (opcode === 0xc0 && len === 3) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R8_IMM, rm, bytes[2] & 0x1f, regField, 0);
            continue;
          }
          if (opcode === 0xd1 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R32_IMM, rm, 1, regField, 0);
            continue;
          }
          if (opcode === 0xc1 && len === 3) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R32_IMM, rm, bytes[2] & 0x1f, regField, 0);
            continue;
          }
          if (opcode === 0xd3 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3 || regField === 6) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.SHIFT_R32_IMM, rm, 0, regField, 1);
            continue;
          }
          if (
            opcode === 0x00 ||
            opcode === 0x02 ||
            opcode === 0x08 ||
            opcode === 0x0a ||
            opcode === 0x10 ||
            opcode === 0x12 ||
            opcode === 0x18 ||
            opcode === 0x1a ||
            opcode === 0x20 ||
            opcode === 0x22 ||
            opcode === 0x28 ||
            opcode === 0x2a ||
            opcode === 0x30 ||
            opcode === 0x32 ||
            opcode === 0x38 ||
            opcode === 0x3a ||
            opcode === 0x84
          ) {
            if (len !== 2) {
              return null;
            }
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            if (opcode === 0x84) {
              push(SIMPLE_BLOCK_OPS.ALU_R8_R8, rm, reg, 8, 0);
              continue;
            }
            const op = opcode === 0x00 || opcode === 0x02 ? 0
              : (opcode === 0x08 || opcode === 0x0a ? 1
                : (opcode === 0x10 || opcode === 0x12 ? 2
                  : (opcode === 0x18 || opcode === 0x1a ? 3
                    : (opcode === 0x20 || opcode === 0x22 ? 4
                      : (opcode === 0x28 || opcode === 0x2a ? 5
                        : (opcode === 0x30 || opcode === 0x32 ? 6 : 7))))));
            const writeResult = opcode !== 0x38 && opcode !== 0x3a;
            if (
              opcode === 0x00 ||
              opcode === 0x08 ||
              opcode === 0x10 ||
              opcode === 0x18 ||
              opcode === 0x20 ||
              opcode === 0x28 ||
              opcode === 0x30 ||
              opcode === 0x38
            ) {
              push(SIMPLE_BLOCK_OPS.ALU_R8_R8, rm, reg, op, writeResult ? 1 : 0);
            } else {
              push(SIMPLE_BLOCK_OPS.ALU_R8_R8, reg, rm, op, writeResult ? 1 : 0);
            }
            continue;
          }
          if (opcode === 0x86 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.XCHG_R8_R8, rm, reg, 0, 0);
            continue;
          }
          if (
            opcode === 0x89 ||
            opcode === 0x8b ||
            opcode === 0x01 ||
            opcode === 0x03 ||
            opcode === 0x09 ||
            opcode === 0x0b ||
            opcode === 0x11 ||
            opcode === 0x13 ||
            opcode === 0x19 ||
            opcode === 0x1b ||
            opcode === 0x21 ||
            opcode === 0x23 ||
            opcode === 0x29 ||
            opcode === 0x2b ||
            opcode === 0x31 ||
            opcode === 0x33 ||
            opcode === 0x39 ||
            opcode === 0x3b ||
            opcode === 0x85
          ) {
            if (len !== 2) {
              return null;
            }
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            if (opcode === 0x89) {
              push(SIMPLE_BLOCK_OPS.MOV_R32_R32, rm, reg, 0, 0);
              continue;
            }
            if (opcode === 0x8b) {
              push(SIMPLE_BLOCK_OPS.MOV_R32_R32, reg, rm, 0, 0);
              continue;
            }
            if (opcode === 0x85) {
              push(SIMPLE_BLOCK_OPS.ALU_R32_R32, rm, reg, 8, 0);
              continue;
            }
            if (opcode === 0x39) {
              push(SIMPLE_BLOCK_OPS.ALU_R32_R32, rm, reg, 7, 0);
              continue;
            }
            if (opcode === 0x3b) {
              push(SIMPLE_BLOCK_OPS.ALU_R32_R32, reg, rm, 7, 0);
              continue;
            }
            const op = opcode === 0x01 || opcode === 0x03 ? 0
              : (opcode === 0x09 || opcode === 0x0b ? 1
                : (opcode === 0x11 || opcode === 0x13 ? 2
                  : (opcode === 0x19 || opcode === 0x1b ? 3
                    : (opcode === 0x21 || opcode === 0x23 ? 4
                      : (opcode === 0x29 || opcode === 0x2b ? 5 : 6)))));
            if (
              opcode === 0x01 ||
              opcode === 0x09 ||
              opcode === 0x11 ||
              opcode === 0x19 ||
              opcode === 0x21 ||
              opcode === 0x29 ||
              opcode === 0x31
            ) {
              push(SIMPLE_BLOCK_OPS.ALU_R32_R32, rm, reg, op, 1);
            } else {
              push(SIMPLE_BLOCK_OPS.ALU_R32_R32, reg, rm, op, 1);
            }
            continue;
          }
          if (opcode === 0x87 && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const reg = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            push(SIMPLE_BLOCK_OPS.XCHG_R32_R32, rm, reg, 0, 0);
            continue;
          }
          if ((opcode === 0xfe || opcode === 0xff || opcode === 0xf6 || opcode === 0xf7) && len === 2) {
            const modrm = bytes[1] & 0xff;
            const mod = (modrm >>> 6) & 3;
            const regField = (modrm >>> 3) & 7;
            const rm = modrm & 7;
            if (mod !== 3) {
              return null;
            }
            if (opcode === 0xfe) {
              if (regField === 0) {
                push(SIMPLE_BLOCK_OPS.UNARY_R8, rm, 2, 0, 0);
                continue;
              }
              if (regField === 1) {
                push(SIMPLE_BLOCK_OPS.UNARY_R8, rm, 3, 0, 0);
                continue;
              }
              return null;
            }
            if (opcode === 0xff) {
              if (regField === 0) {
                push(SIMPLE_BLOCK_OPS.UNARY_R32, rm, 2, 0, 0);
                continue;
              }
              if (regField === 1) {
                push(SIMPLE_BLOCK_OPS.UNARY_R32, rm, 3, 0, 0);
                continue;
              }
              return null;
            }
            if (regField === 2) {
              push(opcode === 0xf6 ? SIMPLE_BLOCK_OPS.UNARY_R8 : SIMPLE_BLOCK_OPS.UNARY_R32, rm, 0, 0, 0);
              continue;
            }
            if (regField === 3) {
              push(opcode === 0xf6 ? SIMPLE_BLOCK_OPS.UNARY_R8 : SIMPLE_BLOCK_OPS.UNARY_R32, rm, 1, 0, 0);
              continue;
            }
            return null;
          }
          return null;
        }
        if (!words.length) {
          return null;
        }
        return {
          words: Uint32Array.from(words),
          wordCount: words.length >>> 0,
          jsOnly
        };
      },

      executeSimpleCachedBasicBlock(block) {
        if (!block || !block.simplePlan || !this.cpu || !this.cpu.regs) {
          return 0;
        }
        const regs = this.cpu.regs;
        const plan = block.simplePlan;
        if (typeof executeSimpleBlockJsFast === "function" &&
            (this.cpuBackend === "js" || (this.cpuBackend === "auto" && !block.preferWasmSimpleBackend))) {
          const result = executeSimpleBlockJsFast(
            plan.words,
            plan.wordCount >>> 0,
            regs,
            regs[REG.EFLAGS] >>> 0,
            this
          );
          if (!result || !result.ok) {
            return 0;
          }
          regs[REG.EFLAGS] = (result.flags >>> 0) || 0;
          regs[REG.EIP] = result.nextEip !== undefined ? (result.nextEip >>> 0) : (block.end >>> 0);
          return block.entries.length >>> 0;
        }
        const backend =
          this.cpuBackend === "wasm"
            ? this.cpuHelperBackend
            : (this.cpuBackend === "auto" && block.preferWasmSimpleBackend
            ? (this.cpuWasmHelperBackend || this.cpuHelperBackend)
              : this.cpuHelperBackend);
        if (!backend || typeof backend.executeSimpleBlock !== "function") {
          return 0;
        }
        let execRegs = regs;
        if (!(backend.kind === "js")) {
          const scratch = this.simpleBlockRegsScratch || (this.simpleBlockRegsScratch = new Uint32Array(8));
          for (let i = 0; i < 8; i += 1) {
            scratch[i] = regs[i] >>> 0;
          }
          execRegs = scratch;
        }
        if (
          !plan.prepared &&
          typeof backend.prepareSimpleBlockPlan === "function"
        ) {
          plan.prepared = backend.prepareSimpleBlockPlan(
            plan.words,
            plan.wordCount
          );
        }
        const result = plan.prepared && typeof backend.executePreparedSimpleBlock === "function"
          ? backend.executePreparedSimpleBlock(
            plan.prepared,
            execRegs,
            regs[REG.EFLAGS] >>> 0,
            this
          )
          : backend.executeSimpleBlock(
            plan.words,
            plan.wordCount,
            execRegs,
            regs[REG.EFLAGS] >>> 0,
            this
          );
        if (!result || !result.ok) {
          plan.prepared = null;
          return 0;
        }
        if (execRegs !== regs) {
          for (let i = 0; i < 8; i += 1) {
            regs[i] = execRegs[i] >>> 0;
          }
        }
        regs[REG.EFLAGS] = (result.flags >>> 0) || 0;
        regs[REG.EIP] = result.nextEip !== undefined ? (result.nextEip >>> 0) : (block.end >>> 0);
        return block.entries.length >>> 0;
      },

      invalidateBasicBlock(start) {
        const key = start >>> 0;
        const block = this.basicBlockCache.get(key);
        if (!block) {
          return;
        }
        this.basicBlockCache.delete(key);
        for (let i = 0; i < block.pages.length; i += 1) {
          const page = block.pages[i] >>> 0;
          const set = this.basicBlockPageMap.get(page);
          if (!set) {
            continue;
          }
          set.delete(key);
          if (set.size === 0) {
            this.basicBlockPageMap.delete(page);
          }
        }
      },

      removeDecodeCacheStart(start) {
        const key = start >>> 0;
        const pageMap = this.decodeCachePageMap;
        if (!pageMap || !pageMap.size) {
          return;
        }
        const end = (key + DECODE_CACHE_SPAN - 1) >>> 0;
        if (end < key) {
          pageMap.clear();
          return;
        }
        const firstPage = key >>> CODE_CACHE_CHUNK_SHIFT;
        const lastPage = end >>> CODE_CACHE_CHUNK_SHIFT;
        for (let page = firstPage; page <= lastPage; page += 1) {
          const set = pageMap.get(page >>> 0);
          if (!set) {
            continue;
          }
          set.delete(key);
          if (set.size === 0) {
            pageMap.delete(page >>> 0);
          }
        }
      },

      collectDecodeCacheStartsForRange(addr, size) {
        const pageMap = this.decodeCachePageMap;
        if (!pageMap || !pageMap.size) {
          return null;
        }
        const start = addr >>> 0;
        const byteCount = size >>> 0;
        if (!byteCount) {
          return null;
        }
        const end = (start + byteCount - 1) >>> 0;
        if (end < start) {
          return null;
        }
        let starts = null;
        const addOverlapping = (decodeStart) => {
          const key = decodeStart >>> 0;
          const decodeEnd = (key + DECODE_CACHE_SPAN) >>> 0;
          if (decodeEnd < key || (start < decodeEnd && end >= key)) {
            if (!starts) {
              starts = new Set();
            }
            starts.add(key);
          }
        };
        if (byteCount <= 0x1000) {
          const firstPage = start >>> CODE_CACHE_CHUNK_SHIFT;
          const lastPage = end >>> CODE_CACHE_CHUNK_SHIFT;
          for (let page = firstPage; page <= lastPage; page += 1) {
            const set = pageMap.get(page >>> 0);
            if (!set) {
              continue;
            }
            for (const blockStart of set) {
              addOverlapping(blockStart);
            }
          }
          return starts;
        }
        for (const [page, set] of pageMap.entries()) {
          const pageStart = (page << CODE_CACHE_CHUNK_SHIFT) >>> 0;
          const pageEnd = (pageStart + ((1 << CODE_CACHE_CHUNK_SHIFT) - 1)) >>> 0;
          if (pageStart > end || pageEnd < start) {
            continue;
          }
          for (const blockStart of set) {
            addOverlapping(blockStart);
          }
        }
        return starts;
      },

      invalidateDecodeCacheForWrite(addr, size) {
        if (!this.decodeCache || !this.decodeCache.size) {
          return;
        }
        const starts = this.collectDecodeCacheStartsForRange(addr, size);
        if (!starts || starts.size === 0) {
          return;
        }
        for (const decodeStart of starts) {
          this.decodeCache.delete(decodeStart >>> 0);
          this.removeDecodeCacheStart(decodeStart >>> 0);
        }
      },

      collectBasicBlockStartsForRange(addr, size) {
        if (!this.basicBlockPageMap.size) {
          return null;
        }
        const start = addr >>> 0;
        const byteCount = size >>> 0;
        if (!byteCount) {
          return null;
        }
        const end = (start + byteCount - 1) >>> 0;
        if (end < start) {
          return null;
        }
        let starts = null;
        const addOverlapping = (blockStart) => {
          const key = blockStart >>> 0;
          const block = this.basicBlockCache.get(key);
          const endExclusive = (end + 1) >>> 0;
          if (
            block &&
            (endExclusive < start || (start < (block.end >>> 0) && endExclusive > (block.start >>> 0)))
          ) {
            if (!starts) {
              starts = new Set();
            }
            starts.add(key);
          }
        };
        if (byteCount <= 0x1000) {
          const firstPage = start >>> CODE_CACHE_CHUNK_SHIFT;
          const lastPage = end >>> CODE_CACHE_CHUNK_SHIFT;
          for (let page = firstPage; page <= lastPage; page += 1) {
            const set = this.basicBlockPageMap.get(page);
            if (!set) {
              continue;
            }
            for (const blockStart of set) {
              addOverlapping(blockStart);
            }
          }
          return starts;
        }
        for (const [page, set] of this.basicBlockPageMap.entries()) {
          const pageStart = (page << CODE_CACHE_CHUNK_SHIFT) >>> 0;
          const pageEnd = (pageStart + ((1 << CODE_CACHE_CHUNK_SHIFT) - 1)) >>> 0;
          if (pageStart > end || pageEnd < start) {
            continue;
          }
          for (const blockStart of set) {
            addOverlapping(blockStart);
          }
        }
        return starts;
      },

      writeMayAffectTrackedCode(addr, size) {
        const start = addr >>> 0;
        const byteCount = size >>> 0;
        if (!byteCount) {
          return false;
        }
        const masks = this.codeCacheChunkMasks;
        if (!masks || !masks.size) {
          return false;
        }
        const end = (start + byteCount - 1) >>> 0;
        if (end < start) {
          return true;
        }
        const firstChunk = start >>> CODE_CACHE_CHUNK_SHIFT;
        const lastChunk = end >>> CODE_CACHE_CHUNK_SHIFT;
        const chunkCount = (lastChunk - firstChunk + 1) >>> 0;
        if (chunkCount > 256) {
          const endExclusive = (end + 1) >>> 0;
          for (const [chunk, pair] of masks.entries()) {
            const key = chunk >>> 0;
            if (
              key >= firstChunk &&
              key <= lastChunk &&
              codeMaskOverlapsRange(pair, key, start, endExclusive)
            ) {
              return true;
            }
          }
          return false;
        }
        const endExclusive = (end + 1) >>> 0;
        for (let chunk = firstChunk; chunk <= lastChunk; chunk += 1) {
          const key = chunk >>> 0;
          if (codeMaskOverlapsRange(masks.get(key), key, start, endExclusive)) {
            return true;
          }
        }
        return false;
      },

      invalidateBasicBlocksForWrite(addr, size) {
        const start = addr >>> 0;
        // Most guest writes touch the heap or stack beyond the highest
        // decoded byte. Include newly loaded library code in this bound.
        if (start >= this.trackedCodeEnd && start + size <= 0x100000000) return;
        if ((start & 4095) + size <= 4096 && !this.codePageFilter[(start >>> 12) & 4095]) return;
        const byteCount = size >>> 0;
        if (!byteCount) {
          return;
        }
        // Loaded libraries and generated code may live above the original
        // image reservation. The code masks cover those addresses too.
        if (!this.writeMayAffectTrackedCode(start, byteCount)) {
          return;
        }
        this.invalidateDecodeCacheForWrite(start, byteCount);
        const endExclusive = (start + byteCount) >>> 0;
        if (this.basicBlockStartCache && this.basicBlockStartCache.size) {
          const extra = 16;
          const invalidateStart = start > extra ? (start - extra) >>> 0 : 0;
          const invalidateEnd = (start + byteCount + extra) >>> 0;
          let touchesStartPages = true;
          if (this.basicBlockStartPageSet && this.basicBlockStartPageSet.size) {
            touchesStartPages = false;
            if (invalidateEnd < invalidateStart) {
              touchesStartPages = true;
            } else {
              const firstPage = invalidateStart >>> CODE_CACHE_CHUNK_SHIFT;
              const lastPage = invalidateEnd >>> CODE_CACHE_CHUNK_SHIFT;
              for (let page = firstPage; page <= lastPage; page += 1) {
                if (this.basicBlockStartPageSet.has(page >>> 0)) {
                  touchesStartPages = true;
                  break;
                }
              }
            }
          }
          if (touchesStartPages) {
            if (byteCount > 512) {
              this.basicBlockStartCache.clear();
              if (this.basicBlockStartPageSet) {
                this.basicBlockStartPageSet.clear();
              }
            } else {
              if (invalidateEnd < invalidateStart) {
                this.basicBlockStartCache.clear();
                if (this.basicBlockStartPageSet) {
                  this.basicBlockStartPageSet.clear();
                }
              } else {
                for (let cursor = invalidateStart; cursor <= invalidateEnd; cursor += 1) {
                  this.basicBlockStartCache.delete(cursor >>> 0);
                }
              }
            }
          }
        }
        if (!this.basicBlockCache.size) {
          return;
        }
        if (endExclusive < start) {
          this.clearBasicBlockCache();
          return;
        }
        const starts = this.collectBasicBlockStartsForRange(start, byteCount);
        if (!starts || starts.size === 0) {
          return;
        }
        for (const blockStart of starts) {
          const block = this.basicBlockCache.get(blockStart >>> 0);
          if (!block) {
            continue;
          }
          if (start < (block.end >>> 0) && endExclusive > (block.start >>> 0)) {
            this.invalidateBasicBlock(block.start);
          }
        }
      }
    });
  }

  KosEmu.emu.installCoreRuntime = installCoreRuntime;
})();
