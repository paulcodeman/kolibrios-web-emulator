(() => {
  // A fixed WebAssembly.Memory lets both compilers access guest RAM.
  // Straight-line loops preflight all addresses. Branching loops use a
  // write journal because their memory footprint can depend on live data.
  const memories = new WeakMap();
  globalThis.KosEmu.emu.allocateLoopMemory = function(size) {
    if (size % 65536 !== 0) return null;
    const pages = size / 65536;
    try {
      const memory = new WebAssembly.Memory({initial: pages, maximum: pages});
      const mem = new Uint8Array(memory.buffer);
      memories.set(mem, memory);
      return mem;
    } catch {
      return null;
    }
  };
  const I = 0x7f, F = 0x7c;
  const GET = 0x20, SET = 0x21, CALL = 0x10;
  const ADD = 0x6a, SUB = 0x6b, AND = 0x71, OR = 0x72, XOR = 0x73;
  const LIMIT = 8, LEFT = 9, RIGHT = 10, AGAIN = 11, CARRY = 12, ST = 13;
  const COUNT = 12, CF = 14, TEMP = 15, TAG = 16;
  const signature = (args, results) => [0x60, args.length, ...args, results.length, ...results];
  const ints = n => Array(n).fill(I);

  function sized(bytes) {
    let n = bytes.length;
    const prefix = [];
    while (n >= 128) {
      prefix.push((n & 127) | 128);
      n >>>= 7;
    }
    return [...prefix, n, ...bytes];
  }

  function constant(value) {
    let v = value | 0;
    const bytes = [0x41];
    while (v < -64 || v > 63) {
      bytes.push((v & 127) | 128);
      v >>= 7;
    }
    bytes.push(v & 127);
    return bytes;
  }

  // Only immutable code and translation metadata cross process boundaries.
  // Never cache an Instance, imported callbacks, a CPU, or a guest RAM view.
  const translations = new Map();
  // Straight-line code has no relative branches or embedded return PCs.
  // Match it by bytes even when another loader maps it at a different base.
  // Inlined loops may embed return PCs and therefore also require the same PC.
  function blockKey(mem, start, end) {
    return String.fromCharCode(...mem.subarray(start,end));
  }

  function remember(plan, emu, helpers) {
    const run = bind(plan, emu, helpers);
    if (!run) return null;
    const key = plan.blockOnly ? blockKey(plan.code,0,plan.code.length) : plan.start;
    translations.delete(key);
    if (translations.size >= 256) translations.delete(translations.keys().next().value);
    translations.set(key, plan);
    return run;
  }

  function reuse(emu, block, helpers, blockOnly) {
    const mem = emu.cpu.mem;
    if (!translations.size || !memories.has(mem)) return null;
    const key = blockOnly ? blockKey(mem,block.start,block.end) : block.start;
    let plan = translations.get(key);
    if (!plan || (plan.simple && plan.memorySize !== mem.length)) return null;
    if (blockOnly && block.start !== plan.start) {
      const delta = block.start-plan.start;
      plan = {...plan,start:block.start,codeStart:block.start,end:block.end,after:block.end,
        codeEnd:block.end,sites:plan.sites.map(addr => addr+delta)};
    }
    for (let i=0;i<plan.code.length;i++) if (mem[plan.codeStart+i] !== plan.code[i]) return null;
    if (blockOnly && !sameInstructions(plan.sites,block.entries)) return null;
    const run = bind(plan, emu, helpers);
    if (!run) return null;
    translations.delete(key);
    translations.set(key, plan);
    emu.wasmCacheHits++;
    return run;
  }

  function sameInstructions(sites,entries) {
    return sites.length === entries.length && sites.every((pc,i) => entries[i].addr === pc);
  }

  function bind(plan, emu, helpers) {
    const memory = memories.get(emu.cpu.mem);
    if (!memory) return null;
    if (plan.frameFill) return bindFrameFill(plan,emu,helpers);
    if (plan.indexedFill) return bindIndexedFill(plan,emu,helpers);
    if (plan.region) return bindNested(plan,emu,helpers,memory);
    if (plan.stream) return bindStream(plan,emu,helpers,memory);
    return plan.simple ? bindSimple(plan, emu, helpers, memory) : bindInteger(plan, emu, helpers, memory);
  }

  function compileModule(body, imports, scalarSse = false, stream = false, fpArgs = 0) {
    // Extra arguments for SSE loops only. Copy the XMM lanes above the
    // integer compiler's scratch locals before entering the loop.
    const extra = scalarSse ? 32 : 0;
    const stack = Array(fpArgs).fill(F);
    const streamArgs = fpArgs ? [...ints(13),F,I,I,I,...stack] : [...ints(13),F];
    const types = [
      signature([F], [F]), signature([F], [I]), signature(stream ? streamArgs : ints(9+extra), [...ints(13+extra),...stack]),
      signature([I,I], []), signature([F,F],[F])
    ];
    const bindings = [0, 1, 109, 2, 0, 0]; // import memory "m"
    for (let i = 0; i < imports.length; i++) bindings.push(0, 1, 48 + i, 0, imports[i]);
    const code = fpArgs ? [1,10-fpArgs,F] : stream ? [2,3,I,10,F] : scalarSse ? [1,8,I] : [3,4,I,1,F,3,I];
    if (scalarSse) {
      for (let i=31;i>=0;i--) code.push(GET,9+i,SET,17+i);
      for (let i=9;i<=16;i++) code.push(...constant(0),SET,i);
    }
    code.push(...body);
    for (let i=0;i<extra+fpArgs;i++) code.push(GET,17+i);
    code.push(0x0b);
    const bytes = new Uint8Array([
      0,97,115,109, 1,0,0,0,
      1, ...sized([types.length, ...types.flat()]),
      2, ...sized([imports.length + 1, ...bindings]),
      3, 2, 1, 2,
      7, 7, 1, 3, 114,117,110, 0, imports.length,
      10, ...sized([1, ...sized(code)])
    ]);
    return new WebAssembly.Module(bytes);
  }

  function compile(emu, block, helpers) {
    const {start, end, entries} = block;
    const {mem, view} = emu.cpu;
    const memory = memories.get(mem);
    if (!memory) return null;
    if (end + 2 > mem.length || mem[end] !== 0x75 ||
        end + 2 + view.getInt8(end + 1) !== start) return null;
    const bytes = mem.slice(start, end + 2);
    const writes = new Set();
    let floating = false, loaded = false, carryWritten = false;
    let loads = 0, stores = 0, writtenRegs = 0;
    const body = [0x03, 0x40]; // loop
    const emit = (...ops) => body.push(...ops);
    // Alignment hint 1 byte, offset zero. x87 promotes single to double.
    const read16 = [0x2f,0,0], read32 = [0x28,0,0], readFloat = [0x2a,0,0,0xbb];
    const write16 = [0x3b,0,0], write8 = [0x3a,0,0];
    const sin = 0, cos = 1, round = 2;
    const setST = [SET, ST];
    // No instruction in this subset consumes flags. Only carry survives
    // the final DEC. A final CMP overwrites all arithmetic flags.
    const last = entries[entries.length - 1].addr;
    const dec = mem[last] >= 0x48 && mem[last] <= 0x4f;
    let cursor = start;
    for (const {addr, next} of entries) {
      if (addr !== cursor || next <= addr || next > end) return null;
      cursor = next;
      const len = next - addr;
      const op = mem[addr], m = mem[addr + 1], reg = (m >> 3) & 7, rm = m & 7;
      const direct = (m & 0xc7) === 5;
      const ptr = len >= 6 ? view.getUint32(addr + 2, true) : 0;
      // Sequential access guards are valid only when LODS/STOS are the
      // sole writers of their index registers.
      if (op >= 0x40 && op <= 0x4f) writtenRegs |= 1 << (op & 7);
      if (addr === last) {
        if (dec && len === 1) {
          emit(GET, op & 7, SET, LEFT, ...constant(1), SET, RIGHT,
               GET, LEFT, GET, RIGHT, SUB, SET, op & 7);
        } else if (op === 0x3b && len === 6 && direct && ptr + 4 <= mem.length) {
          emit(GET, reg, SET, LEFT, ...constant(ptr), ...read32, SET, RIGHT);
        } else if ((op === 0x39 || op === 0x3b) && len === 2 && m >= 192) {
          emit(GET, op === 0x39 ? rm : reg, SET, LEFT, GET, op === 0x39 ? reg : rm, SET, RIGHT);
        } else if (op === 0x83 && len === 3 && m >= 0xf8) {
          emit(GET, rm, SET, LEFT, ...constant(view.getInt8(addr + 2)), SET, RIGHT);
        } else return null;
      } else if (op >= 0x40 && op <= 0x4f && len === 1) {
        emit(GET, op & 7, ...constant(1), op < 0x48 ? ADD : SUB, SET, op & 7);
      } else if (len === 2 && m >= 192 && (op === 0x89 || op === 0x8b)) {
        const dst = op === 0x89 ? rm : reg;
        writtenRegs |= 1 << dst;
        emit(GET, op === 0x89 ? reg : rm, SET, dst);
      } else if (m >= 192 && ((len === 2 && [1,9,0x21,0x29,0x31].includes(op)) ||
                 (op === 0x83 && len === 3) || (op === 0x81 && len === 6))) {
        const alu = [ADD, OR, 0, 0, AND, SUB, XOR, 0][len === 2 ? op >> 3 : reg];
        if (!alu) return null;
        writtenRegs |= 1 << rm;
        const rhs = len === 2 ? [GET, reg] : constant(len === 3 ? view.getInt8(addr + 2) : ptr);
        if (dec) {
          carryWritten = true;
          if (alu === ADD) emit(GET, rm, ...rhs, ADD, GET, rm, 0x49, SET, CARRY);
          else if (alu === SUB) emit(GET, rm, ...rhs, 0x49, SET, CARRY);
          else emit(...constant(0), SET, CARRY);
        }
        emit(GET, rm, ...rhs, alu, SET, rm);
      } else if (op === 0x66 && m === 0xa1 && len === 6 && ptr + 2 <= mem.length) {
        emit(GET, 0, ...constant(-65536), AND, ...constant(ptr), ...read16, OR, SET, 0);
      } else if (op === 0x66 && ((m === 0xc7 && len === 9 && mem[addr+2] === 5) ||
                 (m === 0x89 && len === 7 && (mem[addr+2] & 0xc7) === 5))) {
        const dst = view.getUint32(addr + 3, true);
        writes.add(dst);
        emit(...constant(dst));
        if (m === 0xc7) emit(...constant(view.getUint16(addr + 7, true)));
        else emit(GET, (mem[addr+2] >> 3) & 7);
        emit(...write16);
      } else if ((op === 0xac || op === 0xad) && len === 1) {
        const size = op === 0xac ? 1 : 4;
        loads += size;
        if (size === 1) emit(GET, 0, ...constant(-256), AND, GET, 6, 0x2d,0,0, OR);
        else emit(GET, 6, ...read32);
        emit(SET, 0, GET, 6, ...constant(size), ADD, SET, 6);
      } else if ((op === 0xaa || op === 0xab) && len === 1) {
        const size = op === 0xaa ? 1 : 4;
        stores += size;
        emit(GET, 7, GET, 0, ...(size === 1 ? write8 : [0x36,0,0]),
             GET, 7, ...constant(size), ADD, SET, 7);
      } else if (op === 0xd9 && len === 6 && m === 5 && !loaded && ptr + 4 <= mem.length) {
        loaded = floating = true;
        emit(...constant(ptr), ...readFloat, ...setST);
      } else if (loaded && op === 0xd9 && len === 2 && (m === 0xfe || m === 0xff)) {
        emit(GET, ST, CALL, m === 0xfe ? sin : cos, ...setST);
      } else if (loaded && len === 6 && direct && (op === 0xde || op === 0xd8) &&
                 ptr + (op === 0xde ? 2 : 4) <= mem.length && [0,1,4,6].includes(reg)) {
        emit(GET, ST, ...constant(ptr));
        if (op === 0xde) emit(...read16, 0xc1, 0xb7); // extend16_s, f64.convert_i32_s
        else emit(...readFloat);
        emit(({0:0xa0,1:0xa2,4:0xa1,6:0xa3})[reg], ...setST);
      } else if (loaded && op === 0xdf && len === 6 && m === 0x1d) {
        writes.add(ptr);
        emit(...constant(ptr), GET, ST, CALL, round, ...write16);
        loaded = false;
      } else return null;
    }
    if (loaded || cursor !== end || (stores && (writtenRegs & 128)) ||
        (loads && (writtenRegs & 64))) return null;
    for (const dst of writes) {
      if (dst + 2 > mem.length || (dst < end + 2 && dst + 2 > start)) return null;
    }
    emit(GET, LEFT, GET, RIGHT, 0x47, SET, AGAIN, GET, LIMIT, ...constant(1), SUB, SET, LIMIT,
         GET, LIMIT, ...constant(0), 0x47, GET, AGAIN, AND, 0x0d, 0, 0x0b);
    for (let i = 0; i <= CARRY; i++) emit(GET, i);
    return remember({
      simple:true, module:compileModule(body,[0,0,1]), memorySize:mem.length,
      start,end,codeStart:start,code:bytes,addresses:entries.map(entry => entry.addr),
      writes,loads,stores,dec,floating,carryWritten
    }, emu, helpers);
  }

  function bindSimple(plan, emu, helpers, memory) {
    const {start,end,code:bytes,addresses,writes,loads,stores,dec,floating,carryWritten} = plan;
    const run = new WebAssembly.Instance(plan.module, {"": {
      m:memory, 0:Math.sin, 1:Math.cos, 2:helpers.roundTiesToEvenJs
    }}).exports.run;
    return function execute(budget) {
      const {regs, mem, fpuSize} = emu.cpu;
      const cost = addresses.length + 1;
      const limit = Math.min(256, Math.floor(budget / cost));
      if (mem.buffer !== memory.buffer || limit < 2 || (floating && fpuSize !== 0) || end + 2 > mem.length ||
          emu.syscallSiteSet.has(end) || emu.hostCallStubs?.has(end)) return 0;
      for (let i = 0; i < bytes.length; i++) if (mem[start + i] !== bytes[i]) return 0;
      for (const addr of addresses) if (emu.syscallSiteSet.has(addr) || emu.hostCallStubs?.has(addr)) return 0;
      if (loads && ((regs[9] & 0x400) || regs[6] + loads * limit > mem.length)) return 0;
      if (stores) {
        const dst = regs[7], stop = dst + stores * limit;
        if ((regs[9] & 0x400) || stop > mem.length || (dst < end + 2 && stop > start)) return 0;
      }
      // Invalidate only the bytes actually written below. The guards above
      // exclude the current body and branch, so no mid-loop exit is needed.
      const firstStore = regs[7];
      const out = run(regs[0], regs[1], regs[2], regs[3], regs[4], regs[5], regs[6], regs[7], limit);
      for (let i = 0; i < 8; i++) regs[i] = out[i];
      const flags = helpers.updateSubFlags32Js(regs[9], out[LEFT], out[RIGHT], out[LEFT] - out[RIGHT]);
      regs[9] = dec ? (flags & ~1) | (carryWritten ? out[CARRY] : regs[9] & 1) : flags;
      regs[8] = out[AGAIN] ? start : end + 2;
      emu.lastEip = end;
      const count = limit - out[LIMIT];
      if (stores) emu.invalidateBasicBlocksForWrite(firstStore, count * stores);
      for (const dst of writes) emu.invalidateBasicBlocksForWrite(dst, 2);
      emu.wasmLoopIterations += count;
      return count * cost;
    };
  }
  // Compile loops with predictable memory ranges. Validate the entire
  // batch before the first store, avoiding per-write JS journal calls.
  function compileStream(emu,start,end,helpers) {
    const {mem,view} = emu.cpu;
    const branch = mem[end], after = end+2;
    if (![0x72,0x75,0xe2].includes(branch) || after>mem.length || end-start>512 ||
        after+view.getInt8(end+1)!==start || !memories.has(mem)) return null;
    const counted = branch===0xe2;
    // Register-only LOOPs can keep a live x87 stack between iterations.
    // The bottom input is read-only, with all other slots passed by value.
    const fpArgs = counted && mem[start]>=0xd8 && mem[start]<=0xdf ? emu.cpu.fpuSize-1 : 0;
    if (fpArgs<0) return null;
    let counterWrites=0, strideReg=-1, strideBase=-1, tripReg=-1;
    const body = [0x03,0x40], prelude = [], sites = [], ranges = [], joins = [];
    const delta = Array(8).fill(0), fixed = Array(8).fill(null);
    const emit = (...bytes) => body.push(...bytes);
    const invalidate = i => {
      if (i===1) counterWrites++;
      delta[i] = fixed[i] = null;
    };
    const advance = (i,n) => {
      if (i===1) counterWrites++;
      if (joins.length) invalidate(i);
      if (delta[i] !== null) delta[i]+=n;
      if (fixed[i] !== null) fixed[i]+=n;
    };
    function access(i,disp,width,write=false) {
      if (i>=0 && i===strideBase) return false;
      const base = i<0 || fixed[i]!==null ? -1 : i;
      const offset = i<0 ? 0 : base<0 ? fixed[i] : delta[i];
      if (offset===null) return false;
      const lo = offset+disp, hi = lo+width;
      const range = ranges.find(r => r.base===base && r.write===write);
      if (range) {
        range.lo = Math.min(range.lo,lo);
        range.hi = Math.max(range.hi,hi);
      } else ranges.push({base,lo,hi,write});
      return true;
    }

    // Local 13 holds the original, read-only ST(0). Locals 17..24 model
    // pushes above it. Only balanced expressions can leave this loop.
    const fp = d => d===0 ? ST : 16+d;
    const zero = [0x44,0,0,0,0,0,0,0,0];
    const one = [0x44,0,0,0,0,0,0,240,63];
    const byte = i => [GET,i&3,...constant(i<4 ? 0 : 8),0x76,...constant(255),AND];
    const put = (i,value) => [GET,i,...constant(-256),AND,...value,...constant(255),AND,OR,SET,i];
    const fpSet = slot => emit(SET,slot);
    const f64 = value => {
      const buf=new DataView(new ArrayBuffer(8));
      buf.setFloat64(0,value,true);
      return [0x44,...new Uint8Array(buf.buffer)];
    };
    // Away from a half-integer the reference tolerance cannot affect
    // rounding. This stricter bound also excludes nonfinite and large
    // values before i32.trunc_f64_s, so direct stores can never trap.
    const round = slot => [
      GET,slot,GET,slot,0x9e,0xa1,0x99, // abs(x - nearest(x))
      ...f64(0.5),GET,slot,0x99,...one,0xa0,...f64(1.1e-9),0xa2,0xa1,0x63,
      0x04,I,GET,slot,0x9e,0xaa,0x05,GET,slot,CALL,2,0x0b
    ];
    let pc=start, depth=fpArgs, peak=depth, input=!!fpArgs, invariantTrig=false, copiedInput=false;
    let flags="", carry=false, extra=0, repeat=null, checkHigh=false;
    while (pc<end) {
      if (joins.length && pc>joins.at(-1)) return null;
      while (joins.length && pc===joins.at(-1)) {
        emit(0x0b);
        joins.pop();
        flags="";
        carry=false;
      }
      const addr=pc, op=mem[pc++], m=mem[pc], r=(m>>3)&7, b=m&7;
      const fromInput=copiedInput;
      copiedInput=false;
      sites.push(addr);
      emit(GET,COUNT,...constant(1),ADD,SET,COUNT);
      if (op>=0xd8 && op<=0xdf) {
        if (joins.length || (counted && !fpArgs) || (fpArgs && m<192)) return null;
        pc++;
        const top=fp(depth);
        if (m>=192) {
          const slot=fp(depth-b);
          if (op===0xd9 && (m===0xe8 || m===0xee)) {
            emit(...(m===0xe8 ? one : zero),SET,fp(++depth));
          } else if (op===0xd9 && m<0xc8 && b<=depth) {
            if (b===depth) input=copiedInput=true;
            emit(GET,slot,SET,fp(++depth));
          } else if (op===0xd9 && m>=0xc8 && m<0xd0 && b<depth) {
            emit(GET,top,GET,slot,SET,top,SET,slot);
          } else if (op===0xd9 && m===0xfb && depth) {
            if (fromInput) {
              // An untouched stack input is invariant for the whole batch.
              if (!invariantTrig) prelude.push(GET,ST,CALL,0,SET,25,GET,ST,CALL,1,SET,26);
              invariantTrig=true;
              emit(GET,25,SET,top,GET,26,SET,fp(++depth));
            } else {
              emit(GET,top,CALL,1);
              fpSet(fp(++depth));
              emit(GET,top,CALL,0);
              fpSet(top);
            }
          } else if (op===0xd9 && m===0xfa && depth) {
            emit(GET,top,0x9f);
            fpSet(top);
          } else if (op===0xd9 && m===0xf3 && depth>=2) {
            emit(GET,fp(depth-1),GET,top,CALL,3);
            fpSet(fp(--depth));
          } else if ((op===0xd8 || op===0xde) && b<depth && r!==2 && r!==3) {
            const reverse=r===5 || r===7;
            emit(GET,reverse ? slot : top,GET,reverse ? top : slot,
              r===0 ? 0xa0 : r===1 ? 0xa2 : r<6 ? 0xa1 : 0xa3);
            fpSet(op===0xde ? slot : top);
            if (op===0xde) depth--;
          } else return null;
        } else {
          if (repeat || b===4) return null;
          const base = m<64 && b===5 ? -1 : b;
          const wide = m>=128 || base<0;
          const disp = wide ? view.getInt32(pc,true) : m>=64 ? view.getInt8(pc) : 0;
          pc+=wide ? 4 : m>=64 ? 1 : 0;
          const short=op===0xde || op===0xdf;
          const write=(op===0xdf || op===0xdb) && r===3;
          if (!access(base,disp,short ? 2 : 4,write)) return null;
          const address=base<0 ? constant(disp) : [GET,base,...constant(disp),ADD];
          if (write && depth) {
            emit(...address,...round(top),short ? 0x3b : 0x36,0,0);
            depth--;
          } else if ((op===0xdf || op===0xdb) && r===0) {
            emit(...address,short ? 0x2e : 0x28,0,0,0xb7,SET,fp(++depth));
          } else if ((op===0xde || op===0xd8) && depth && [0,1,4,6].includes(r)) {
            emit(GET,top,...address,...(short ? [0x2e,0,0,0xb7] : [0x2a,0,0,0xbb]),
              r===0 ? 0xa0 : r===1 ? 0xa2 : r===4 ? 0xa1 : 0xa3);
            fpSet(top);
          } else return null;
        }
        peak=Math.max(peak,depth);
        if (peak+(input ? 1 : 0)>8) return null;
      } else if (fpArgs) return null;
      else if (op===0xe2 && repeat && pc+1+view.getInt8(pc)===repeat.pc &&
                 depth===repeat.depth && !joins.length) {
        // Unroll a short constant-trip loop of register-only x87 operations.
        pc++;
        const group=body.slice(repeat.offset);
        if (group.length*repeat.n>8192) return null;
        for (let k=1;k<repeat.n;k++) emit(...group);
        extra+=(sites.length-repeat.first)*(repeat.n-1);
        emit(...constant(0),SET,1);
        repeat=null;
        checkHigh=true;
      } else if (repeat) return null;
      else if (op>=0xb8 && op<=0xbf) {
        const val=view.getUint32(pc,true);
        pc+=4;
        invalidate(op&7);
        if (!joins.length) fixed[op&7]=val;
        emit(...constant(val),SET,op&7);
      } else if (op>=0xb0 && op<=0xb3) {
        pc++;
        if (op===0xb1 && !counted && !joins.length && delta[1]===0 && m>=1 && m<=8) {
          repeat={pc,depth,n:m,offset:body.length,first:sites.length};
        } else {
          if (op===0xb1) return null;
          emit(...put(op&3,constant(m)));
        }
        invalidate(op&3);
      } else if ((op===0x89 || op===0x8b) && m>=192) {
        const dst=op===0x89 ? b : r, src=op===0x89 ? r : b;
        pc++;
        emit(GET,src,SET,dst);
        if (dst!==src) invalidate(dst);
      } else if (op===0x88 || op===0x89 || op===0x8b || (op===0x66 && m===0x89) ||
                 (op===0x0f && m===0xb6)) {
        const size=op===0x66 ? 2 : op===0x0f || op===0x88 ? 1 : 4;
        if (op===0x66 || op===0x0f) pc++;
        const mod=mem[pc++], base=mod&7, reg=(mod>>3)&7;
        if (mod>=128 || base===4 || (mod<64 && base===5)) return null;
        const disp=mod>=64 ? view.getInt8(pc++) : 0;
        const write=op===0x88 || op===0x89 || op===0x66;
        if (!access(base,disp,size,write)) return null;
        const address=disp===0 ? [GET,base] : [GET,base,...constant(disp),ADD];
        if (write) emit(...address,...(size===1 ? byte(reg) : [GET,reg]),
          size===1 ? 0x3a : size===2 ? 0x3b : 0x36,0,0);
        else {
          emit(...address,size===1 ? 0x2d : 0x28,0,0,SET,reg);
          invalidate(reg);
        }
      } else if (op===0xa1) {
        const address=view.getUint32(pc,true);
        pc+=4;
        if (!access(-1,address,4)) return null;
        emit(...constant(address),0x28,0,0,SET,0);
        invalidate(0);
      } else if (op===0x8d && m<64 && b===4) {
        pc++;
        const sib=mem[pc++], index=(sib>>3)&7;
        if ((sib&7)===5 || index===4) return null;
        emit(GET,sib&7,GET,index,...constant(sib>>6),0x74,ADD,SET,r);
        invalidate(r);
      } else if (op===0x00 && m<64 && b!==4 && b!==5) {
        pc++;
        if (!access(b,0,1,true)) return null;
        emit(GET,b,GET,b,0x2d,0,0,...byte(r),ADD,0x3a,0,0);
        flags="";
        carry=false;
      } else if ((op===0x00 || op===0x28) && m>=192 && b<4) {
        pc++;
        emit(...byte(b),SET,LEFT,...byte(r),SET,RIGHT,...put(b,[GET,LEFT,GET,RIGHT,op===0 ? ADD : SUB]));
        flags=op===0 ? "add8" : "sub8";
        invalidate(b);
        carry=false;
      } else if (counted && addr===start && (op===0x68 || op===0x6a) &&
                 end===start+(op===0x68 ? 5 : 2)) {
        // PUSH imm / LOOP initializes contiguous stack words. Validate the
        // entire backward-write range and leave all arithmetic flags intact.
        const value=op===0x68 ? view.getInt32(pc,true) : view.getInt8(pc);
        pc+=op===0x68 ? 4 : 1;
        if (!access(4,-4,4,true)) return null;
        emit(GET,4,...constant(4),SUB,0x22,4,...constant(value),0x36,0,0);
        advance(4,-4);
        flags="preserve";
      } else if (op===0xab || op===0xaa) { // STOSD / STOSB
        const width=op===0xab ? 4 : 1;
        if (joins.length || !access(7,0,width,true)) return null;
        emit(GET,7,GET,0,width===4 ? 0x36 : 0x3a,0,0,GET,7,...constant(width),ADD,SET,7);
        advance(7,width);
      } else if (op===0x25) { // AND EAX, imm32
        emit(GET,0,...constant(view.getInt32(pc,true)),AND,SET,0,...constant(0),SET,CF);
        pc+=4;
        invalidate(0);
        flags="";
        carry=true;
      } else if (op===0x24) {
        pc++;
        emit(...byte(0),...constant(m),AND,SET,LEFT,...put(0,[GET,LEFT]));
        invalidate(0);
        flags="logic8";
        carry=false;
      } else if ((op===0x74 && flags==="logic8") || (op===0x79 && flags==="sub8")) {
        pc++;
        const target=pc+view.getInt8(pc-1);
        if (target<=pc || target>=end || (joins.length && target>joins.at(-1)) || depth || counted) return null;
        if (op===0x74) emit(GET,LEFT);
        else emit(GET,LEFT,GET,RIGHT,SUB,...constant(128),AND);
        emit(0x04,0x40);
        joins.push(target);
        flags="";
      } else if ((op===0xc1 || op===0xd1) && m>=192 && (r===4 || r===5)) {
        pc++;
        const shift=op===0xd1 ? 1 : mem[pc++]&31;
        emit(GET,b,...constant(shift),r===4 ? 0x74 : 0x76,SET,b);
        invalidate(b);
        flags="";
        carry=false;
      } else if (op===0xc0 && m<64 && b!==4 && b!==5 && (r===5 || r===7)) {
        pc++;
        const shift=mem[pc++]&31;
        if (!shift || shift>=8 || !access(b,0,1,true)) return null;
        // SAR needs both a signed byte load and an arithmetic shift.
        const signed = r===7;
        emit(GET,b,signed ? 0x2c : 0x2d,0,0,SET,TEMP,GET,TEMP,...constant(shift-1),0x76,...constant(1),AND,SET,CF,
          GET,b,GET,TEMP,...constant(shift),signed ? 0x75 : 0x76,0x3a,0,0);
        flags="";
        carry=true;
      } else if (op===0x01 && m>=192 && r!==b && strideReg<0 &&
                 !counted && !joins.length && delta[r]===0 && delta[b]!==null && fixed[b]===null) {
        // A loop-invariant stride can come from a register, e.g. a row
        // pitch. All accesses through this pointer must precede the ADD.
        pc++;
        strideReg=r;
        strideBase=b;
        emit(GET,b,GET,r,ADD,0x22,b,GET,r,0x49,SET,CF);
        flags="";
        carry=true;
        if (b===1) counterWrites++;
      } else if (op>=0x40 && op<=0x4f) {
        const reg=op&7;
        const step=op<0x48 ? 1 : -1;
        advance(reg,step);
        emit(GET,reg,SET,LEFT,...constant(1),SET,RIGHT,GET,LEFT,GET,RIGHT,step===1 ? ADD : SUB,SET,reg);
        flags=step===1 ? "inc" : "dec";
        tripReg=step<0 ? reg : -1;
      } else if (op===0x83 && m>=192 && r===0) {
        pc++;
        const step=view.getInt8(pc++);
        advance(b,step);
        // DEC/INC preserve carry from the previous ADD. Compare the
        // wrapped result with its original unsigned operand.
        emit(GET,b,...constant(step),ADD,0x22,TEMP,GET,b,0x49,SET,CF,GET,TEMP,SET,b);
        flags="";
        carry=true;
      } else if (op===0x39 && m>=192) {
        pc++;
        emit(GET,b,SET,LEFT,GET,r,SET,RIGHT);
        flags="cmp";
        carry=false;
      } else return null;
    }
    if (pc!==end || joins.length || repeat || depth!==fpArgs ||
        (!fpArgs && !ranges.some(r=>r.write))) return null;
    if (counted) {
      if (!fpArgs && ((flags!=="preserve" && (!carry || !["inc","dec"].includes(flags))) || counterWrites)) return null;
      delta[1]=-1;
      emit(GET,1,...constant(1),SUB,0x22,1,0x45,0x45,SET,AGAIN);
    } else if (branch===0x75 && carry && (flags==="inc" || flags==="dec")) {
      if (tripReg===strideBase || delta[tripReg]!==-1) tripReg=-1;
      emit(GET,LEFT,GET,RIGHT,flags==="inc" ? ADD : SUB,0x45,0x45,SET,AGAIN);
    } else {
      if (flags!=="cmp") return null;
      emit(GET,LEFT,GET,RIGHT,branch===0x72 ? 0x49 : 0x47,SET,AGAIN);
    }
    if (strideReg>=0 && (delta[strideReg]!==0 || delta[strideBase]===null)) return null;
    if (flags!=="dec") tripReg=-1;
    // A checked input pointer must have the same increment on every path.
    for (const range of ranges) {
      range.step=range.base<0 ? 0 : delta[range.base];
      if (range.step===null || (checkHigh && range.base===1)) return null;
    }
    if (checkHigh && (strideReg===1 || counterWrites!==1 || body.length>16384)) return null;
    sites.push(end);
    emit(GET,COUNT,...constant(1),ADD,SET,COUNT,
      GET,LIMIT,...constant(1),SUB,0x22,LIMIT,0x45,0x45,GET,AGAIN,AND,0x0d,0,0x0b);
    for (let i=0;i<COUNT;i++) emit(GET,i);
    emit(GET,COUNT,...constant(1),0x74,GET,CF,OR);
    return remember({
      stream:true,module:compileModule([...prelude,...body],[0,0,1,4],false,true,fpArgs),fpArgs,
      start,end,after,codeStart:start,code:mem.slice(start,after),sites,
      cost:sites.length+extra,flags,ranges,peak,input,checkHigh,counted,
      stringStore:sites.some(addr=>mem[addr]===0xaa || mem[addr]===0xab),
      strideReg,strideBase,tripReg
    },emu,helpers);
  }

  function bindStream(plan,emu,helpers,memory) {
    const {start,end,after,code,sites,cost,flags,ranges,peak,input,checkHigh,counted,fpArgs}=plan;
    const stack = new Float64Array(fpArgs);
    const run = new WebAssembly.Instance(plan.module, {"": {
      m:memory,0:Math.sin,1:Math.cos,2:helpers.roundTiesToEvenJs,3:Math.atan2
    }}).exports.run;
    return function execute(budget) {
      const {mem,regs,fpu,fpuSize,fpuTop}=emu.cpu;
      const trips=counted ? regs[1] : plan.tripReg>=0 ? regs[plan.tripReg] : 0;
      const limit=Math.min(2048, Math.floor(budget/cost),trips || 2048);
      if (limit<2 || mem.buffer!==memory.buffer || (checkHigh && (regs[1]>>>8)) ||
          (plan.stringStore && ((regs[9]&0x400) || emu.segES)) ||
          (fpArgs && fpuSize!==fpArgs+1) || peak+fpuSize-fpArgs>8) return 0;
      const bottom=(fpuTop+fpArgs)&7;
      if (input && (!fpuSize || !Number.isFinite(fpu[bottom]))) return 0;
      for (let i=0;i<code.length;i++) if (mem[start+i]!==code[i]) return 0;
      for (const addr of sites) if (emu.syscallSiteSet.has(addr) || emu.hostCallStubs?.has(addr)) return 0;
      const stride=plan.strideReg<0 ? 0 : regs[plan.strideReg]|0;
      for (const {base,lo,hi,step,write} of ranges) {
        const first=base<0 ? 0 : regs[base];
        const last=first+(limit-1)*(base===plan.strideBase ? step+stride : step);
        const low=Math.min(first,last)+lo, high=Math.max(first,last)+hi;
        if (low<0 || high>mem.length || (write && low<after && high>start)) return 0;
      }
      let out;
      if (fpArgs) {
        for (let i=0;i<fpArgs;i++) stack[i]=fpu[(bottom-i-1)&7];
        out=run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],limit,
          0,0,0,0,fpu[bottom],0,0,0,...stack);
        for (let i=0;i<fpArgs;i++) fpu[(bottom-i-1)&7]=out[13+i];
      } else {
        out=run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],limit,
          0,0,0,0,input ? fpu[fpuTop] : 0);
      }
      const n=limit-out[LIMIT];
      for (const {base,lo,hi,step,write} of ranges) {
        if (!write) continue;
        const first=base<0 ? 0 : regs[base], last=first+(n-1)*(base===plan.strideBase ? step+stride : step);
        emu.invalidateBasicBlocksForWrite(Math.min(first,last)+lo,Math.abs(last-first)+hi-lo);
      }
      for (let i=1;i<=peak-fpArgs;i++) fpu[(fpuTop-i)&7]=0;
      for (let i=0;i<8;i++) regs[i]=out[i];
      const a=out[LEFT], b=out[RIGHT];
      if (!fpArgs && flags!=="preserve") {
        regs[9]=flags==="inc" ? helpers.updateAddFlags32Js(regs[9],a,b,a+b) :
          helpers.updateSubFlags32Js(regs[9],a,b,a-b);
        if (flags==="inc" || flags==="dec") regs[9]=(regs[9]&~1)|(out[COUNT]&1);
      }
      regs[8]=out[AGAIN] ? start : after;
      emu.lastEip=end;
      emu.wasmLoopIterations+=n;
      return out[COUNT]>>>1;
    };
  }

  // Compile a whole loop containing natural subloops and direct leaf calls.
  // Only accept branches with a known flag producer. At a batch exit
  // CMP or SUB supplies both operands for materializing EFLAGS in JS.
  // Record stores in a second, private WASM memory to avoid a host call per
  // store. A trap rolls the batch back before the interpreter resumes.
  const journals = new WeakMap();
  const maxBatch = 262144;
  // Leave room for another outer iteration. A longer path is still
  // checked at each loop header and before committing the batch.
  const regionReserve = 4096;
  const multiMemory = typeof WebAssembly !== "undefined" && typeof WebAssembly.validate === "function" &&
    WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,5,5,2,0,1,0,1]));

  // Region ABI: eight general registers, budget, 32 XMM lanes, x87
  // top/size/status and eight double-precision stack slots in logical order.
  // v128 values cannot cross the JS boundary. Pack them once per batch.
  const TOP=41, SIZE=42, SW=43, FP=44, MM_ARGS=52, V=68, FT=76, MM=77;
  const simd = n => n<128 ? [0xfd,n] : [0xfd,n,1];
  function regionModule(body, vector, mmx) {
    // Reserve slots 52..67 for optional MMX inputs, keeping SIMD local
    // indices stable for regions using both MMX and XMM registers.
    const extra=mmx ? ints(16) : [];
    const stack=Array(8).fill(F);
    const type=signature([...ints(44),...stack,...extra],[...ints(48),...stack,...extra]);
    const code=mmx ? [3,8,0x7b,1,F,8,0x7b] : vector ? [3,16,I,8,0x7b,1,F] : [2,16,I,9,F];
    if (mmx) {
      for (let r=0;r<8;r++) {
        code.push(GET,MM_ARGS+2*r,...simd(17),GET,MM_ARGS+2*r+1,...simd(28),1,SET,MM+r);
      }
    }
    if (vector) {
      for (let r=0;r<8;r++) {
        code.push(GET,9+4*r,...simd(17));
        for (let j=1;j<4;j++) code.push(GET,9+4*r+j,...simd(28),j);
        code.push(SET,V+r);
      }
    }
    for (let i=9;i<=16;i++) code.push(...constant(0),SET,i);
    code.push(...body);
    for (let i=0;i<32;i++) {
      if (vector) code.push(GET,V+(i>>2),...simd(27),i&3);
      else code.push(...constant(0));
    }
    for (let i=TOP;i<MM_ARGS;i++) code.push(GET,i);
    if (mmx) {
      for (let i=0;i<16;i++) code.push(GET,MM+(i>>1),...simd(27),i&1);
    }
    code.push(0x0b);
    return new WebAssembly.Module(new Uint8Array([
      0,97,115,109,1,0,0,0,1,...sized([1,...type]),
      2,13,2,0,1,109,2,0,0,0,1,106,2,0,0,
      3,2,1,0,7,7,1,3,114,117,110,0,0,10,...sized([1,...sized(code)])
    ]));
  }

  function compileNested(emu,start,end,after,helpers) {
    const {mem,view} = emu.cpu;
    const reg = i => [GET,i];
    const trap = [0x04,0x40,0,0x0b];
    const ins = [], returns = [];
    let pc=start, lo=start, hi=after, vector=false, mmx=false, floating=false, usesES=false;
    const read32 = () => { const n=view.getInt32(pc,true); pc+=4; return n; };
    const read16 = () => { const n=view.getUint16(pc,true); pc+=2; return n; };
    const imm = w => w===4 ? read32() : w===2 ? read16() : mem[pc++];
    const mask = w => w===1 ? 255 : 65535;
    const narrow = (v,w) => w===4 ? v : [...v,...constant(mask(w)),AND];
    const load = (addr,w=4) => [...addr,w===4 ? 0x28 : w===2 ? 0x2f : 0x2d,0,0];
    const signed = w => w===4 ? [] : [w===2 ? 0xc1 : 0xc0];
    function operand(m) {
      const rm=m&7;
      if (m>=192) return {dst:rm};
      const sib=rm===4 ? mem[pc++] : -1;
      const base=sib<0 ? rm : sib&7;
      const addr=base===5 && m<64 ? constant(read32()) : reg(base);
      if (sib>=0 && ((sib>>3)&7)!==4) addr.push(GET,(sib>>3)&7,...constant(sib>>6),0x74,ADD);
      if (m>=64) addr.push(...constant(m>=128 ? read32() : view.getInt8(pc++)),ADD);
      return {addr};
    }
    function read(rm,w=4) {
      if (rm.addr) return load(rm.addr,w);
      return narrow(w===1 && rm.dst>=4 ? [GET,rm.dst-4,...constant(8),0x76] : reg(rm.dst),w);
    }
    // Reserve journal words before each store. Small stores log the full
    // overlapping word, so reverse replay also handles unaligned writes.
    const resolve = op => typeof op==="function" ? op() : op;
    function write(dst,value,w=4) {
      if (!dst.addr) {
        if (w===4) return [...value,SET,dst.dst];
        const high=w===1 && dst.dst>=4, r=high ? dst.dst-4 : dst.dst;
        const bits=high ? 0xff00 : mask(w);
        return [GET,r,...constant(~bits),AND,...narrow(value,w),
          ...(high ? [...constant(8),0x74] : []),OR,SET,r];
      }
      return () => {
        const bytes=[...dst.addr,SET,TEMP,
          GET,TEMP,...constant(lo-w+1),SUB,...constant(hi-lo+w-1),0x49,...trap];
        for (let i=0;i<w;i+=4) {
          bytes.push(GET,TAG,GET,TEMP,...constant(i),ADD,0x36,0x40,1,4,
            GET,TAG,GET,TEMP,0x28,0,i,0x36,0x40,1,8,
            ...constant(0),GET,TAG,...constant(8),ADD,0x22,TAG,0x36,0x40,1,0);
        }
        bytes.push(GET,TEMP,...value);
        if (w===8) bytes.push(...simd(91),0,0,0); // v128.store64_lane
        else bytes.push(...(w===16 ? simd(11) : [w===4 ? 0x36 : w===2 ? 0x3b : 0x3a]),0,0);
        return bytes;
      };
    }
    const push = (value,w) => {
      const sp=[GET,4,...constant(w),SUB], store=write({addr:sp},value,w);
      return ()=>[...store(),...sp,SET,4];
    };
    const zero=[...constant(0),...simd(17)];
    const shuffle = (...lanes) => [...simd(13),...lanes.flatMap(n=>[4*n,4*n+1,4*n+2,4*n+3])];
    // MMX consumes the low 64 bits of a separate set of SIMD locals.
    function packedInteger(prefix,sub,r,b,rm) {
      const narrowReg=!prefix;
      if (narrowReg) mmx=true;
      else vector=true;
      const bank=narrowReg ? MM : V;
      const d=bank+r, s=bank+b;
      const src=rm.addr ? [...rm.addr,...simd(narrowReg ? 93 : 0),0,0] : reg(s);
      if (sub===0x6f) return [...src,SET,d];
      if (sub===0x7f) return rm.addr ? write(rm,reg(d),narrowReg ? 8 : 16) : [GET,d,SET,s];
      if (sub===0x61 && !narrowReg) {
        const lanes=Array.from({length:16},(_,i)=>(i>>2)*2+(i&1)+(i&2)*8);
        return [GET,d,...src,...simd(13),...lanes,SET,d];
      }
      if (sub===0x6e) return [...zero,...read(rm),...simd(28),0,SET,d];
      if (sub===0x7e) return write(rm,[GET,d,...simd(27),0]);
      if (sub===0x60) {
        const lanes=Array.from({length:16},(_,i)=>(i>>1)+16*(i&1));
        return [GET,d,...src,...simd(13),...lanes,SET,d];
      }
      if (sub===0x67 && narrowReg) {
        return [GET,d,...src,...shuffle(0,1,4,5),...zero,...simd(102),SET,d];
      }
      if ((sub===0x71 || sub===0x72 || sub===0x73) && !rm.addr) {
        const base=sub===0x71 ? 139 : sub===0x72 ? 171 : 203;
        if (r!==2 && r!==6 && !(r===4 && sub!==0x73)) return null;
        const n=mem[pc++], bits=16<<(sub-0x71);
        // WASM masks the shift count, x86 saturates it.
        if (n>=bits && r!==4) return [...zero,SET,s];
        return [GET,s,...constant(Math.min(bits-1,n)),...simd(base+(r===2 ? 2 : r===4 ? 1 : 0)),SET,s];
      }
      const code={0xd5:149,0xef:81,0xfe:174}[sub];
      return code ? [GET,d,...src,...simd(code),SET,d] : null;
    }
    function sse(prefix,sub,r,b,rm) {
      if ((!prefix || prefix===0x66) && ([0x60,0x6e,0x6f,0x7e,0x7f,0x71,0x72,0xd5,0xef,0xfe].includes(sub) ||
          (prefix===0x66 && sub===0x61) ||
          (sub===0x73 && (!prefix || r===2 || r===6)) || (!prefix && sub===0x67))) {
        return packedInteger(prefix,sub,r,b,rm);
      }
      vector=true;
      const d=V+r, s=V+b;
      const src=rm.addr ? [...rm.addr,...simd(0),0,0] : reg(s);
      const bits=rm.addr ? load(rm.addr) : [GET,s,...simd(27),0];
      const scalar=[...bits,0xbe];
      const dst=[GET,d,...simd(31),0];
      const set = value => [...value,SET,d];
      const low = value => set([GET,d,...value,...simd(32),0]);
      const movd = value => set([...zero,...value,...simd(28),0]);
      if (prefix===0x66) {
        if (sub===0x73 && !rm.addr && (r===3 || r===7)) {
          const n=Math.min(16,mem[pc++]);
          const lanes=Array.from({length:16},(_,i)=>r===3 ? i+n : i+16-n);
          return [...(r===3 ? [GET,s,...zero] : [...zero,GET,s]),...simd(13),...lanes,SET,s];
        }
        if (sub===0x5b) {
          // CVTPS2DQ uses nearest-even, returning 0x80000000 for
          // indefinite results instead of saturating to the nearest limit.
          const rounded=[...src,...simd(106)];
          const bound=[...constant(0x4f000000),...simd(17)];
          return set([...rounded,...simd(248),...constant(-2147483648),...simd(17),
            ...rounded,...simd(224),...bound,...simd(67),...simd(82)]);
        }
        const packed={0x6b:133,0x67:102,0xdc:112,0xfd:142}[sub];
        if (packed) return set([GET,d,...src,...simd(packed)]);
        return null;
      }
      if (prefix===0xf2 && sub===0x70) { // PSHUFLW
        const n=mem[pc++];
        const lanes=Array.from({length:16},(_,i)=>i>=8 ? i : 2*((n>>(i&6))&3)+(i&1));
        return set([...src,...zero,...simd(13),...lanes]);
      }
      if (prefix===0xf2 && sub===0x7c) {
        return set([GET,d,...src,...shuffle(0,2,4,6),GET,d,...src,...shuffle(1,3,5,7),...simd(228)]);
      }
      if (prefix===0xf3) {
        if (sub===0x7e) return set(rm.addr ? [...rm.addr,...simd(93),0,0] : [...src,...zero,...shuffle(0,1,4,5)]);
        if (sub===0x6f) return set(src);
        if (sub===0x7f) return rm.addr ? write(rm,reg(d),16) : [GET,d,SET,s];
        if (sub===0x10) return rm.addr ? movd(bits) : low(scalar);
        if (sub===0x11) return rm.addr ? write(rm,[GET,d,...simd(27),0]) :
          [GET,s,...dst,...simd(32),0,SET,s];
        if (sub===0x2a) return low([...read(rm),0xb2]);
        if (sub===0x2d) return [...scalar,0x90,0xa8,SET,r];
        if (sub===0x51) return low([...scalar,0x91]);
        if (sub===0xc2) {
          const pred=mem[pc++]&7, compare=[0x5b,0x5d,0x5f][pred&3];
          if (!compare) return null;
          return set([GET,d,...constant(0),...dst,...scalar,compare,...(pred>=4 ? [0x45] : []),
            SUB,...simd(28),0]);
        }
        const alu={0x58:0x92,0x59:0x94,0x5c:0x93,0x5e:0x95,0x5d:0x96,0x5f:0x97}[sub];
        return alu ? low([...dst,...scalar,alu]) : null;
      }
      if (prefix) return null;
      if (sub===0x28 || sub===0x10) return set(src);
      if (sub===0x29 || sub===0x11) return rm.addr ? write(rm,reg(d),16) : [GET,d,SET,s];
      if (sub===0x12 || sub===0x16 || (sub===0x2a && rm.addr)) {
        const pair=rm.addr ? [...rm.addr,...simd(93),0,0] : reg(s);
        if (sub===0x2a) return set([GET,d,...pair,...simd(250),...shuffle(4,5,2,3)]);
        return set([GET,d,...pair,...(sub===0x16 ? shuffle(0,1,4,5) :
          rm.addr ? shuffle(4,5,2,3) : shuffle(6,7,2,3))]);
      }
      if (sub===0xc6) {
        const n=mem[pc++];
        return set([GET,d,...src,...shuffle(n&3,(n>>2)&3,4+((n>>4)&3),4+(n>>6))]);
      }
      if (sub===0x50 && !rm.addr) return [GET,s,...simd(164),SET,r];
      if (sub===0xc2 && !(mem[pc++]&7)) return set([GET,d,...src,...simd(65)]);
      const packed={0x54:78,0x57:81,0x58:228,0x59:230,0x5c:229,0x5e:231,0x5d:232,0x5f:233}[sub];
      return packed ? set([GET,d,...src,...simd(packed)]) : null;
    }
    // Use fixed logical ST(i) locals. Push/pop rotate the physical top,
    // keeping even unused guest slots and the status word reproducible.
    const fpZero=[...constant(0),0xb7];
    const requireSlot = i => [GET,SIZE,...constant(i),0x4d,...trap];
    function fpPush(value) {
      const out=[...value,SET,FT];
      for (let i=7;i>0;i--) out.push(GET,FP+i-1,SET,FP+i);
      return [...out,GET,FT,SET,FP,GET,TOP,...constant(7),ADD,...constant(7),AND,SET,TOP,
        GET,SIZE,GET,SIZE,...constant(8),0x49,ADD,SET,SIZE];
    }
    const pop=[];
    for (let i=0;i<7;i++) pop.push(GET,FP+i+1,SET,FP+i);
    pop.push(...fpZero,SET,FP+7,GET,TOP,...constant(1),ADD,...constant(7),AND,SET,TOP,
      GET,SIZE,...constant(1),SUB,SET,SIZE);
    function x87(op,m,r,b,rm) {
      floating=true;
      if (op===0xdb && m===0xe3) {
        const out=[];
        for (let i=TOP;i<FP;i++) out.push(...constant(0),SET,i);
        for (let i=0;i<8;i++) out.push(...fpZero,SET,FP+i);
        return out;
      }
      if (op===0xdf && m===0xe0) return write({dst:0},reg(SW),2);
      if (op===0xdd && m>=0xc0 && m<=0xc7) return []; // FFREE, as in the interpreter
      if (op===0xd9 && m>=192) {
        if (m<0xc8) return [...requireSlot(b),...fpPush(reg(FP+b))];
        if (m===0xe8 || m===0xee) return fpPush([...constant(m===0xe8 ? 1 : 0),0xb7]);
        const unary={0xe0:0x9a,0xe1:0x99,0xfa:0x9f}[m];
        return unary ? [...requireSlot(0),GET,FP,unary,SET,FP] : null;
      }
      if (rm.addr && [0xd9,0xdf,0xdb].includes(op)) {
        const w=op===0xdf ? 2 : 4;
        if (r===0) return fpPush([...rm.addr,...(op===0xd9 ? [0x2a,0,0,0xbb] :
          [w===2 ? 0x2e : 0x28,0,0,0xb7])]);
        if (r!==2 && r!==3) return null;
        const store=write(rm,op===0xd9 ? [GET,FP,0xb6,0xbc] : [GET,FP,0x9e,0xaa],w);
        return ()=>[...requireSlot(0),...store(),...(r===3 ? pop : [])];
      }
      if (![0xd8,0xda,0xdc,0xde].includes(op) || (!rm.addr && op!==0xd8 && op!==0xde)) return null;
      const rhs=rm.addr ? [...rm.addr,...({
        0xd8:[0x2a,0,0,0xbb],0xda:[0x28,0,0,0xb7],0xdc:[0x2b,0,0],0xde:[0x2e,0,0,0xb7]
      })[op]] : reg(FP+b);
      const guard=requireSlot(rm.addr ? 0 : b);
      const popping=op===0xde && !rm.addr;
      if (r===2 && !popping) {
        return [...guard,...rhs,SET,FT,GET,SW,...constant(~0x4500),AND,
          ...constant(0x100),...constant(0x4000),...constant(0),GET,FP,GET,FT,0x61,0x1b,
          GET,FP,GET,FT,0x63,0x1b,...constant(0x4500),GET,FP,GET,FP,0x61,GET,FT,GET,FT,0x61,AND,0x1b,OR,SET,SW];
      }
      const alu={0:0xa0,1:0xa2,4:0xa1,5:0xa1,6:0xa3,7:0xa3}[r];
      if (!alu || (popping && r>1)) return null;
      const args=r===5 || r===7 ? [...rhs,GET,FP] : [GET,FP,...rhs];
      return [...guard,...args,alu,SET,FP+(popping ? b : 0),...(popping ? pop : [])];
    }
    while (pc<after || returns.length) {
      if (pc<0 || pc+15>mem.length || ins.length>=512) return null;
      const addr=pc, prefix=[0x66,0xf2,0xf3].includes(mem[pc]) ? mem[pc++] : 0;
      const op=mem[pc++], word=prefix===0x66, width=word ? 2 : 4;
      if (prefix && op!==0x0f && !word) return null;
      let bytes, jump=null, test="", resume=null, cmpWidth=4;
      if (!prefix && op===0xe8) {
        if (returns.length) return null;
        const rel=read32();
        returns.push(pc);
        resume=pc+rel;
        bytes=push(constant(pc),4);
      } else if (!prefix && (op===0xc3 || op===0xc2) && returns.length) {
        resume=returns.pop();
        bytes=[...load(reg(4)),...constant(resume),0x47,...trap,GET,4,
          ...constant(4+(op===0xc2 ? read16() : 0)),ADD,SET,4];
      } else if (!prefix && (op===0xe2 || op===0xe3)) {
        const rel=view.getInt8(pc++);
        jump=pc+rel;
        bytes=op===0xe2 ? [GET,1,...constant(1),SUB,0x22,1,0x45,0x45] : [GET,1,0x45];
      } else if (!prefix && (op===0xeb || op===0xe9 || (op>=0x70 && op<=0x7f) ||
                 (op===0x0f && (mem[pc]&0xf0)===0x80))) {
        const cc=op===0x0f ? mem[pc++]&15 : op&15;
        const rel=op===0x0f || op===0xe9 ? read32() : view.getInt8(pc++);
        jump=pc+rel;
        if (op===0xeb || op===0xe9) bytes=[];
        else {
          // Consecutive Jcc instructions may consume the same compare.
          const prev=ins.at(-1);
          if (prev?.test==="cmp" || (prev?.test==="zero" && [4,5,12].includes(cc)) ||
              (prev?.test==="dec" && (cc===4 || cc===5))) {
            if (prev.test==="cmp") {
              cmpWidth=prev.cmpWidth;
              test="cmp";
            }
            const code={2:0x49,3:0x4f,4:0x46,5:0x47,6:0x4d,7:0x4b,12:0x48,13:0x4e,14:0x4c,15:0x4a}[cc];
            if (!code) return null;
            const extend=cc>=12 ? signed(prev.cmpWidth) : [];
            bytes=[GET,LEFT,...extend,GET,RIGHT,...extend,code];
          } else if (prev?.test==="add" && (cc===2 || cc===3 || cc===8 || cc===9)) {
            const sum=narrow([GET,LEFT,GET,RIGHT,ADD],prev.cmpWidth);
            bytes=cc<4 ? [...sum,GET,LEFT,cc===2 ? 0x49 : 0x4f] :
              [...sum,...signed(prev.cmpWidth),...constant(0),cc===8 ? 0x48 : 0x4e];
          } else if (prev?.test==="float" && cc===7) bytes=[GET,ST];
          else if (prev?.test==="sahf" && (cc===2 || cc===7)) {
            bytes=[GET,0,...constant(cc===2 ? 0x100 : 0x4100),AND,...(cc===7 ? [0x45] : [])];
          } else return null;
        }
      } else if (!prefix && (op===0x90 || op===0x9b || op===0x9e)) {
        bytes=[];
        if (op===0x9e) test="sahf";
      } else if (op===0xa1 || op===0xa3) {
        const ptr={addr:constant(read32())};
        bytes=op===0xa1 ? write({dst:0},read(ptr,width),width) : write(ptr,reg(0),width);
      } else if (!prefix && (op===0xad || op===0xa5 || op===0xac || op===0xa4)) {
        usesES=true;
        const w=op&1 ? 4 : 1;
        const src=load(reg(6),w);
        const advance=[GET,6,...constant(w),ADD,SET,6];
        if (op&8) bytes=[...write({dst:0},src,w),...advance];
        else {
          const store=write({addr:reg(7)},src,w);
          bytes=()=>[...store(),...advance,GET,7,...constant(w),ADD,SET,7];
        }
      } else if (op===0xab || (!prefix && op===0xaa)) {
        usesES=true;
        const w=op===0xaa ? 1 : width;
        const store=write({addr:reg(7)},reg(0),w);
        bytes=()=>[...store(),GET,7,...constant(w),ADD,SET,7];
      } else if (!prefix && op===0x60) {
        // PUSHAD stores the original ESP in slot four.
        bytes=()=>{
          const out=[];
          for (let i=0;i<8;i++) out.push(...write({addr:[GET,4,...constant(4*i+4),SUB]},reg(i))());
          return [...out,GET,4,...constant(32),SUB,SET,4];
        };
      } else if (!prefix && op===0x61) {
        bytes=[];
        for (let i=0;i<8;i++) if (i!==4) bytes.push(GET,4,0x28,0,28-i*4,SET,i);
        bytes.push(GET,4,...constant(32),ADD,SET,4);
      } else if (!prefix && op===0x99) bytes=[GET,0,...constant(31),0x75,SET,2];
      else if (!prefix && op===0x98) bytes=[GET,0,0xc1,SET,0];
      else if (op>=0xb8 && op<=0xbf) bytes=write({dst:op&7},constant(imm(width)),width);
      else if (!prefix && op>=0xb0 && op<=0xb7) bytes=write({dst:op&7},constant(mem[pc++]),1);
      else if (op>=0x40 && op<=0x4f) {
        bytes=write({dst:op&7},[GET,op&7,...constant(op<0x48?1:-1),ADD],width);
        if (!word && op<0x48) test="inc";
        if (!word && op>=0x48 && pc===end) {
          test="dec";
          bytes=[GET,op&7,SET,LEFT,...constant(1),SET,RIGHT,...bytes];
        }
      }
      else if (op>=0x50 && op<=0x57) bytes=push(reg(op&7),width);
      else if (op>=0x58 && op<=0x5f && (op&7)!==4) {
        bytes=[...write({dst:op&7},load(reg(4),width),width),GET,4,...constant(width),ADD,SET,4];
      } else if (op===0x0f) {
        const sub=mem[pc++], m=mem[pc++], r=(m>>3)&7, b=m&7, rm=operand(m);
        if (!prefix && (sub===0xbe || sub===0xbf)) {
          const w=sub===0xbe ? 1 : 2;
          bytes=[...read(rm,w),...signed(w),SET,r];
        } else if ((!prefix && sub===0xb7) || ((!prefix || word) && sub===0xb6)) {
          bytes=write({dst:r},read(rm,sub===0xb6 ? 1 : 2),width);
        } else if (!prefix && sub===0xaf) bytes=[GET,r,...read(rm),0x6c,SET,r];
        else if (!prefix && sub===0x2e) {
          vector=true;
          test="float";
          bytes=[GET,V+r,...simd(31),0,...(rm.addr ? [...rm.addr,0x2a,0,0] : [GET,V+b,...simd(31),0]),0x5e,SET,ST];
        } else {
          bytes=sse(prefix,sub,r,b,rm);
          test="simd";
        }
      } else if ((op&0xc7)===5 && [0,1,4,5,6,7].includes(op>>3)) {
        const kind=op>>3, rhs=constant(imm(width));
        if (kind===7) {
          test="cmp";
          cmpWidth=width;
          bytes=[...read({dst:0},width),SET,LEFT,...rhs,SET,RIGHT];
        } else bytes=write({dst:0},[GET,0,...rhs,({0:ADD,1:OR,4:AND,5:SUB,6:XOR})[kind]],width);
      } else {
        const m=mem[pc++], r=(m>>3)&7, rm=operand(m), rr={dst:r};
        if (!prefix && op>=0xd8 && op<=0xdf) bytes=x87(op,m,r,m&7,rm);
        else if (op>=0x88 && op<=0x8b) {
          const w=op&1 ? width : 1;
          bytes=op&2 ? write(rr,read(rm,w),w) : write(rm,read(rr,w),w);
        } else if (op===0x8d && rm.addr) bytes=write(rr,rm.addr,width);
        else if ((op===0xc6 || op===0xc7) && !r) {
          const w=op===0xc6 ? 1 : width;
          bytes=write(rm,constant(imm(w)),w);
        } else if (op===0x87) {
          const exchange=write(rm,reg(r),width);
          bytes=()=>[...read(rm,width),SET,ST,...resolve(exchange),...write(rr,reg(ST),width)];
        } else if (op===0x86 && !rm.addr) {
          bytes=[...read(rm,1),SET,TEMP,...write(rm,read(rr,1),1),...write(rr,reg(TEMP),1)];
        } else if (op===0xff && r<2) bytes=write(rm,[...read(rm,width),...constant(1),r ? SUB : ADD],width);
        else if (op===0xff && r===6) bytes=push(read(rm,width),width);
        else if (op===0x8f && !r && m===5) {
          const store=write(rm,load(reg(4),width),width);
          bytes=()=>[...store(),GET,4,...constant(width),ADD,SET,4];
        } else if (!prefix && (op===0x69 || op===0x6b)) {
          bytes=[...read(rm),...constant(op===0x69 ? read32() : view.getInt8(pc++)),0x6c,SET,r];
        }
        else if (word && op===0xf7 && r===4) {
          bytes=[...read(rm,2),...read({dst:0},2),0x6c,SET,TEMP,
            ...write({dst:0},reg(TEMP),2),...write({dst:2},[GET,TEMP,...constant(16),0x76],2)];
        } else if (!prefix && op===0xf7 && r===3) bytes=write(rm,[...constant(0),...read(rm),SUB]);
        else if (!prefix && op===0xf7 && (r===4 || r===5)) {
          const extend=r===4 ? 0xad : 0xac;
          bytes=[...read(rm),SET,TEMP,GET,0,extend,GET,TEMP,extend,0x7e,0x42,32,0x88,0xa7,SET,2,
            GET,0,GET,TEMP,0x6c,SET,0];
          if (r===4) test="unsignedMul";
        } else if (!prefix && op===0xf7 && (r===6 || r===7)) {
          // Use i32 division only for a zero/sign-extended dividend.
          const check=r===6 ? [GET,2] : [GET,2,GET,0,...constant(31),0x75,0x47];
          bytes=[...check,...trap,...read(rm),SET,TEMP,GET,0,GET,TEMP,r===6 ? 0x70 : 0x6f,SET,2,
            GET,0,GET,TEMP,r===6 ? 0x6e : 0x6d,SET,0];
        } else if (!prefix && op===0xd3 && (r===4 || r===5)) {
          bytes=write(rm,[...read(rm),GET,1,r===4 ? 0x74 : 0x76]);
        } else if (!prefix && op===0xc1 && r===0) {
          bytes=write(rm,[...read(rm),...constant(mem[pc++]),0x77]);
        } else if (word && op===0xc1 && r===1) {
          const n=mem[pc++]&15;
          bytes=write(rm,[...read(rm,2),...constant(n),0x76,...read(rm,2),...constant(16-n),0x74,OR],2);
        } else if ((op===0xc1 || op===0xd1) && (r===4 || r===5 || (!word && (r===1 || r===7)))) {
          const n=op===0xd1 ? 1 : mem[pc++];
          bytes=write(rm,[...read(rm,width),...constant(n),r===4 ? 0x74 : r===5 ? 0x76 : r===7 ? 0x75 : 0x78],width);
          if (!word && r===5 && (n&31) && !rm.addr) {
            test="shift";
            bytes=[...read(rm),...constant((n&31)-1),0x76,...constant(1),AND,SET,ST,...bytes];
          }
        } else if (!prefix && (op===0x19 || op===0x1b) && rm.dst===r && ins.at(-1)?.test==="shift") {
          // SBB r,r consumes the carry saved by the preceding SHR.
          // Its output flags are not materialized: exits and conditional
          // branches already require their own recognized flag producer.
          test="carryMask";
          bytes=[...constant(0),GET,ST,SUB,SET,r];
        } else if (op===0x85 || op===0xf7 && !r) {
          bytes=[...read(rm,width),...(op===0x85 ? reg(r) : constant(imm(width))),AND,SET,LEFT,...constant(0),SET,RIGHT];
          test="zero";
          cmpWidth=width;
        } else if ((op<0x40 && (op&7)<=3) || [0x80,0x81,0x83].includes(op)) {
          const group=op>=0x80, kind=group ? r : (op>>3)&7;
          const reverse=!group && (op&2);
          const w=op&1 ? width : 1;
          const dest=reverse ? rr : rm, left=read(dest,w);
          const right=group ? narrow(constant(op===0x83 ? view.getInt8(pc++) : imm(w)),w) : read(reverse ? rm : rr,w);
          if (kind===0 && dest.addr && w===4) {
            test="add";
            const store=write(dest,[GET,LEFT,GET,RIGHT,ADD]);
            bytes=()=>[...left,SET,LEFT,...right,SET,RIGHT,...store()];
          } else if (kind===7 || ((kind===5 || kind===0) && !dest.addr)) {
            test=kind===0 ? "add" : "cmp";
            cmpWidth=w;
            bytes=[...left,SET,LEFT,...right,SET,RIGHT];
            if (kind!==7) bytes.push(...write(dest,[GET,LEFT,GET,RIGHT,kind===5 ? SUB : ADD],w));
          } else {
            const alu={0:ADD,1:OR,4:AND,5:SUB,6:XOR}[kind];
            if (!alu) return null;
            if ((kind===1 || kind===4) && !dest.addr) {
              bytes=[...write(dest,[...left,...right,alu],w),...left,SET,LEFT,...constant(0),SET,RIGHT];
              cmpWidth=w;
              test="zero";
            } else bytes=write(dest,[...left,...right,alu],w);
          }
        } else return null;
      }
      if (!bytes) return null;
      lo=Math.min(lo,addr);
      hi=Math.max(hi,pc);
      if (hi-lo>32768) return null;
      ins.push({addr,op,bytes,jump,test,cmpWidth});
      if (resume!==null) pc=resume;
    }
    if (pc!==after || ins.at(-1)?.addr!==end || ins.at(-1).jump!==start) return null;
    const topTest=!ins.at(-1).bytes.length;
    // A while header can load the bound through one or more pointers
    // before comparing. Resume past those loads only after the test ran.
    let header=0;
    if (topTest) while (ins[header]?.op===0x8b) header++;
    const exitPc=topTest ? ins[header+1]?.jump : after;
    // LOOP preserves flags. Every path must run the final flag producer.
    // DEC also needs the previous carry. Only accept branches that rejoin
    // before the operands for reconstructing these flags are saved.
    let producer=ins.length-2, finalFlags="cmp";
    const counted=ins.at(-1).op===0xe2;
    if (topTest) {
      // A while loop can leave immediately after the header test. On a
      // budget exit resume at the body, with the comparison flags live.
      if (ins[header]?.test!=="cmp" || ins[header+1]?.test!=="cmp" ||
          exitPc==null || exitPc<after || exitPc>=mem.length) return null;
      producer=header;
    } else if (counted || ins[producer]?.test==="dec") {
      const preserves=op=>(op>=0x50 && op<=0x5f) || (op>=0x88 && op<=0x8b) || (op>=0xb0 && op<=0xbf) ||
        [0x98,0xa4,0xa5,0xaa,0xab,0xac,0xad,0xc3,0xc2].includes(op);
      let required=producer;
      if (counted) {
        while (producer>=0 && (preserves(ins[producer].op) || ins[producer].test==="simd")) producer--;
        finalFlags=ins[producer]?.test;
        if (ins[producer]?.jump!==null) return null;
        required=producer;
        if (finalFlags==="inc") {
          // INC leaves CF live. Recover it from the last subtraction or
          // keep input CF for a loop containing only moves and increments.
          let j=producer-1;
          while (j>=0 && (preserves(ins[j].op) || ins[j].test==="inc")) j--;
          if (j>=0 && ins[j].jump===exitPc && ins[j].test==="cmp") j--;
          const fromMul=ins[j]?.test==="unsignedMul";
          if (j>=0 && ((!fromMul && ins[j].test!=="cmp") || ins[j].jump!==null)) return null;
          required=Math.max(0,j);
          if (fromMul) {
            // MUL sets CF if the high half is nonzero. Record it here,
            // since an intervening move can reuse EDX before the INC.
            ins[j].bytes=[...resolve(ins[j].bytes),GET,2,0x45,0x45,SET,ST];
          }
          const last=ins[producer];
          last.bytes=[...(j<0 || fromMul ? [] : [GET,LEFT,GET,RIGHT,0x49,SET,ST]),
            GET,last.op&7,SET,LEFT,...constant(1),SET,RIGHT,...last.bytes];
          last.cmpWidth=4;
          if (j<0) finalFlags="incKeep";
        } else if (finalFlags!=="add" && finalFlags!=="cmp") return null;
      } else {
        let j=producer-1;
        while (j>=0 && (preserves(ins[j].op) || (ins[j].op>=0x40 && ins[j].op<=0x4f))) j--;
        if (ins[j]?.test==="add" && ins[j].cmpWidth===4) {
          ins[j].bytes=[...resolve(ins[j].bytes),GET,LEFT,GET,RIGHT,ADD,GET,LEFT,0x49,SET,ST];
        } else if (ins[j]?.test!=="shift") return null;
        required=j;
        finalFlags="dec";
      }
      // Conditional tails can skip a subtraction, or select between ADD
      // and SUB. Both paths must leave operands of the same width live.
      let alternate=-1;
      if (counted && (finalFlags==="add" || finalFlags==="cmp")) {
        for (let j=producer-1;j>0;j--) {
          const branch=ins[j], prev=ins[j-1];
          if (branch.jump!==end) continue;
          if (prev.test!=="cmp" || prev.jump!==null || prev.cmpWidth!==ins[producer].cmpWidth) return null;
          if (finalFlags==="add") {
            if (branch.bytes.length) return null;
            prev.bytes=[...resolve(prev.bytes),...constant(0),SET,ST];
            ins[producer].bytes=[...resolve(ins[producer].bytes),...constant(1),SET,ST];
            finalFlags="select";
          }
          alternate=j;
          break;
        }
      }
      for (let i=0;i<ins.length-1;i++) {
        const target=ins[i].jump;
        if (i===alternate) continue;
        if (counted && target===exitPc && ins[i].test==="cmp" && ins[i-1]?.test==="cmp") continue;
        if (target!==null && (i>=required || target<=ins[i].addr || target>ins[required].addr)) return null;
      }
    } else if (ins.at(-1).test!=="cmp" || ins[producer]?.test!=="cmp") return null;
    const sites=ins.map(op=>op.addr);
    if (new Set(sites).size!==sites.length) return null;
    const labels=new Set(), loops=[], leaders=new Set([0,ins.length]);
    for (let i=0;i<ins.length;i++) {
      const op=ins[i];
      if (op.jump===null) continue;
      if (op.jump===exitPc && op.test==="cmp" && op.bytes.length && ins[i-1]?.test==="cmp") {
        leaders.add(i+1);
        continue;
      }
      const to=sites.indexOf(op.jump);
      if (to<0 || to===i || ins[to].test==="carryMask" ||
          (ins[to].jump!==null && ins[to].bytes.length && !(counted && to===ins.length-1))) return null;
      leaders.add(to);
      leaders.add(i+1);
      if (to>i) labels.add(to);
      else {
        const existing=loops.find(l=>l.first===to);
        if (existing) existing.last=i;
        else loops.push({first:to,last:i,targets:[]});
      }
    }
    // A compact CMP/Jcc loop with an unconditional back edge can still
    // be hot (e.g. creating or normalizing a large histogram table).
    if (!floating && !vector && !mmx && ins.length<(topTest ? 9 : 20) &&
        !usesES && !counted && !ins.some(op=>mem[op.addr]===0xe8)) return null;
    // A forward edge to a loop header must land outside its loop scope.
    loops.sort((a,b)=>a.last-b.last);
    // Open forward blocks inside the innermost enclosing natural loop.
    // A branch into a deeper scope or crossing back edges rejects the plan.
    for (const to of labels) loops.find(l=>l.first<to && to<=l.last).targets.push(to);
    const stack=[], body=[0x02,0x40];
    let next=0;
    const bounds=[...leaders].sort((a,b)=>a-b);
    for (let i=0;i<ins.length;i++) {
      const op=ins[i];
      if (labels.has(i)) {
        if (stack.pop()!==i) return null;
        body.push(0x0b);
      }
      for (const loop of loops) {
        if (loop.first!==i) continue;
        body.push(0x03,0x40);
        stack.push(i);
        for (const to of loop.targets.sort((a,b)=>b-a)) {
          body.push(0x02,0x40);
          stack.push(to);
        }
      }
      if (i===bounds[next]) {
        body.push(GET,COUNT,...constant(bounds[++next]-i),ADD,SET,COUNT);
        if (loops.some(l=>l.first===i)) body.push(GET,COUNT,GET,LIMIT,0x4b,...trap);
      }
      body.push(...resolve(op.bytes));
      if (op.jump===exitPc) {
        // An early loop exit carries its own comparison width so EFLAGS
        // can be materialized once, just as on the final back edge.
        if (stack.length>=127) return null;
        body.push(0x04,0x40,GET,COUNT,GET,LIMIT,0x4b,...trap,
          ...constant(ins[i-1].cmpWidth*2),SET,AGAIN,0x0c,stack.length+1,0x0b);
        if (topTest && i===header+1) {
          body.push(GET,COUNT,...constant(regionReserve),ADD,GET,LIMIT,0x4f,
            0x04,0x40,...constant(1),SET,AGAIN,0x0c,stack.length+1,0x0b);
        }
      } else if (op.jump!==null) {
        const to=sites.indexOf(op.jump);
        const depth=stack.length-1-stack.lastIndexOf(to);
        if (depth>=stack.length || depth>=128) return null;
        if (topTest && i===ins.length-1) {
          body.push(GET,CF,...constant(1),ADD,SET,CF,0x0c,depth);
        } else if (i===ins.length-1) {
          body.push(SET,AGAIN,GET,COUNT,GET,LIMIT,0x4b,...trap,
            GET,CF,...constant(1),ADD,SET,CF,
            GET,AGAIN,GET,COUNT,...constant(regionReserve),ADD,GET,LIMIT,0x49,AND,0x0d,depth);
        } else body.push(op.bytes.length ? 0x0d : 0x0c,depth);
        if (to<i && loops.some(l=>l.first===to && l.last===i)) {
          if (stack.pop()!==to) return null;
          body.push(0x0b);
        }
      }
    }
    if (stack.length) return null;
    body.push(0x0b);
    for (let i=0;i<COUNT;i++) body.push(GET,i===LIMIT ? CF : i);
    body.push(GET,COUNT);
    if (finalFlags==="dec" || finalFlags==="inc" || finalFlags==="select") body.push(GET,ST,...constant(30),0x74,OR);
    return remember({region:true, start,end,after:exitPc,resume:topTest ? sites[header+2] : start,sites,codeStart:lo,code:mem.slice(lo,hi),
      module:regionModule(body,vector,mmx),vector,mmx,floating,usesES,finalFlags,cmpWidth:ins[producer].cmpWidth},emu,helpers);
  }

  function bindNested(plan,emu,helpers,memory) {
    const {start,end,after,codeStart,code,sites}=plan;
    const {mem,view}=emu.cpu;
    let journal=journals.get(memory);
    if (!journal) {
      // The private log is shared across plans on this guest memory.
      // Its bounds are checked by WASM, including full 16-byte stores.
      const pages=Math.ceil((maxBatch*8+4)/65536);
      journal=new WebAssembly.Memory({initial:pages,maximum:pages});
      journals.set(memory,journal);
    }
    const log=new Uint32Array(journal.buffer);
    const stack=new Float64Array(8);
    const empty=new Uint32Array(0);
    const run=new WebAssembly.Instance(plan.module,{"":{m:memory,j:journal}}).exports.run;
    let retry=0;
    return function execute(budget) {
      if (budget<=regionReserve || mem!==emu.cpu.mem || emu.segOverride || emu.addrSizeOverride===16 ||
          (plan.usesES && (emu.segES || (emu.cpu.regs[9]&0x400)))) return 0;
      if (retry) { retry--; return 0; }
      for (let i=0;i<code.length;i++) if (mem[codeStart+i]!==code[i]) return 0;
      for (const pc of sites) if (emu.syscallSiteSet.has(pc) || emu.hostCallStubs.has(pc)) return 0;
      const {regs,xmm,mmx,fpu,fpuTop,fpuSize,fpuStatusWord}=emu.cpu;
      if (plan.floating) for (let i=0;i<8;i++) stack[i]=fpu[(fpuTop+i)&7];
      log[0]=0;
      let out;
      try {
        out=run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],
          Math.min(maxBatch,budget),...xmm,fpuTop,fpuSize,fpuStatusWord,...stack,...(plan.mmx ? mmx : empty));
      } catch (error) {
        for (let i=log[0]>>>2;i>0;i-=2) view.setUint32(log[i-1],log[i],true);
        if (!(error instanceof WebAssembly.RuntimeError)) throw error;
        retry=64;
        return 0;
      }
      const tracked=emu.trackedCodeEnd, pages=emu.codePageFilter;
      for (let i=1,n=log[0]>>>2;i<n;i+=2) {
        const addr=log[i];
        if (addr<tracked && (pages[(addr>>>12)&4095] || (addr&4095)>4092)) {
          emu.invalidateBasicBlocksForWrite(addr,4);
        }
      }
      for (let i=0;i<8;i++) regs[i]=out[i];
      if (plan.vector) for (let i=0;i<32;i++) xmm[i]=out[13+i];
      if (plan.mmx) for (let i=0;i<16;i++) mmx[i]=out[56+i];
      if (plan.floating) {
        const cpu=emu.cpu;
        cpu.fpuTop=out[45];
        cpu.fpuSize=out[46];
        cpu.fpuStatusWord=out[47];
        for (let i=0;i<8;i++) cpu.fpu[(cpu.fpuTop+i)&7]=out[48+i];
      }
      const a=out[LEFT]>>>0,b=out[RIGHT]>>>0;
      const width=(out[AGAIN]>>1) || plan.cmpWidth;
      const flags=out[AGAIN]>1 ? "cmp" : plan.finalFlags==="select" ?
        (out[COUNT]>>>30 ? "add" : "cmp") : plan.finalFlags;
      const savedCarry=regs[9]&1;
      regs[9]=flags==="add" || flags==="inc" || flags==="incKeep" ? helpers.updateAddFlagsJs(regs[9],a,b,a+b,width*8) :
        helpers.updateSubFlagsJs(regs[9],a,b,a-b,width*8);
      if (flags==="dec" || flags==="inc") regs[9]=(regs[9]&~1)|(out[COUNT]>>>30);
      if (flags==="incKeep") regs[9]=(regs[9]&~1)|savedCarry;
      regs[8]=out[AGAIN]===1 ? plan.resume : after;
      emu.lastEip=end;
      emu.wasmLoopIterations+=out[LIMIT];
      return out[COUNT]&0x3fffffff;
    };
  }

  // Recognize a signed, inclusive dword fill emitted by stack-based
  // compilers. Lower its contiguous write to TypedArray.fill, not a WASM
  // import (and a journal entry) for each pixel. This matches instruction
  // bytes at any guest address, not an executable name or entry point.
  const frameFillPattern = [
    0x8b,0x45,null, 0x8b,0x4d,null, 0x39,0xc8, 0x7f,0x11,
    0x8b,0x45,null, 0x8b,0x4d,null, 0x89,0x01,
    0x83,0x45,null,0x04, 0xff,0x45,null, 0xeb,0xe5
  ];
  function compileFrameFill(emu,start,end,after,helpers) {
    const {mem,view}=emu.cpu;
    const offsets=[2,5,12,15].map(i=>view.getInt8(start+i));
    if (after-start!==frameFillPattern.length || end!==after-2 ||
        !frameFillPattern.every((byte,i)=>byte===null || mem[start+i]===byte) ||
        mem[start+20]!==mem[start+15] || mem[start+24]!==mem[start+2] ||
        offsets.some((x,i)=>offsets.some((y,j)=>j<i && Math.abs(x-y)<4))) return null;
    return remember({
      frameFill:true,start,end,after,codeStart:start,code:mem.slice(start,after),offsets,
      sites:[0,3,6,8,10,13,16,18,22,25].map(x=>start+x)
    },emu,helpers);
  }

  function bindFrameFill(plan,emu,helpers) {
    const {start,end,after,code,sites,offsets}=plan;
    const {mem,view,u32}=emu.cpu;
    if (!u32 || u32.buffer!==mem.buffer || u32.byteOffset!==mem.byteOffset) return null;
    const [iOff,lastOff,colorOff,ptrOff]=offsets;
    return function executeFrameFill(budget) {
      const regs=emu.cpu.regs;
      if (budget<20 || emu.cpu.mem!==mem || emu.segOverride || emu.addrSizeOverride===16 ||
          regs[8]!==start || emu.traceOpcodes || emu.traceRegs) return 0;
      for (let i=0;i<code.length;i++) if (mem[start+i]!==code[i]) return 0;
      for (const site of sites) if (emu.syscallSiteSet.has(site) || emu.hostCallStubs?.has(site)) return 0;
      const base=regs[5], iAddr=base+iOff, lastAddr=base+lastOff;
      const colorAddr=base+colorOff, ptrAddr=base+ptrOff;
      const lo=Math.min(iAddr,lastAddr,colorAddr,ptrAddr), hi=Math.max(iAddr,lastAddr,colorAddr,ptrAddr)+4;
      if (lo<0 || hi>mem.length || hi>0x100000000 ||
          (iAddr<after && iAddr+4>start) || (ptrAddr<after && ptrAddr+4>start)) return 0;
      const i=view.getInt32(iAddr,true), last=view.getInt32(lastAddr,true);
      // Leave the final comparison to x86, including zero-trip loops.
      const count=Math.min(Math.floor(budget/10),4096,last-i+1,0x7fffffff-i);
      if (count<2) return 0;
      const first=view.getUint32(ptrAddr,true), stop=first+4*count;
      if ((first&3) || stop>mem.length || stop/4>u32.length || stop>0xffffffff ||
          (first<after && stop>start) ||
          (first<hi && stop>lo)) return 0;
      const color=view.getUint32(colorAddr,true);
      emu.invalidateBasicBlocksForWrite(first,stop-first);
      emu.invalidateBasicBlocksForWrite(iAddr,4);
      emu.invalidateBasicBlocksForWrite(ptrAddr,4);
      u32.fill(color,first/4,stop/4);
      view.setUint32(ptrAddr,stop,true);
      view.setInt32(iAddr,i+count,true);
      regs[0]=color;
      regs[1]=stop-4;
      // The final ADD cannot carry (stop is guarded). INC preserves CF.
      regs[9]=helpers.updateAddFlags32Js(regs[9],i+count-1,1,i+count)&~1;
      emu.lastEip=end;
      emu.bulkFillIterations+=count;
      return count*10;
    };
  }

  // Indexed dword fill via a stack-local counter and a data field. The
  // compiler lays out its increment before the body, beyond which a jump
  // returns to that increment. Match the complete region, not just the
  // bytes ending at the observed back edge and not any program address.
  const indexedFillPattern = [
    0x8b,0x45,null,0x8b,0x4d,null,0x0f,0xaf,0xc1,0x8b,0x4d,null,0x39,0xc1,
    0x0f,0x83,0x27,0,0,0,0xe9,0x0b,0,0,0,
    0x8b,0x45,null,0x89,0xc1,0x40,0x89,0x45,null,0xeb,0xdc,
    0x8b,0x45,null,0x83,0xc0,null,0x8b,0x4d,null,0xc1,0xe1,2,
    0x8b,0x10,0x01,0xca,0x8b,0x45,null,0x89,0x02,0xeb,0xde
  ];
  const indexedFillSites = [0,3,6,9,12,14,20,25,28,30,31,34,36,39,42,45,48,50,52,55,57];
  function compileIndexedFill(emu,start,end,helpers) {
    const {mem,view}=emu.cpu;
    const after=start+indexedFillPattern.length;
    if (end!==start+34 || after>mem.length ||
        !indexedFillPattern.every((byte,i)=>byte===null || mem[start+i]===byte) ||
        [27,33,44].some(i=>mem[start+i]!==mem[start+11])) return null;
    const offsets=[2,5,11,38,54].map(i=>view.getInt8(start+i));
    if(offsets.some((x,i)=>offsets.some((y,j)=>j<i && Math.abs(x-y)<4))) return null;
    return remember({
      indexedFill:true,start,end,after,codeStart:start,code:mem.slice(start,after),offsets,
      field:view.getInt8(start+41),sites:indexedFillSites.map(i=>start+i)
    },emu,helpers);
  }

  function bindIndexedFill(plan,emu,helpers) {
    const {start,end,after,code,sites,offsets,field}=plan;
    const {mem,view,u32}=emu.cpu;
    if (!u32 || u32.buffer!==mem.buffer || u32.byteOffset!==mem.byteOffset) return null;
    const [widthOff,heightOff,indexOff,objectOff,colorOff]=offsets;
    const minOff=Math.min(...offsets),maxOff=Math.max(...offsets)+4;
    const ops=indexedFillSites.length;
    return function executeIndexedFill(budget) {
      const regs=emu.cpu.regs;
      if (budget<ops*2 || emu.cpu.mem!==mem || emu.segOverride || emu.segDS || emu.segSS || emu.addrSizeOverride===16 ||
          regs[8]!==start || emu.traceOpcodes || emu.traceRegs) return 0;
      for(let i=0;i<code.length;i++) if(mem[start+i]!==code[i]) return 0;
      for(const site of sites) if(emu.syscallSiteSet.has(site)||emu.hostCallStubs?.has(site)) return 0;
      const frame=regs[5],lo=frame+minOff,hi=frame+maxOff,indexAddr=frame+indexOff;
      const limit=Math.min(mem.length,emu.memLimit>>>0);
      if(lo<0 || hi>limit || (indexAddr<after && indexAddr+4>start)) return 0;
      const fieldAddr=view.getUint32(frame+objectOff,true)+field;
      if(fieldAddr<0 || fieldAddr+4>limit ||
          (fieldAddr<indexAddr+4 && fieldAddr+4>indexAddr)) return 0;
      const w=view.getUint32(frame+widthOff,true),h=view.getUint32(frame+heightOff,true);
      // The x86 comparison uses the low 32 bits of IMUL. The final
      // comparison (including its flags) still runs in the interpreter.
      const total=Math.imul(w,h)>>>0,index=view.getUint32(indexAddr,true);
      const count=Math.min(Math.floor(budget/ops),4096,total-index);
      if(count<2 || index+count>0x40000000) return 0;
      const first=view.getUint32(fieldAddr,true)+index*4, stop=first+4*count;
      if((first&3) || stop>limit || stop/4>u32.length ||
          (first<after && stop>start) || (first<hi && stop>lo) ||
          (first<fieldAddr+4 && stop>fieldAddr)) return 0;
      const color=view.getUint32(frame+colorOff,true);
      emu.invalidateBasicBlocksForWrite(first,stop-first);
      emu.invalidateBasicBlocksForWrite(indexAddr,4);
      u32.fill(color,first/4,stop/4);
      const next=index+count;
      view.setUint32(indexAddr,next,true);
      regs[0]=next;
      regs[1]=next-1;
      regs[2]=stop-4;
      // The address computation did not carry; INC preserves that CF.
      regs[9]=helpers.updateAddFlags32Js(regs[9],next-1,1,next)&~1;
      emu.lastEip=end;
      emu.bulkFillIterations+=count;
      return count*ops;
    };
  }

  // Multi-block integer loops. Every internal branch consumes the flags of
  // its immediate predecessor. Preserve carry separately for DEC and
  // reconstruct arithmetic flags at the branch that ended the batch.
  // Forward jumps become nested WASM blocks. Unexpected back edges, invalid
  // addresses and writes to the trace itself abort the batch before commit.
  function compileIntegerLoop(emu, start, end, helpers, entries = null) {
    const blockOnly = !!entries;
    if (!blockOnly) {
      const stream = compileStream(emu,start,end,helpers);
      if (stream) return stream;
    }
    const {mem, view} = emu.cpu;
    const memory = memories.get(mem);
    const topTest = !blockOnly && (mem[end] === 0xe9 || mem[end] === 0xeb);
    const shortCounter = !blockOnly && mem[end] === 0x67 && mem[end+1] === 0xe2;
    const counted = !blockOnly && (shortCounter || mem[end] === 0xe2);
    const nearBranch = mem[end] === 0x0f && mem[end+1] >= 0x80 && mem[end+1] <= 0x8f;
    const after = blockOnly ? end : end + (nearBranch ? 6 : mem[end] === 0xe9 ? 5 : shortCounter ? 3 : 2);
    if (!memory || after > mem.length || start >= end || after - start > 1024) return null;
    if (!blockOnly && after + (nearBranch || mem[end] === 0xe9 ? view.getInt32(after-4,true) : view.getInt8(after-1)) !== start) return null;
    if (topTest && end-start===34) {
      const fill=compileIndexedFill(emu,start,end,helpers);
      if (fill) return fill;
    }
    if (topTest && after-start===frameFillPattern.length) {
      const fill=compileFrameFill(emu,start,end,after,helpers);
      if (fill) return fill;
    }
    if (multiMemory && !blockOnly && !shortCounter &&
        (topTest || end-start>=64 || (counted && (mem[start] === 0xaa || mem[start] === 0xab)) ||
         mem.subarray(start,end).some(op=>op===0xac || op===0xaa || op===0xe8 || op===0xf3 || op===0x0f || (op>=0xd8 && op<=0xdf)))) {
      const nested=compileNested(emu,start,end,after,helpers);
      if (nested) return nested;
    }
    let codeStart = start, codeEnd = after, headerCost = 0, usesES = false;
    const returns = [], exits = [];
    let innerStart = null, scalarSse = false, floatExit = false;
    const lane = index => 17 + 4*index;
    let finalFlags = "", trackCarry = true, stores = 0;
    const ops = [], targets = new Set();
    const reg = i => [GET, i];
    const ea = (base, offset) => [GET, base, ...constant(offset), ADD];
    const load = (address, byte = false) => [...address, byte ? 0x2d : 0x28, 0, 0];
    // Reserve journal slots for actual memory writes only. A ModR/M
    // register destination never calls the store import.
    const store = (address, value, byte = false) => {
      stores++;
      return [...address, ...value, CALL, byte ? 0 : 1];
    };
    const putByte = (dst, value) => [GET,dst,...constant(-256),AND,...value,...constant(255),AND,OR,SET,dst];
    const word = i => [GET,i,...constant(65535),AND];
    const putWord = (dst,value) => [GET,dst,...constant(-65536),AND,...value,...constant(65535),AND,OR,SET,dst];
    const put8 = (i,value) => i < 4 ? putByte(i,value) :
      [GET,i-4,...constant(~0xff00),AND,...value,...constant(255),AND,...constant(8),0x74,OR,SET,i-4];
    const TRAP_IF = [0x04,0x40,0,0x0b];
    const push = value => [...store(ea(4,-4),value),...ea(4,-4),SET,4];
    const byteReg = i => [GET,i & 3,...constant(i < 4 ? 0 : 8),0x76,...constant(255),AND];
    let flags = "";
    let pc = start;
    while (pc < after || returns.length) {
      if (ops.length >= 192 || pc < 0 || pc >= mem.length) return null;
      const addr = pc;
      let op = mem[pc++];
      if (op === 0x26 && (mem[pc] === 0x89 || mem[pc] === 0x80)) {
        usesES = true;
        op = mem[pc++];
      }
      let vector = 0;
      if (!blockOnly && !counted && !topTest) {
        if (op === 0x0f && [0x28,0x2e].includes(mem[pc])) vector = mem[pc++];
        else if (mem[pc] === 0x0f && ((op === 0x66 && mem[pc+1] === 0x7e) ||
                 (op === 0xf3 && [0x58,0x59,0x5c,0x5e].includes(mem[pc+1])))) {
          vector = mem[pc+1];
          pc+=2;
        }
        if (vector) {
          scalarSse = true;
          op = 0x100 + vector;
        }
      }
      const wordSize = op === 0x66;
      if (wordSize) op = mem[pc++];
      const m = mem[pc], r = (m >> 3) & 7, b = m & 7;
      const inline = returns.length !== 0;
      const nearJcc = op === 0x0f && m >= 0x80 && m <= 0x8f;
      const branch = nearJcc || (op >= 0x70 && op <= 0x7f);
      let bytes, jump = null, result = "", next = null, exit = 0, pause = 0, repeat = 0;
      let lowAdd = null;
      if (blockOnly && (branch || op === 0xe8 || op === 0xeb || op === 0xe9)) return null;
      if (addr === end && counted) {
        pc = after;
        bytes = [...(shortCounter ? putWord(1,ea(1,-1)) : [...ea(1,-1),SET,1]),
          ...(shortCounter ? word(1) : reg(1)),0x45,0x45,SET,AGAIN,
          GET,TAG,...constant(3),AND,0x45,...TRAP_IF,GET,RIGHT,GET,TAG,...constant(16),0x74,OR,SET,RIGHT];
        finalFlags = "wordLoop";
      } else if (wordSize) {
        if (op >= 0x91 && op <= 0x97) {
          bytes = [GET,0,SET,TEMP,...putWord(0,reg(op&7)),...putWord(op&7,reg(TEMP))];
        } else if (op >= 0x50 && op <= 0x57) {
          bytes = [...store(ea(4,-2),reg(op&7),true),
            ...store(ea(4,-1),[GET,op&7,...constant(8),0x76],true),...ea(4,-2),SET,4];
        } else if (op >= 0x58 && op <= 0x5f && op !== 0x5c) {
          bytes = [...putWord(op&7,[GET,4,0x2f,0,0]),...ea(4,2),SET,4];
        } else if (op === 0x8b && m === 4 + r*8 && mem[pc+1] === 0x24) {
          bytes = putWord(r,[GET,4,0x2f,0,0]);
          pc+=2;
        } else if (m >= 192) {
          pc++;
          if (op === 0x89) bytes = putWord(b,reg(r));
          else if (op === 0x8b) bytes = putWord(r,reg(b));
          else if (op === 0x01 || op === 0x29) {
            bytes = [...word(b),SET,LEFT,...word(r),SET,RIGHT,GET,LEFT,GET,RIGHT,
              op === 0x01 ? ADD : SUB,SET,TEMP,...putWord(b,reg(TEMP)),
              GET,TEMP,...constant(16),0x76,...constant(1),AND,SET,CF];
            result = op === 0x01 ? "add16" : "sub16";
          } else if (!blockOnly && op === 0xf7 && r === 5) {
            bytes = [GET,0,0xc1,GET,b,0xc1,0x6c,SET,TEMP,...putWord(0,reg(TEMP)),
              ...putWord(2,[GET,TEMP,...constant(16),0x76]),GET,TEMP,GET,TEMP,0xc1,0x47,SET,CF];
          } else if (!blockOnly && op === 0xc1 && (r === 4 || r === 5)) {
            const count = mem[pc++] & 31;
            if (!count || count > 16) return null;
            bytes = [...word(b),SET,TEMP,GET,TEMP,...constant(r === 4 ? 16-count : count-1),
              0x76,...constant(1),AND,SET,CF,...putWord(b,[GET,TEMP,...constant(count),r===4?0x74:0x76])];
          } else return null;
        } else return null;
      } else if (op === 0x3d) {
        bytes = [GET,0,SET,LEFT,...constant(view.getInt32(pc,true)),SET,RIGHT];
        pc+=4;
        result = "sub";
      } else if (blockOnly && op === 0x99) {
        bytes = [GET,0,...constant(31),0x75,SET,2]; // CDQ
      } else if (blockOnly && op === 0x05) {
        bytes = [GET,0,SET,LEFT,...constant(view.getInt32(pc,true)),SET,RIGHT,
          GET,LEFT,GET,RIGHT,ADD,SET,0];
        pc+=4;
        result = "add";
      } else if (blockOnly && (op === 0xc1 || op === 0xd1) && m >= 192 &&
                 (r === 4 || r === 5 || r === 7)) {
        pc++;
        const count = op === 0xc1 ? mem[pc++] & 31 : 1;
        if (count === 0) bytes = []; // preserves every flag
        else {
          bytes = [GET,b,SET,LEFT,...constant((r << 5) | count),SET,RIGHT,
            GET,LEFT,...constant(r === 4 ? 32-count : count-1),0x76,...constant(1),AND,SET,CF,
            GET,LEFT,...constant(count),r === 4 ? 0x74 : r === 5 ? 0x76 : 0x75,SET,b];
          result = "shift32";
        }
      } else if (op === 0xa1) {
        bytes = [...load(constant(view.getInt32(pc,true))),SET,0];
        pc+=4;
      } else if (op === 0x25) {
        bytes = [GET,0,...constant(view.getInt32(pc,true)),AND,SET,0,GET,0,SET,LEFT,...constant(0),SET,RIGHT];
        pc+=4;
        result = "logic32";
      } else if (!blockOnly && (op === 0xf8 || op === 0xf9)) {
        bytes = [...constant(op&1),SET,CF];
      } else if (!blockOnly && (op === 0xc1 || op === 0xd3) && m >= 192 && (r === 4 || r === 5 || r === 0)) {
        pc++;
        const count = op === 0xc1 ? constant(mem[pc++]&31) : [GET,1,...constant(31),AND];
        if (r === 0) {
          if (op !== 0xc1 || (mem[pc-1]&31)<2) return null;
          bytes = [GET,b,...count,0x77,SET,b,GET,b,...constant(1),AND,SET,CF];
          if (counted) bytes.push(GET,TAG,...constant(4),OR,SET,TAG);
        } else {
          bytes = [...count,SET,TEMP,GET,TEMP,0x04,0x40,GET,b,
            ...(r === 4 ? [...constant(32),GET,TEMP,SUB] : ea(TEMP,-1)),0x76,...constant(1),AND,SET,CF,
            GET,b,GET,TEMP,r === 4 ? 0x74 : 0x76,SET,b,0x0b];
        }
      } else if (op === 0xfe && m >= 192 && r <= 1) {
        pc++;
        bytes = [...byteReg(b),SET,LEFT,...constant(1),SET,RIGHT,...put8(b,[GET,LEFT,GET,RIGHT,r ? SUB : ADD])];
        result = r ? "dec8" : "inc8";
      } else if (op === 0xe8) {
        if (returns.length >= 4) return null;
        next = pc + 4 + view.getInt32(pc,true);
        pc += 4;
        returns.push(pc);
        bytes = push(constant(pc));
      } else if (inline && (op === 0xc3 || op === 0xc2)) {
        next = returns.pop();
        const extra = op === 0xc2 ? view.getUint16(pc,true) : 0;
        if (op === 0xc2) pc += 2;
        bytes = [...load(reg(4)),...constant(next),0x47,...TRAP_IF,...ea(4,4+extra),SET,4];
      } else if (inline && op === 0x0f && m === 0x84 && flags === "sub") {
        // Follow a near JE in a leaf routine only while its condition holds.
        next = pc + 5 + view.getInt32(pc+1,true);
        pc += 5;
        bytes = [GET,LEFT,GET,RIGHT,0x47,...TRAP_IF];
      } else if (inline && op === 0x79 && flags === "dec") {
        next = pc + 1 + view.getInt8(pc);
        pc++;
        bytes = [GET,LEFT,GET,RIGHT,SUB,...constant(0),0x48,...TRAP_IF];
      } else if (branch || op === 0xeb || op === 0xe9) {
        if (inline) return null;
        if (nearJcc) pc++;
        const wide = nearJcc || op === 0xe9;
        const displacement = wide ? view.getInt32(pc,true) : view.getInt8(pc);
        pc += wide ? 4 : 1;
        const to = pc + displacement;
        const cc = (nearJcc ? m : op) & 15;
        if (!branch) bytes = [];
        else if (flags === "ucomiss") {
          if (cc !== 7 || to <= end || floatExit) return null;
          bytes = [GET,TEMP];
          floatExit = true;
        } else if (flags === "sub" || flags === "cmp8" || flags === "sub16" || flags === "dec") {
          // WASM comparisons on zero-extended bytes or i32 operands.
          const compare = {2:0x49,3:0x4f,4:0x46,5:0x47,6:0x4d,7:0x4b,12:0x48,13:0x4e,14:0x4c,15:0x4a}[cc];
          if (!compare || (flags === "dec" && ![4,5,12,13,14,15].includes(cc))) return null;
          const sign = cc < 12 ? [] : flags === "cmp8" ? [0xc0] : flags === "sub16" ? [0xc1] : [];
          bytes = [GET,LEFT,...sign,GET,RIGHT,...sign,compare];
        } else if (["inc8","dec8"].includes(flags) && (cc === 4 || cc === 5)) {
          bytes = [GET,LEFT,GET,RIGHT,flags === "inc8" ? ADD : SUB,...constant(255),AND,0x45];
          if (cc === 5) bytes.push(0x45);
        } else if (["logic8","logic32"].includes(flags) && (cc === 5 || cc === 4)) {
          bytes = [GET,LEFT,GET,RIGHT,cc === 5 ? 0x47 : 0x46];
        } else if (flags === "sub8" && cc === 9) bytes = [GET,LEFT,GET,RIGHT,SUB,...constant(128),AND,0x45];
        else return null;
        if (addr === end) {
          if (topTest) {
            if (!headerCost || branch) return null;
          } else {
            if (!["sub","dec","cmp8","inc8","dec8","sub16"].includes(flags) || !branch) return null;
            finalFlags = flags;
            bytes.push(SET, AGAIN);
          }
        } else if (to < pc) {
          if (!branch) return null;
          if (!topTest && !counted && to > start && to < addr && flags === "dec8" &&
              (innerStart === null || innerStart === to)) {
            innerStart = to;
            repeat = 1 + exits.push({addr,to,flags});
          } else bytes.push(...TRAP_IF);
        } else if (to > end && ["sub","cmp8","logic8","ucomiss"].includes(flags) && branch) {
          exit = 1 + exits.push({addr,to,flags});
          if (topTest && !headerCost) {
            // Reserve a final header test. On budget exhaustion, resume
            // just past it with the exact flags from the comparison.
            if (ops.some(ins => ins.jump !== null || ins.exit || ins.branch)) return null;
            headerCost = ops.length + 1;
            pause = 1 + exits.push({addr,to:pc,flags});
          }
        } else if (topTest && headerCost && branch && flags === "sub" &&
                   to <= end && to > pc && (mem[pc] === 0x68 ||
                   (mem[pc] === 0xff && ((mem[pc+1] >> 3) & 7) === 6))) {
          // A branch around a call site need not inline the entire callee.
          // On fallthrough return to the interpreter before pushing args.
          // Any other entry into the skipped span fails label validation.
          bytes.push(0x45);
          exit = 1 + exits.push({addr,to:pc,flags});
          next = to;
        } else {
          targets.add(to);
          jump = to;
        }
      } else if (op >= 0x91 && op <= 0x97) {
        bytes = [GET,0,GET,op & 7,SET,0,SET,op & 7];
      } else if (op === 0xfc) {
        bytes = []; // DF is guarded at entry
      } else if (op === 0xac) {
        bytes = [...putByte(0,load(reg(6),true)),...ea(6,1),SET,6];
      } else if (op === 0xaa) {
        bytes = [...store(reg(7),reg(0),true),...ea(7,1),SET,7];
      } else if (op === 0xc9) {
        bytes = [...ea(5,4),SET,4,...load(reg(5)),SET,5];
      } else if (op === 0x3c || (op === 0x08 && m === 0xc0)) {
        bytes = [...byteReg(0),SET,LEFT,...constant(op === 0x3c ? mem[pc] : 0),SET,RIGHT];
        pc++;
        result = op === 0x3c ? "cmp8" : "logic8";
      } else if (op >= 0x50 && op <= 0x57) {
        bytes = push(reg(op & 7));
      } else if (op >= 0x58 && op <= 0x5f && op !== 0x5c) {
        bytes = [...load(reg(4)),SET,op & 7,...ea(4,4),SET,4];
      } else if (op >= 0x40 && op <= 0x4f) {
        bytes = [GET,op & 7,SET,LEFT,...constant(1),SET,RIGHT,
          GET,LEFT,GET,RIGHT,op < 0x48 ? ADD : SUB,SET,op & 7];
        // DEC preserves CF, so only its zero test is usable here.
        result = op >= 0x48 ? "dec" : "inc";
      } else if (op >= 0xb8 && op <= 0xbf) {
        bytes = [...constant(view.getInt32(pc,true)),SET,op & 7];
        pc += 4;
      } else if (op >= 0xb0 && op <= 0xb7) {
        bytes = put8(op & 7,constant(mem[pc++]));
      } else if (blockOnly && (op === 0x6a || op === 0x68)) {
        bytes = push(constant(op === 0x6a ? view.getInt8(pc++) : view.getInt32(pc,true)));
        if (op === 0x68) pc+=4;
      } else if (blockOnly && op === 0x0f && m >= 0xc8 && m <= 0xcf) {
        pc++;
        const dst=m&7;
        bytes=[GET,dst,...constant(24),0x74,GET,dst,...constant(24),0x76,OR,
          GET,dst,...constant(8),0x74,...constant(0xff0000),AND,OR,
          GET,dst,...constant(8),0x76,...constant(0xff00),AND,OR,SET,dst];
      } else if (blockOnly && op === 0xc1 && m >= 192 && r === 1) {
        pc++;
        const count=mem[pc++]&31;
        bytes=count ? [GET,b,...constant(count),0x78,SET,b] : [];
        // ROR sets CF and OF, so require a subsequent full flag producer.
        if (count) result="mul";
      } else if (blockOnly && op === 0x0f && (m === 0x94 || m === 0x95) &&
                 mem[pc+1] >= 192 && (mem[pc+1]&0x38)===0 &&
                 (flags==="sub" || flags==="logic32")) {
        const dst=mem[pc+1]&7;
        pc+=2;
        bytes=put8(dst,[GET,LEFT,GET,RIGHT,m===0x94 ? 0x46 : 0x47]);
      } else if (blockOnly && op === 0x0f && m === 0xaf && mem[pc+1] >= 192) {
        const operand=mem[pc+1], dst=(operand>>3)&7;
        pc+=2;
        bytes=[GET,dst,GET,operand&7,0x6c,SET,dst];
        result="mul";
      } else if (op === 0x24) {
        bytes = [GET,0,...constant(mem[pc++] | -256),AND,SET,0];
      } else if (op === 0xd2 && m >= 0xe8 && m <= 0xeb) {
        pc++;
        bytes = putByte(b,[GET,b,...constant(255),AND,GET,1,0x76]);
      } else if (op === 0xf3 && m === 0xaa) {
        pc++;
        // Speculate on a single STOSB. Longer fills use the bulk interpreter.
        bytes = [GET,1,...constant(1),0x47,...TRAP_IF,...store(reg(7),reg(0),true),
          ...ea(7,1),SET,7,...constant(0),SET,1];
      } else if (op === 0x0f && m === 0xb6 && mem[pc+1] < 128 &&
                 (mem[pc+1] & 7) !== 4 && (mem[pc+1] & 0xc7) !== 5) {
        const mod = mem[pc+1];
        pc += 2;
        const offset = mod >= 64 ? view.getInt8(pc++) : 0;
        bytes = [...load(ea(mod & 7,offset),true),SET,(mod >> 3) & 7];
      } else {
        pc++;
        let address = null;
        if (m < 192) {
          if (m < 64 && b === 5) {
            address = constant(view.getUint32(pc,true));
            pc += 4;
          } else if (b === 4) {
            const sib = mem[pc++], index = (sib >> 3) & 7;
            const base = sib & 7;
            if (m < 64 && base === 5) {
              address = constant(view.getInt32(pc,true));
              pc+=4;
            } else address = reg(base);
            if (index !== 4) address.push(GET,index,...constant(sib >> 6),0x74,ADD);
          } else address = reg(b);
          if (m >= 128) {
            address.push(...constant(view.getInt32(pc,true)),ADD);
            pc+=4;
          } else if (m >= 64) address.push(...constant(view.getInt8(pc++)),ADD);
        }
        const src = address ? load(address) : reg(b);
        const write = value => address ? store(address,value) : [...value,SET,b];
        if (vector) {
          const dst = lane(r);
          const source = address ? src : reg(lane(b));
          if (vector === 0x28 && !address) {
            bytes = [];
            for (let j=0;j<4;j++) bytes.push(GET,lane(b)+j,SET,dst+j);
          } else if (vector === 0x7e) {
            bytes = write(reg(dst));
          } else if (vector === 0x2e) {
            // UCOMISS / JA exits before any integer flag changes.
            if (ops.some(ins => ins.changesFlags || ins.branch)) return null;
            bytes = [GET,dst,0xbe,...source,0xbe,0x5e,SET,TEMP,...constant(0),SET,CF];
            result = "ucomiss";
          } else {
            const alu = {0x58:0x92,0x59:0x94,0x5c:0x93,0x5e:0x95}[vector];
            if (!alu) return null;
            bytes = [GET,dst,0xbe,...source,0xbe,alu,0xbc,SET,dst,
              GET,dst,0xbe,GET,dst,0xbe,0x5c,...TRAP_IF]; // defer NaN payloads to JS
          }
        } else if (op === 0x8d && address) bytes = [...address,SET,r];
        else if (op === 0x8b) bytes = [...src,SET,r];
        else if (op === 0x89) bytes = write(reg(r));
        else if (!blockOnly && (op === 0x02 || (op === 0x10 && !address))) {
          const dst = op === 0x02 ? r : b;
          const rhs = op === 0x02 ? (address ? load(address,true) : byteReg(b)) : byteReg(r);
          if (op === 0x10 && !trackCarry) return null;
          if (op === 0x02 && dst < 4) lowAdd = {dst,rhs};
          bytes = [...byteReg(dst),...rhs,ADD];
          if (op === 0x10) bytes.push(GET,CF,...constant(2),0x46,...TRAP_IF,GET,CF,ADD);
          bytes.push(SET,TEMP,...put8(dst,reg(TEMP)),GET,TEMP,...constant(8),0x76,SET,CF);
        }
        else if (op === 0x8a && address && r < 4) bytes = putByte(r,load(address,true));
        else if (op === 0x8a && address) {
          bytes = [GET,r & 3,...constant(~0xff00),AND,...load(address,true),...constant(8),0x74,OR,SET,r & 3];
        } else if (op === 0x88 && address) bytes = store(address,byteReg(r),true);
        else if (op === 0x88 && b < 4) bytes = putByte(b,byteReg(r));
        else if (op === 0xc6 && address && r === 0) bytes = store(address,constant(mem[pc++]),true);
        else if (op === 0xc7 && r === 0) {
          bytes = write(constant(view.getInt32(pc,true)));
          pc+=4;
        }
        else if (op === 0xff && address && r === 6) bytes = push(src);
        else if (op === 0xff && address && r === 0) {
          bytes = [...src,SET,LEFT,...constant(1),SET,RIGHT,...write([GET,LEFT,GET,RIGHT,ADD])];
          result = "inc";
        }
        else if (op === 0xd1 && r === 5) bytes = write([...src,...constant(1),0x76]);
        else if (op === 0x83 && r === 4) {
          bytes = [...src,...constant(view.getInt8(pc++)),AND,SET,LEFT,...constant(0),SET,RIGHT,
            ...write(reg(LEFT))];
          result = "logic32";
        } else if (op === 0x38 && address) {
          bytes = [...load(address,true),SET,LEFT,...byteReg(r),SET,RIGHT];
          result = "cmp8";
        } else if (op === 0xff && address && r === 1) {
          bytes = [...src,SET,LEFT,...constant(1),SET,RIGHT,...write([GET,LEFT,GET,RIGHT,SUB])];
          result = "dec";
        } else if (op === 0x80 && r === 7) {
          bytes = [...(address ? load(address,true) : byteReg(b)),SET,LEFT,...constant(mem[pc++]),SET,RIGHT];
          result = "cmp8";
        } else if (!blockOnly && op === 0x80 && !address && r === 2 && trackCarry) {
          bytes = [GET,CF,...constant(2),0x46,...TRAP_IF,...byteReg(b),...constant(mem[pc++]),ADD,
            GET,CF,ADD,SET,TEMP,...put8(b,reg(TEMP)),GET,TEMP,...constant(8),0x76,SET,CF];
        } else if (op === 0x01 || op === 0x03 || op === 0x2b || (op === 0x83 && r === 0)) {
          const reverse = op === 0x03 || op === 0x2b;
          const rhs = op === 0x83 ? constant(view.getInt8(pc++)) : reverse ? src : reg(r);
          const value = [GET,LEFT,GET,RIGHT,op === 0x2b ? SUB : ADD];
          bytes = [...(reverse ? reg(r) : src),SET,LEFT,...rhs,SET,RIGHT,
            ...(reverse ? [...value,SET,r] : write(value))];
          result = op === 0x2b ? "sub" : "add";
        } else if ([0x31,0x21,0x09].includes(op) || (blockOnly && op === 0x85)) {
          bytes = [...src,GET,r,op === 0x31 ? XOR : op === 0x09 ? OR : AND,SET,LEFT,
            ...constant(0),SET,RIGHT,...(op===0x85 ? [] : write(reg(LEFT)))];
          result = "logic32";
        } else if (op === 0x28 && !address) {
          bytes = [...byteReg(b),SET,LEFT,...byteReg(r),SET,RIGHT,...put8(b,[GET,LEFT,GET,RIGHT,SUB])];
          result = "cmp8";
        } else if (blockOnly && (op === 0x69 || op === 0x6b)) {
          // The low product is independent of signedness. Only compile
          // when a later instruction overwrites both CF and OF.
          const immediate = op === 0x69 ? view.getInt32(pc,true) : view.getInt8(pc);
          pc += op === 0x69 ? 4 : 1;
          bytes = [...src,...constant(immediate),0x6c,SET,r];
          result = "mul";
        } else if (blockOnly && op === 0xf7 && r === 4) {
          // Unsigned MUL. Require a later flag-writing operation before exit.
          bytes = [...src,SET,TEMP,GET,0,0xad,GET,TEMP,0xad,0x7e,0x42,32,0x88,0xa7,SET,2,
            GET,0,GET,TEMP,0x6c,SET,0];
          result = "mul";
        } else if (op === 0xf7 && r === 6) {
          // DIV r/m32. A nonzero high half needs the full 64-bit path.
          // Zero divisors trap and roll back like an out-of-range load.
          bytes = [GET,2,...TRAP_IF,...src,SET,TEMP,GET,0,GET,TEMP,0x70,SET,2,
            GET,0,GET,TEMP,0x6e,SET,0];
        } else if (op === 0x80 && r === 5 && !address && b < 4) {
          bytes = [GET,b,SET,LEFT,...constant(mem[pc++]),SET,RIGHT,...putByte(b,[GET,LEFT,GET,RIGHT,SUB])];
          result = "sub8";
        } else if (op === 0x81 && r === 7) {
          bytes = [...src,SET,LEFT,...constant(view.getInt32(pc,true)),SET,RIGHT];
          pc+=4;
          result = "sub";
        } else if (op === 0x39 || op === 0x3b || op === 0x29 || (op === 0x83 && (r === 5 || r === 7))) {
          const left = op === 0x3b ? reg(r) : src;
          const right = op === 0x83 ? constant(view.getInt8(pc++)) : op === 0x3b ? src : reg(r);
          bytes = [...left,SET,LEFT,...right,SET,RIGHT];
          if (op === 0x29 || (op === 0x83 && r === 5)) bytes.push(...write([GET,LEFT,GET,RIGHT,SUB]));
          result = "sub";
        } else return null;
      }
      if (pc > mem.length || (!inline && pc > end && addr !== end)) return null;
      if (blockOnly) {
        // A straight-line block can end after any instruction. Preserve
        // live flags through moves and rebuild them from the last ALU op.
        if ([0xd2,0x24,0xf3].includes(op) || (op === 0xd1 && result !== "shift32")) return null;
        if (finalFlags === "mul" && ["inc","dec","inc8","dec8"].includes(result)) return null;
        if (result) finalFlags = result;
        if (result === "sub8") return null;
      }
      if (counted && addr !== end) {
        // Only accept paths ending with a word ALU operation, optionally
        // followed by ROL. Keep its dynamic type across forward branches.
        if (result) bytes.push(...constant(result === "add16" ? 1 : result === "sub16" ? 2 : 0),SET,TAG);
        else if (!branch && ![0x89,0x8b,0x88,0x8a,0xc6].includes(op) && !(op === 0xc1 && !wordSize && r === 0)) return null;
      }
      if (blockOnly && ["add","sub","inc","dec","inc8","dec8","cmp8"].includes(result)) {
        const alu = ["add","inc","inc8"].includes(result) ? ADD : SUB;
        // Logical operations and shifts preserve the preceding AF in the
        // interpreter. Track it separately from the last flag operands.
        bytes.push(GET,LEFT,GET,RIGHT,alu,GET,LEFT,XOR,GET,RIGHT,XOR,
          ...constant(4),0x76,...constant(1),AND,SET,TAG);
      }
      if (result === "add") bytes.push(GET,LEFT,GET,RIGHT,ADD,GET,LEFT,0x49,SET,CF);
      if (result === "logic32") bytes.push(...constant(0),SET,CF);
      if (["sub","cmp8","logic8"].includes(result)) bytes.push(GET,LEFT,GET,RIGHT,0x49,SET,CF);
      if (!blockOnly && ((!wordSize && [0x24,0xd2,0xd1,0xf7].includes(op)) ||
          result === "sub8")) {
        trackCarry = false;
      }
      codeStart = Math.min(codeStart,addr);
      codeEnd = Math.max(codeEnd,pc);
      if (flags === "ucomiss" && !floatExit) return null;
      ops.push({addr,bytes,jump,exit,pause,inline,branch,repeat,lowAdd,changesFlags:!!result ||
        [0x24,0xc1,0xd1,0xd2,0xd3,0xf7,0xf8,0xf9,0x02,0x10,0x80].includes(op)});
      if (result || !(wordSize && op >= 0x91 && op <= 0x97)) flags = result;
      if (next !== null) pc = next;
    }
    if (pc !== after || (!blockOnly && !topTest && !finalFlags) || (["dec","inc8","dec8"].includes(finalFlags) && !trackCarry)) return null;
    if (finalFlags === "mul") return null;
    if (floatExit && (finalFlags !== "sub" || innerStart !== null || targets.size || exits.length !== 1)) return null;
    if (codeEnd - codeStart > 8192) return null;
    const sites = ops.map(ins => ins.addr);
    if (blockOnly && !sameInstructions(sites,entries)) return null;
    const code = mem.slice(codeStart, codeEnd);
    const labels = Array.from(targets).sort((a,b) => a-b);
    for (const to of labels) if (!ops.some(ins => !ins.inline && ins.addr === to && !ins.branch)) return null;
    // ADD low, src / ADC high, reg8 forms a word sum. Only CF is live
    // after ADC in accepted loops. Keep both instruction sites and costs.
    for (let i=1;i<ops.length;i++) {
      const prev = ops[i-1], ins = ops[i];
      if (!prev.lowAdd || ins.inline || prev.inline || ins.addr === innerStart ||
          targets.has(ins.addr) || mem[ins.addr] !== 0x10) continue;
      const {dst,rhs} = prev.lowAdd;
      const mod = mem[ins.addr+1], src = (mod >> 3) & 7;
      if ((mod & 0xc7) !== 0xc4+dst || src === dst) continue;
      prev.bytes = [...word(dst),...rhs,ADD,...byteReg(src),...constant(8),0x74,ADD,SET,TEMP,
        ...putWord(dst,reg(TEMP)),GET,TEMP,...constant(16),0x76,SET,CF];
      ins.bytes = [];
    }
    const body = [...constant(2),SET,CF];
    if (!blockOnly) body.push(0x02,0x40,0x03,0x40);
    if (counted) body.push(...constant(0),SET,TAG);
    if (blockOnly) body.push(...constant(2),SET,TAG); // leave input AF unchanged
    if (innerStart !== null) {
      // One nested header may have several incoming back edges. Forward
      // branches must stay inside it. Each taken edge consumes one unit
      // from the same conservative budget as a complete outer iteration.
      if (!trackCarry || !ops.some(ins => !ins.inline && ins.addr === innerStart) ||
          ops.some(ins => ins.exit || (ins.addr < innerStart && ins.jump !== null))) return null;
      // Remember the budget at the outer header. When the inner trip count
      // is stable, leave at a complete iteration instead of resuming in JS
      // midway through the next one. Inner guards still handle longer trips.
      body.push(GET,LIMIT,SET,TAG);
    } else for (const to of labels) body.push(0x02,0x40);
    let depth = 0;
    for (const ins of ops) {
      if (!ins.inline && ins.addr === innerStart) {
        body.push(0x03,0x40);
        for (const to of labels) body.push(0x02,0x40);
      }
      if (!ins.inline && labels[depth] === ins.addr) {
        body.push(0x0b);
        depth++;
      }
      if (!blockOnly) body.push(...ea(COUNT,1),SET,COUNT);
      body.push(...ins.bytes);
      if (ins.repeat) {
        const nesting = labels.length-depth;
        body.push(0x04,0x40,...ea(LIMIT,-1),SET,LIMIT,GET,LIMIT,0x0d,nesting+1,
          ...constant(ins.repeat),SET,AGAIN,0x0c,nesting+3,0x0b);
      }
      if (ins.exit) {
        const leave = [0x0c,labels.length-depth+2,0x0b];
        body.push(0x04,0x40,...constant(ins.exit),SET,AGAIN);
        if (!topTest) body.push(...ea(LIMIT,-1),SET,LIMIT);
        body.push(...leave);
        if (ins.pause) body.push(GET,LIMIT,0x45,0x04,0x40,...constant(ins.pause),SET,AGAIN,...leave);
      }
      if (ins.jump !== null) body.push(ins.branch ? 0x0d : 0x0c,labels.indexOf(ins.jump)-depth);
    }
    if (innerStart !== null) body.push(0x0b);
    if (blockOnly) {
      body.push(...constant(ops.length),SET,COUNT);
    } else {
      body.push(...ea(LIMIT,-1),SET,LIMIT);
      if (topTest) body.push(0x0c,0,0x0b);
      else if (innerStart !== null) body.push(GET,LIMIT,GET,TAG,GET,LIMIT,SUB,0x4f,GET,AGAIN,AND,0x0d,0,0x0b);
      else body.push(GET,LIMIT,...constant(0),0x47,GET,AGAIN,AND,0x0d,0,0x0b);
      body.push(0x0b);
    }
    for (let i=0;i<COUNT;i++) body.push(GET,i);
    // The low pairs encode CF and AF, with 2 meaning "unchanged".
    body.push(GET,COUNT,...constant(4),0x74,GET,CF,OR,
      ...(blockOnly ? [GET,TAG,...constant(2),0x74] : constant(8)),OR);

    return remember({
      module:compileModule(body,[3,3],scalarSse),scalarSse,memorySize:mem.length,start,end,after,codeStart,codeEnd,code,
      sites,exits,finalFlags,stores,headerCost,usesES,blockOnly,nested:innerStart !== null
    }, emu, helpers);
  }

  function bindInteger(plan, emu, helpers, memory) {
    const {start,end,after,codeStart,codeEnd,code,sites,exits,finalFlags,stores,headerCost,usesES,blockOnly} = plan;
    const {mem,view} = emu.cpu;
    // Registers stay in WASM locals. Journal guest writes so a failed guard
    // can restart at the original EIP without exposing partial execution.
    const capacity = blockOnly ? stores : stores ? 2048 : 0;
    const batch = Math.min(plan.nested ? 2048 : 128, stores ? Math.floor(capacity / stores) : Infinity);
    const addresses = new Uint32Array(capacity), old = new Uint32Array(capacity), sizes = new Uint8Array(capacity);
    const bailout = {};
    let used = 0, retryAfter = 0;
    function write(addr,value,size) {
      addr >>>= 0;
      if (used === old.length || addr + size > mem.length ||
          (addr < codeEnd && addr + size > codeStart)) throw bailout;
      addresses[used] = addr;
      sizes[used] = size;
      old[used++] = size === 1 ? mem[addr] : view.getUint32(addr,true);
      if (size === 1) mem[addr] = value;
      else view.setUint32(addr,value,true);
    }
    const run = new WebAssembly.Instance(plan.module, {"": {
      m:memory, 0:(a,v) => write(a,v,1), 1:(a,v) => write(a,v,4)
    }}).exports.run;
    return function execute(budget) {
      const regs = emu.cpu.regs;
      const limit = blockOnly ? 1 :
        Math.min(batch, Math.floor((budget-headerCost) / sites.length));
      if ((blockOnly ? budget < sites.length : limit < 2) ||
          emu.cpu.mem !== mem || (regs[9] & 0x400) || (usesES && emu.segES)) return 0;
      if (retryAfter > 0) {
        retryAfter--;
        return 0;
      }
      for (let i=0;i<code.length;i++) if (mem[codeStart+i] !== code[i]) return 0;
      for (const addr of sites) {
        if (emu.syscallSiteSet.has(addr) || emu.hostCallStubs?.has(addr)) return 0;
      }
      used = 0;
      let out;
      try {
        if (plan.scalarSse) {
          out = run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],limit,...emu.cpu.xmm);
          for (let i=0;i<32;i++) emu.cpu.xmm[i] = out[13+i];
        } else out = run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],limit);
      } catch (error) {
        while (used) {
          used--;
          if (sizes[used] === 1) mem[addresses[used]] = old[used];
          else view.setUint32(addresses[used],old[used],true);
        }
        // A refill or an unusual branch can be transient. Give the
        // interpreter time to handle it before attempting another batch.
        retryAfter = 64;
        if (error !== bailout && !(error instanceof WebAssembly.RuntimeError)) throw error;
        return 0;
      }
      for (let i=0;i<8;i++) regs[i] = out[i];
      const exit = exits[out[AGAIN]-2];
      const kind = exit ? exit.flags : finalFlags;
      const carry = out[COUNT] & 3;
      const cf = carry === 2 ? regs[9] & 1 : carry;
      const left = out[LEFT], right = out[RIGHT];
      if (kind === "ucomiss") {
        // Taken JA means greater. UCOMISS clears all six arithmetic flags.
        regs[9] &= ~0x8d5;
      } else if (kind === "wordLoop" || kind === "add16" || kind === "sub16") {
        const rhs = right & 65535;
        regs[9] = kind === "add16" || (right & 0x10000)
          ? helpers.updateAddFlagsJs(regs[9],left,rhs,left+rhs,16)
          : helpers.updateSubFlagsJs(regs[9],left,rhs,left-rhs,16);
        if (right & 0x40000) regs[9] = (regs[9] & ~0x801) | cf;
      } else if (kind === "shift32") {
        const mode = right >>> 5, count = right & 31;
        const value = mode === 4 ? left << count : mode === 5 ? left >>> count : left >> count;
        const of = count === 1 && (mode === 4 ? ((value >>> 31) ^ cf) : mode === 5 && (left >>> 31));
        regs[9] = helpers.updateLogicFlags32Js(regs[9],value) | cf | (of ? 0x800 : 0);
      } else if (kind === "inc8") regs[9] = helpers.updateAddFlags8Js(regs[9],left,right,left+right);
      else if (kind === "dec8") regs[9] = helpers.updateSubFlags8Js(regs[9],left,right,left-right);
      else if (kind === "logic8") regs[9] = helpers.updateLogicFlags8Js(regs[9],left);
      else if (kind === "logic32") regs[9] = helpers.updateLogicFlags32Js(regs[9],left);
      else if (kind === "add" || kind === "inc") regs[9] = helpers.updateAddFlags32Js(regs[9],left,right,left+right);
      else if (kind === "cmp8") regs[9] = helpers.updateSubFlags8Js(regs[9],left,right,left-right);
      else if (kind) regs[9] = helpers.updateSubFlags32Js(regs[9],left,right,left-right);
      if (kind === "dec" || kind === "inc" || kind === "inc8" || kind === "dec8") regs[9] = (regs[9] & ~1) | cf;
      const af = (out[COUNT] >>> 2) & 3;
      if (af !== 2) regs[9] = (regs[9] & ~0x10) | (af << 4);
      regs[8] = exit ? exit.to : out[AGAIN] ? start : after;
      for (let i=0;i<used;) {
        const first = addresses[i];
        let end = first + sizes[i++];
        while (i<used && addresses[i] === end) end += sizes[i++];
        emu.invalidateBasicBlocksForWrite(first,end-first);
      }
      emu.lastEip = blockOnly ? sites[sites.length-1] : exit ? exit.addr : end;
      if (blockOnly) emu.wasmBlockRuns++;
      else emu.wasmLoopIterations += limit-out[LIMIT];
      return out[COUNT] >>> 4;
    };
  }
  // Integer hot-region IR. Decoding/operand widths are independent of
  // lowering and of the program that produced the hot addresses.
  const hotAlu=["add","or",null,null,"and","sub","xor","cmp"];
  const hotMask=(width)=>width===4 ? -1 : (1<<(width*8))-1;
  function decodeHotInteger(mem,view,at) {
    let pc=at;
    const take=()=>{
      if(pc>=mem.length) throw RangeError("truncated x86 instruction");
      return mem[pc++];
    };
    const number=(bytes,signed=false)=>{
      if(pc+bytes>mem.length) throw RangeError("truncated x86 immediate");
      const value=bytes===1 ? (signed ? view.getInt8(pc) : mem[pc]) :
        bytes===2 ? (signed ? view.getInt16(pc,true) : view.getUint16(pc,true)) : view.getInt32(pc,true);
      pc+=bytes;
      return value;
    };
    const reg=(index)=>({reg:index});
    const imm=(value)=>({value});
    const modrm=()=>{
      const mod=take(), kind=mod>>>6, r=(mod>>>3)&7, rm=mod&7;
      if(kind===3) return {r,rm:reg(rm)};
      let base=rm,index=-1,scale=0,disp=0;
      if(rm===4) {
        const sib=take();
        base=sib&7;
        index=(sib>>>3)&7;
        if(index===4) index=-1;
        scale=sib>>>6;
      }
      if(kind===0 && base===5) {base=-1;disp=number(4);}
      if(kind===1) disp=number(1,true);
      if(kind===2) disp=number(4);
      return {r,rm:{address:{base,index,scale,disp}}};
    };
    try {
      let opcode=take(),width=4;
      if(opcode===0x66) {width=2;opcode=take();}
      const emit=(kind,dst=null,src=null,extra={})=>({at,next:pc,width,kind,dst,src,...extra});
      if(opcode===0x90) return emit("nop");
      if(opcode>=0xb0&&opcode<=0xbf) {
        if(opcode<0xb8) width=1;
        return emit("mov",reg(opcode&7),imm(number(width)));
      }
      if(opcode>=0x40&&opcode<=0x4f) return emit(opcode<0x48?"inc":"dec",reg(opcode&7),imm(1));
      if(opcode>=0x88&&opcode<=0x8b) {
        if(!(opcode&1)) width=1;
        const {r,rm}=modrm();
        return opcode&2 ? emit("mov",reg(r),rm) : emit("mov",rm,reg(r));
      }
      if(opcode===0x8d) {
        const {r,rm}=modrm();
        return rm.address ? emit("lea",reg(r),rm) : null;
      }
      if(opcode>=0xa0&&opcode<=0xa3) {
        if(!(opcode&1)) width=1;
        const ptr={address:{base:-1,index:-1,scale:0,disp:number(4)}};
        return opcode&2 ? emit("mov",ptr,reg(0)) : emit("mov",reg(0),ptr);
      }
      if(opcode===0xc6||opcode===0xc7) {
        if(opcode===0xc6) width=1;
        const {r,rm}=modrm();
        return r===0 ? emit("mov",rm,imm(number(width))) : null;
      }
      if(opcode===0x84||opcode===0x85) {
        if(opcode===0x84) width=1;
        const {r,rm}=modrm();
        return emit("test",rm,reg(r));
      }
      if(opcode===0xa8||opcode===0xa9) {
        if(opcode===0xa8) width=1;
        return emit("test",reg(0),imm(number(width)));
      }
      if([0xc0,0xc1,0xd0,0xd1].includes(opcode)) {
        if(!(opcode&1)) width=1;
        const {r,rm}=modrm();
        const kind={4:"shl",5:"shr",7:"sar"}[r],count=opcode>=0xd0 ? 1 : take()&31;
        return kind && count>0 && count<width*8 ? emit(kind,rm,imm(count),{count}) : null;
      }
      if([0x80,0x81,0x83,0xfe,0xff].includes(opcode)) {
        if(opcode===0x80||opcode===0xfe) width=1;
        const {r,rm}=modrm();
        if(opcode===0xfe||opcode===0xff) return r<2 ? emit(r===0?"inc":"dec",rm,imm(1)) : null;
        const value=number(opcode===0x83 ? 1 : width,opcode===0x83);
        const kind=hotAlu[r] || (value===0 ? (r===2 ? "adc0" : r===3 ? "sbb0" : null) : null);
        return kind ? emit(kind,rm,imm(value)) : null;
      }
      if(opcode<0x40 && (opcode&7)<=5) {
        const kind=hotAlu[opcode>>>3];
        if(!kind) return null;
        if(!(opcode&1)) width=1;
        if(opcode&4) return emit(kind,reg(0),imm(number(width)));
        const {r,rm}=modrm();
        return opcode&2 ? emit(kind,reg(r),rm) : emit(kind,rm,reg(r));
      }
      function jump(cc,bytes) {
        const rel=number(bytes,true);
        return emit("jump",null,null,{cc,target:(pc+rel)>>>0});
      }
      // A word operand override on a near jump changes the target width.
      if(width===4 && opcode>=0x70&&opcode<=0x7f) return jump(opcode&15,1);
      if(width===4 && (opcode===0xeb||opcode===0xe9)) return jump(-1,opcode===0xeb ? 1 : 4);
      if(opcode===0x0f) {
        const op2=take();
        if(width===4 && op2>=0x80&&op2<=0x8f) return jump(op2&15,4);
        if([0xb6,0xb7,0xbe,0xbf].includes(op2)) {
          const {r,rm}=modrm(),sourceWidth=(op2&1)+1;
          // A word-to-word sign/zero extension has no useful lowering here.
          if(width===2 && sourceWidth===2) return null;
          return emit("extend",reg(r),rm,{sourceWidth,signed:op2>=0xbe});
        }
      }
      return null;
    } catch (error) {
      if(error instanceof RangeError) return null;
      throw error;
    }
  }

  const hotNoFlags=new Set(["nop","mov","extend","lea","jump"]);
  const hotNoWrite=new Set(["cmp","test"]);
  const hotLogic=new Set(["and","or","xor","test"]);
  const hotShift=new Set(["shl","shr","sar"]);
  const hotCarry=new Set(["adc0","sbb0"]);
  const hotArith=0x8d5;
  const hotFlagReads=[0x800,0x800,1,1,0x40,0x40,0x41,0x41,0x80,0x80,4,4,0x880,0x880,0x8c0,0x8c0];
  const hotFlagsWritten=op=>hotNoFlags.has(op) ? 0 : (hotLogic.has(op) || hotShift.has(op)) ? hotArith&~0x10 :
    op==="inc" || op==="dec" ? hotArith&~1 : hotArith;
  const hotOperators={add:ADD,sub:SUB,inc:ADD,dec:SUB,cmp:SUB,and:AND,or:OR,xor:XOR,test:AND,
    shl:0x74,shr:0x76,sar:0x75,adc0:ADD,sbb0:SUB};
  const H_FLAGS=8,H_LIMIT=9,H_A=10,H_B=11,H_R=12,H_PC=13,H_COUNT=14,H_LAST=15,H_TRIPS=16;
  function hotFlags(op,width,needed,count) {
    if(!needed) return [];
    const sign=width*8-1;
    const bit=(r,k)=>[GET,r,...constant(k),0x76,...constant(1),AND];
    const parts=[[GET,H_FLAGS,...constant(~needed),AND]];
    const signResult=bit(H_R,sign);
    if(needed&0x80) parts.push([...signResult,...constant(7),0x74]);
    if(needed&0x40) parts.push([GET,H_R,0x45,...constant(6),0x74]);
    if(needed&4) parts.push([GET,H_R,...constant(255),AND,0x69,...constant(1),AND,0x45,...constant(2),0x74]);
    if(hotShift.has(op)) {
      const carry=bit(H_A,op==="shl" ? width*8-count : count-1);
      if(needed&1) parts.push(carry);
      if((needed&0x800) && count===1 && op!=="sar") parts.push([
        ...(op==="shl" ? [...signResult,...carry,XOR] : bit(H_A,sign)),...constant(11),0x74
      ]);
    } else if(!hotLogic.has(op)) {
      const subtract=op==="sub"||op==="cmp"||op==="dec"||op==="sbb0";
      if(needed&1) parts.push(subtract ? [GET,H_A,GET,H_B,0x49] : [GET,H_R,GET,H_A,0x49]);
      if(needed&0x10) parts.push([GET,H_A,GET,H_B,XOR,GET,H_R,XOR,...constant(0x10),AND]);
      if(needed&0x800) parts.push([GET,H_A,GET,H_B,XOR,...(subtract?[]:[...constant(-1),XOR]),
        GET,H_A,GET,H_R,XOR,AND,...constant(sign),0x76,...constant(1),AND,...constant(11),0x74]);
    }
    return [...parts[0],...parts.slice(1).flatMap(p=>[...p,OR]),SET,H_FLAGS];
  }

  function hotCondition(cc) {
    if(cc<0) return constant(1);
    const flag=(mask)=>[GET,H_FLAGS,...constant(mask),AND];
    const unequalSign=[GET,H_FLAGS,GET,H_FLAGS,...constant(4),0x76,XOR,...constant(0x80),AND,0x45,0x45];
    const cond=[flag(0x800),flag(1),flag(0x40),flag(0x41),flag(0x80),flag(4),unequalSign,
      [...unequalSign,...flag(0x40),OR]][cc>>>1];
    return cc&1 ? [...cond,0x45] : cond;
  }

  function buildHotModule(ops,start,loop) {
    const body=[0x02,0x40,0x03,0x40]; // exit block and budgeted loop
    const emit=(...bytes)=>body.push(...bytes);
    const starts=new Set(ops.map(op=>op.at));
    const forward=[...new Set(ops.filter(op=>op.kind==="jump" && op.target>op.at &&
      starts.has(op.target)).map(op=>op.target))].sort((a,b)=>a-b);
    // Forward joins are nested blocks, one per target, closed from the
    // earliest target onward. Other direct edges leave with an exact PC.
    for(const target of forward) emit(0x02,0x40);
    let joined=0;
    const narrow=(value,width)=>width===4 ? value : [...value,...constant(hotMask(width)),AND];
    const addr=({base,index,scale,disp})=>[...(base<0 ? constant(disp) :
      [...constant(disp),GET,base,ADD]),...(index<0 ? [] : [GET,index,...constant(scale),0x74,ADD])];
    const shift=(reg,width)=>width===1 && reg>=4 ? 8 : 0;
    const read=(op,width)=>{
      if(op.value!==undefined) return constant(op.value&hotMask(width));
      if(op.address) return [...addr(op.address),width===1 ? 0x2d : width===2 ? 0x2f : 0x28,0,0];
      const n=shift(op.reg,width);
      return narrow([GET,width===1 ? op.reg&3 : op.reg,...(n ? [...constant(n),0x76] : [])],width);
    };
    function put(op,width,value) {
      if(op.address) return [...addr(op.address),...constant(width),...value,CALL,0];
      if(width===4) return [...value,SET,op.reg];
      const n=shift(op.reg,width), r=width===1 ? op.reg&3 : op.reg;
      return [GET,r,...constant(~(hotMask(width)<<n)),AND,...narrow(value,width),
        ...(n ? [...constant(n),0x74] : []),OR,SET,r];
    }
    // A full x86 flag word is live at every exit; flags overwritten in
    // the same straight-line segment need not be materialized.
    const live=new Uint32Array(ops.length);
    let needed=hotArith;
    for(let i=ops.length-1;i>=0;i--){
      const op=ops[i], written=hotFlagsWritten(op.kind);
      if(op.kind==="jump") needed=hotArith|(hotFlagReads[op.cc]||0);
      live[i]=written&needed;
      needed&=~written;
      if(hotCarry.has(op.kind)) needed|=1;
    }
    for(let i=0;i<ops.length;i++) {
      const op=ops[i],{kind,dst,src,width}=op;
      if(forward[joined]===op.at) {emit(0x0b);joined++;}
      emit(GET,H_COUNT,...constant(1),ADD,SET,H_COUNT,...constant(op.at-start),SET,H_LAST);
      if(kind==="jump") {
        if(loop && i===ops.length-1) emit(GET,H_TRIPS,...constant(1),ADD,SET,H_TRIPS);
        const join=op.target>op.at ? forward.indexOf(op.target,joined) : -1;
        const remaining=forward.length-joined;
        emit(...hotCondition(op.cc),0x04,0x40);
        if(join>=0) emit(0x0c,join-joined+1);
        else {
          emit(...constant(op.target-start),SET,H_PC);
          if(loop && op.target===start) {
            emit(GET,H_LIMIT,...constant(1),SUB,0x22,H_LIMIT,0x0d,remaining+1);
          }
          emit(0x0c,remaining+2); // return at a precise branch target
        }
        emit(0x0b);
      } else if(kind==="mov") emit(...put(dst,width,read(src,width)));
      else if(kind==="lea") emit(...put(dst,width,addr(src.address)));
      else if(kind==="extend") {
        emit(...put(dst,width,[...read(src,op.sourceWidth),
          ...(op.signed ? [op.sourceWidth===1 ? 0xc0 : 0xc1] : [])]));
      } else if(kind!=="nop") {
        const right=hotCarry.has(kind) ? [GET,H_FLAGS,...constant(1),AND] : read(src,width);
        const sign=kind==="sar" && width!==4 ? [width===1 ? 0xc0 : 0xc1] : [];
        emit(...read(dst,width),SET,H_A,...right,SET,H_B,
          ...narrow([GET,H_A,...sign,GET,H_B,hotOperators[kind]],width),SET,H_R);
        if(!hotNoWrite.has(kind)) emit(...put(dst,width,[GET,H_R]));
        emit(...hotFlags(kind,width,live[i],op.count));
      }
    }
    emit(...constant(ops.at(-1).next-start),SET,H_PC,0x0b,0x0b);
    for(let i=0;i<=H_FLAGS;i++) emit(GET,i);
    emit(GET,H_PC,GET,H_COUNT,GET,H_LAST,GET,H_TRIPS,0x0b);
    const types=[2,...signature([I,I,I],[]),...signature(ints(10),ints(13))];
    const imports=[2,0,1,109,2,0,0,0,1,48,0,0]; // memory m and journal write 0
    const locals=[1,7,I,...body];
    return new WebAssembly.Module(new Uint8Array([
      0,97,115,109,1,0,0,0,
      1,...sized(types),2,...sized(imports),3,2,1,1,
      7,7,1,3,114,117,110,0,1,10,...sized([1,...sized(locals)])
    ]));
  }

  const hotModules=new Map();
  let hotEmptyMemory;
  function compileHotInteger(emu,start,end,entries=null,minBlockOps=3) {
    const {mem,view}=emu.cpu;
    let memory=memories.get(mem);
    if(start>=end || end-start>384) return null;
    const ops=[];
    let pc=start;
    if(entries) {
      for(const entry of entries.slice(0,40)) {
        if(entry.addr!==pc) break;
        const op=decodeHotInteger(mem,view,pc);
        if(!op || op.next!==entry.next || op.kind==="jump") break;
        ops.push(op);
        pc=op.next;
      }
      // The decoder cache stops before a terminator. Translate a direct
      // branch after a complete cached span, but not after a cut prefix.
      if(pc===end) {
        const branch=decodeHotInteger(mem,view,pc);
        if(branch?.kind==="jump") {ops.push(branch);pc=branch.next;}
      }
    } else {
      while(pc<=end && ops.length<40) {
        const op=decodeHotInteger(mem,view,pc);
        if(!op) return null;
        ops.push(op);
        pc=op.next;
      }
      if(ops.at(-1)?.at!==end || ops.at(-1)?.kind!=="jump" || ops.at(-1)?.target!==start) return null;
    }
    if(ops.length<(entries?minBlockOps:3)) return null;
    // Register-only code (including effective address arithmetic) needs
    // no guest-memory import, so it also works after non-WASM heap growth.
    if(!memory) {
      if(ops.some(op=>op.kind!=="lea" && (op.dst?.address || op.src?.address))) return null;
      if(!hotEmptyMemory) hotEmptyMemory=new WebAssembly.Memory({initial:0,maximum:0});
      memory=hotEmptyMemory;
    }
    const code=mem.slice(start,pc),sites=ops.map(op=>op.at);
    const key=(entries?"b":"l")+blockKey(code,0,code.length);
    let module=hotModules.get(key);
    if(!module) {
      module=buildHotModule(ops,start,!entries);
      if(hotModules.size>=256) hotModules.delete(hotModules.keys().next().value);
      hotModules.set(key,module);
    } else {
      hotModules.delete(key);
      hotModules.set(key,module);
      emu.wasmCacheHits++;
    }
    const capacity=ops.filter(op=>op.dst?.address && op.kind!=="lea" && !hotNoWrite.has(op.kind)).length*(entries?1:128);
    const journal=new Uint32Array(capacity*3),trap={};
    let used=0,cooldown=0;
    function write(addr,width,value) {
      addr>>>=0;
      if(addr+width>mem.length || (addr<pc && addr+width>start) || used===journal.length) throw trap;
      journal[used++]=addr;
      journal[used++]=width;
      journal[used++]=width===1 ? mem[addr] : width===2 ? view.getUint16(addr,true) : view.getUint32(addr,true);
      put(addr,width,value);
    }
    function put(addr,width,value) {
      if(width===1) mem[addr]=value;
      else if(width===2) view.setUint16(addr,value,true);
      else view.setUint32(addr,value,true);
    }
    const run=new WebAssembly.Instance(module,{"":{m:memory,0:write}}).exports.run;
    return function executeHotIR(budget) {
      const {regs}=emu.cpu;
      const limit=Math.min(entries?1:128,Math.floor(budget/ops.length));
      if(!limit || emu.cpu.mem!==mem || regs[8]!==start || emu.segOverride || emu.addrSizeOverride===16 ||
          emu.traceOpcodes || emu.traceRegs) return 0;
      if(cooldown) {cooldown--;return 0;}
      for(let i=0;i<code.length;i++) if(mem[start+i]!==code[i]) return 0;
      for(const site of sites) if(emu.syscallSiteSet.has(site)||emu.hostCallStubs?.has(site)) return 0;
      used=0;
      let out;
      try {
        out=run(regs[0],regs[1],regs[2],regs[3],regs[4],regs[5],regs[6],regs[7],regs[9],limit);
      } catch(error) {
        while(used) {
          used-=3;
          put(journal[used],journal[used+1],journal[used+2]);
        }
        if(error!==trap && !(error instanceof WebAssembly.RuntimeError)) throw error;
        cooldown=32;
        return 0;
      }
      for(let i=0;i<used;i+=3) emu.invalidateBasicBlocksForWrite(journal[i],journal[i+1]);
      for(let i=0;i<8;i++) regs[i]=out[i];
      regs[9]=out[8];
      regs[8]=(start+out[9])>>>0;
      emu.lastEip=(start+out[11])>>>0;
      emu.wasmIrInstructions+=out[10];
      if(entries) emu.wasmBlockRuns++;
      else emu.wasmLoopIterations+=out[12];
      return out[10];
    };
  }
  globalThis.KosEmu.emu.compileHotInteger = compileHotInteger;

  globalThis.KosEmu.emu.reuseWasmCode = reuse;
  globalThis.KosEmu.emu.compileIndexedFill = compileIndexedFill;
  globalThis.KosEmu.emu.compileIntegerLoop = compileIntegerLoop;
  globalThis.KosEmu.emu.compileWasmLoop = compile;
})();
