// Validate: does the wasm agree with the pow_native.py semantics?
// run: node scripts/debug-wasm2.mjs
import fs from "node:fs/promises";

const bytes = new Uint8Array(await fs.readFile("assets/deepseek-pow.wasm"));
const mod = await WebAssembly.compile(bytes);
const instance = await WebAssembly.instantiate(mod, { wbg: {} });
const e = instance.exports;
const enc = new TextEncoder();

// Real-shaped example from Fly143 pow_native.py defaults
const challenge = "b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1";
const salt = "dde3ed472be5a2494ee0";
const expire = 1_777_057_596_443;
const prefix = `${salt}_${expire}_`;

for (const difficulty of [144000, 14400, 4, 1]) {
  const cBytes = enc.encode(challenge);
  const pBytes = enc.encode(prefix);
  const cP = e["__wbindgen_export_0"](cBytes.length, 1) >>> 0;
  const pP = e["__wbindgen_export_0"](pBytes.length, 1) >>> 0;
  new Uint8Array(e.memory.buffer, cP, cBytes.length).set(cBytes);
  new Uint8Array(e.memory.buffer, pP, pBytes.length).set(pBytes);
  const sp = e["__wbindgen_add_to_stack_pointer"](-16);
  e["wasm_solve"](sp, cP, cBytes.length, pP, pBytes.length, difficulty);
  const dv = new DataView(e.memory.buffer);
  const code = dv.getInt32(sp, true);
  const ans = dv.getFloat64(sp + 8, true);
  e["__wbindgen_add_to_stack_pointer"](16);
  console.log(`difficulty=${difficulty} → code=${code} ans=${ans}`);
}

// Pure-JS sha3-256 brute force with pow_native semantics (tiny JS sha3 w/ stdlib? none in node) —
// instead: verify wasm_solve output meets python threshold semantics using wasm_deepseek_hash_v1
const cBytes = enc.encode(challenge);
const pBytes = enc.encode(prefix);
const cP = e["__wbindgen_export_0"](cBytes.length, 1) >>> 0;
const pP = e["__wbindgen_export_0"](pBytes.length, 1) >>> 0;
new Uint8Array(e.memory.buffer, cP, cBytes.length).set(cBytes);
new Uint8Array(e.memory.buffer, pP, pBytes.length).set(pBytes);
const sp = e["__wbindgen_add_to_stack_pointer"](-16);
e["wasm_solve"](sp, cP, cBytes.length, pP, pBytes.length, 144000);
const dv = new DataView(e.memory.buffer);
const ans = dv.getFloat64(sp + 8, true);
e["__wbindgen_add_to_stack_pointer"](16);
// now hash challenge + prefix + ans with wasm's own hash export and read first 4 bytes
const data = challenge + prefix + Math.floor(ans);
const d2 = enc.encode(data);
const p2 = e["__wbindgen_export_0"](d2.length, 1) >>> 0;
new Uint8Array(e.memory.buffer, p2, d2.length).set(d2);
const hsp = e["__wbindgen_add_to_stack_pointer"](-16);
e["wasm_deepseek_hash_v1"](hsp, p2, d2.length);
const hdv = new DataView(e.memory.buffer);
const ptr = hdv.getInt32(hsp, true);
const hashBytes = new Uint8Array(e.memory.buffer.slice(ptr, ptr + 32));
console.log("nonce:", Math.floor(ans), "first4 LE u32:", new DataView(hashBytes.buffer).getUint32(0, true));
console.log("threshold for 144000:", Math.floor(2 ** 32 / 144000));
console.log("hash first bytes:", [...hashBytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" "));
