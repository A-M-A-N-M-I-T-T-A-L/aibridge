// Debug the deepseek wasm exports + calling conventions.
// run: node scripts/debug-wasm.mjs
import fs from "node:fs/promises";

const bytes = new Uint8Array(await fs.readFile("assets/deepseek-pow.wasm"));
const module_ = await WebAssembly.compile(bytes);
const instance = await WebAssembly.instantiate(module_, { wbg: {} });
const e = instance.exports;
console.log("exports:", Object.keys(e).join(", "));

const challenge = "a".repeat(40);
const salt = "ab";
const expire = 1_760_000_000;
const prefix = `${salt}_${expire}_`;
const enc = new TextEncoder();
const cBytes = enc.encode(challenge);
const pBytes = enc.encode(prefix);

const alloc = e["__wbindgen_export_0"];
const addsp = e["__wbindgen_add_to_stack_pointer"];
const solve = e["wasm_solve"];
const memory = e.memory;
console.log("alloc type len перед:", alloc.length, "solve len:", solve.length);

for (const difficulty of [1, 4, 8, 16, 14400, 144000]) {
  const cP = alloc(cBytes.length, 1) >>> 0;
  const pP = alloc(pBytes.length, 1) >>> 0;
  new Uint8Array(memory.buffer, cP, cBytes.length).set(cBytes);
  new Uint8Array(memory.buffer, pP, pBytes.length).set(pBytes);
  const sp = addsp(-16);
  solve(sp, cP, cBytes.length, pP, pBytes.length, difficulty);
  const dv = new DataView(memory.buffer);
  const code = dv.getInt32(sp, true);
  const ans = dv.getFloat64(sp + 8, true);
  addsp(16);
  console.log(`difficulty=${difficulty} → code=${code} ans=${ans}`);
}

// also inspect alternate orderings
const cP = alloc(cBytes.length, 1) >>> 0;
const pP = alloc(pBytes.length, 1) >>> 0;
new Uint8Array(memory.buffer, cP, cBytes.length).set(cBytes);
new Uint8Array(memory.buffer, pP, pBytes.length).set(pBytes);
const sp = addsp(-16);
solve(cP, cBytes.length, pP, pBytes.length, 14400, sp);
let dv = new DataView(memory.buffer);
console.log("alt order:", dv.getInt32(sp, true), dv.getFloat64(sp + 8, true));
addsp(16);
sp = addsp(-16);
solve(sp, pP, pBytes.length, cP, cBytes.length, 14400, sp);
