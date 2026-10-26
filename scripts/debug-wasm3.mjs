import fs from "node:fs/promises";
const bytes = new Uint8Array(await fs.readFile("assets/deepseek-pow.wasm"));
const mod = await WebAssembly.compile(bytes);
const inst = await WebAssembly.instantiate(mod, { wbg: {} });
const e = inst.exports;
const enc = new TextEncoder();
const challenge = "b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1";
const salt = "dde3ed472be5a2494ee0";
const prefix = `${salt}_1777057596443_`;

function solveAt(difficulty) {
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
  return { code, ans: Math.floor(ans) };
}

for (const d of [143999, 144000, 144001, 100000, 200000, 300000, 1440000, 14400000, 288000, 2880000]) {
  const t0 = performance.now();
  const r = solveAt(d);
  console.log(`d=${d} → code=${r.code} ans=${r.ans} [${(performance.now() - t0).toFixed(0)}ms]`);
}
