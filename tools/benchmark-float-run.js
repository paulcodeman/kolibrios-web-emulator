"use strict";
const path=require("node:path"),assert=require("node:assert/strict");
const {loadKosRuntime,readTargetImage}=require("./ui-harness");
const {Emulator,createHeadlessSurface}=loadKosRuntime();
const img=readTargetImage(path.join(__dirname,"..","temp_plasma.kex"));
const start=0x1850;
const cases={
 "scalar ADDSS/MULSS":[[0xf3,0x0f,0x58,0xc1],[0xf3,0x0f,0x59,0xc2]],
 "packed ADDPS/MULPS":[[0x0f,0x58,0xc1],[0x0f,0x59,0xc2]],
 "x87 reset+arithmetic":[[0xdb,0xe3],[0xd9,0xe8],[0xd9,0xe8],[0xd8,0xc9],[0xd8,0xc1]]
};
for(const [name,seq] of Object.entries(cases)){
 const e=new Emulator(createHeadlessSurface(64,64),()=>{}, {cpuBackend:"auto"});
 e.scheduleStep=()=>{};e.load(img);e.run();
 const {regs,xmmF}=e.cpu;
 xmmF.set([1,.25,-.5,2,.75,.0625,-.25,2,.5,.5,.5,.5]);
 const entries=[];let pc=start;
 for(let i=0;i<50;i++)for(const op of seq){e.cpu.mem.set(op,pc);entries.push({addr:pc,next:pc+op.length});pc+=op.length;}
 let sink=0;
 function work(count){
   for(let j=0;j<count;j++){
     regs[8]=start;
     let i=0;
     while(i<entries.length){
       const n=e.executeFloatRun(entries,i,entries.length);
       if(n){i+=n;continue;}
       assert(e.executeBasicInstruction(entries[i].addr));
       i++;
     }
     sink=(sink+e.cpu.fpu[0]+xmmF[0]+xmmF[3])|0;
   }
 }
 work(1000);
 const total=12000, t=[];
 for(let j=0;j<7;j++){
   const now=performance.now();work(total);t.push(performance.now()-now);
 }
 const median=t.toSorted((a,b)=>a-b)[3];
 console.log(name,median.toFixed(2)+"ms",total*entries.length,"instructions",sink,
   JSON.stringify({values:[...e.cpu.xmmF.slice(0,4)],top:e.cpu.fpuTop,fp:[...e.cpu.fpu]}));
 e.stop();
}
