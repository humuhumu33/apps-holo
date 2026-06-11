// compile2bit.mjs — the OFFLINE 2-bit compiler (the "compile" half of the 7B infra). Decouples COMPILE from
// LOAD: a Q8 GGUF is re-quantized ONCE, offline, into a content-addressed native-2-bit κ-object the browser
// downloads and runs directly (no hour-class re-quant at load; hosting = serve the block dir, κ-store/κ-disk
// verify per-sector). Reuses the engine's EXACT ingestion (qvac-ingest makeDiskFetcher).
//
// DEFAULT mode = "ldlq": codebook-aware LDLQ to the 2-bit scalar grid (NO incoherence ⇒ no power-of-2
// padding, no runtime Hadamard) + fp16 scales ⇒ ~2.5 bits/weight. LDLQ uses a PROXY input Hessian H=EᵀE from
// the token embeddings (real per-layer calibration needs running the model — a GPU-box job); applied to every
// K=d matrix, scalar fallback for the FFN down-proj (K=ff). Resumable: re-running skips tensors already done.
// Usage: node compile2bit.mjs <gguf-url> <out-dir> [ldlq|incoherent]
import { readHeader, parseGgufHeader, buildManifest, makeDiskFetcher } from "./qvac-ingest.mjs";
import { requant2bit, ldlqRound2bit, f32ToF16 } from "./qvac-2bit.mjs";
import { ldlDecompose } from "./e8-quant.mjs";
import { buildE8LUT, packE8, lutNormIndex } from "./e8-lut.mjs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";

// friendly model registry → Q8_0 GGUF source (or pass a full URL). Add your own here.
const REGISTRY = {
  "smollm2-135m": "https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q8_0.gguf",
  "qwen2.5-0.5b": "https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q8_0.gguf",
  "qwen2.5-1.5b": "https://huggingface.co/bartowski/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-Q8_0.gguf",
  "qwen2.5-3b": "https://huggingface.co/bartowski/Qwen2.5-3B-Instruct-GGUF/resolve/main/Qwen2.5-3B-Instruct-Q8_0.gguf",
  "qwen2.5-7b": "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/resolve/main/Qwen2.5-7B-Instruct-Q8_0.gguf",
  "llama-3.2-1b": "https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q8_0.gguf",
  "llama-3.2-3b": "https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q8_0.gguf",
};
const arg = process.argv[2];
if (!arg || arg === "--help" || arg === "-h") {
  console.log(`usage: npm run compile2bit <model> [mode] [out-dir]
  mode  : q4 (default, coherent) | ldlq | incoherent (2-bit, research)
  model : ${Object.keys(REGISTRY).join(", ")}\n          …or a full Q8_0 GGUF URL
  out   : default ./models/<model>-<mode>  (a content-addressed κ-object dir: manifest.json + b/<κ>.gz)
example: npm run compile2bit qwen2.5-7b          → ./models/qwen2.5-7b-q4`);
  process.exit(arg ? 0 : 1);
}
const isUrl = /^https?:\/\//.test(arg);
const URL = isUrl ? arg : REGISTRY[arg];
if (!URL) { console.error(`unknown model "${arg}". known: ${Object.keys(REGISTRY).join(", ")} (or pass a GGUF URL)`); process.exit(1); }
const name = isUrl ? "model" : arg;
const MODE = process.argv[3] || "q4";                          // q4 = coherent default
const OUT = process.argv[4] || `./models/${name}-${MODE}`;
const readRange = async (url, start, len) => { for (let a = 0; a < 8; a++) { try { const r = await fetch(url, { headers: { Range: `bytes=${start}-${start + len - 1}` }, redirect: "follow" }); if (r.ok || r.status === 206) return new Uint8Array(await r.arrayBuffer()); } catch {} await new Promise(z => setTimeout(z, 500 * (a + 1))); } throw new Error("range fetch failed @" + start); };
const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");
const MB = (n) => (n / 1e6).toFixed(1);

console.log(`compiling [${MODE}] ${URL}`);
const { dataOffset, tensors, headerBytes } = await readHeader(URL, readRange);
const meta = parseGgufHeader(headerBytes).meta;
const manifest = buildManifest(meta, tensors, 8);
if (manifest.moe) throw new Error("MoE not supported by the 2-bit compiler yet");
const BITS = (MODE === "q4" || MODE === "q3" || MODE === "e8") ? 4 : 8;   // q4/q3/e8 source from Q4 (fast relayout); old 2-bit modes from Q8
// 3-bit bit-plane packer: per 32-block, 3 u32 planes (low/mid/high bit) + one f32 scale; level = 2q−7 ∈ {−7…7}.
function packQ3(W, N, K) {
  const nb = K / 32, planes = new Uint32Array(N * nb * 3), sc = new Float32Array(N * nb);
  for (let n = 0; n < N; n++) for (let b = 0; b < nb; b++) {
    const o = n * K + b * 32; let mx = 0; for (let i = 0; i < 32; i++) { const a = Math.abs(W[o + i]); if (a > mx) mx = a; }
    // MSE-optimal scale (k-quant trick): search the step that minimises block reconstruction error on the zero-centered grid {−3…4}.
    let s = (mx / 3) || 1e-12, bestMse = Infinity;
    for (let c = 0; c < 9; c++) { const sc2 = (mx * (0.22 + c * 0.035)) || 1e-12; let mse = 0; for (let i = 0; i < 32; i++) { let q = Math.round(W[o + i] / sc2) + 3; if (q < 0) q = 0; else if (q > 7) q = 7; const d = W[o + i] - (q - 3) * sc2; mse += d * d; } if (mse < bestMse) { bestMse = mse; s = sc2; } }
    sc[n * nb + b] = s;
    // FIELD layout ("q3f"): 10×3-bit direct fields per u32 (w0-9→p0, w10-19→p1, w20-29→p2); w30/w31
    // ride the three spare 2-bit stubs (sp6 = q30|q31<<3, split 2+2+2 across the word tops). Same
    // 12 B/block as the old bit-planes, but the GPU unpack is ONE shift+and per weight (~½ the ALU).
    let p0 = 0, p1 = 0, p2 = 0, sp6 = 0;
    for (let i = 0; i < 32; i++) {
      let q = Math.round(W[o + i] / s) + 3; if (q < 0) q = 0; else if (q > 7) q = 7;
      if (i < 10) p0 |= q << (i * 3);
      else if (i < 20) p1 |= q << ((i - 10) * 3);
      else if (i < 30) p2 |= q << ((i - 20) * 3);
      else sp6 |= q << ((i - 30) * 3);
    }
    p0 |= (sp6 & 3) << 30; p1 |= ((sp6 >> 2) & 3) << 30; p2 |= ((sp6 >> 4) & 3) << 30;
    const bp = (n * nb + b) * 3; planes[bp] = p0 >>> 0; planes[bp + 1] = p1 >>> 0; planes[bp + 2] = p2 >>> 0;
  }
  return { q: new Uint8Array(planes.buffer), s: sc };
}
const fetchTensor = makeDiskFetcher({ url: URL, readRange, dataOffset, tensors, manifest, bits: BITS });
const { d, ff, vocab } = manifest, nbD = d / 32;

mkdirSync(OUT + "/b", { recursive: true });
const progPath = OUT + "/progress.json";
const index = existsSync(progPath) ? JSON.parse(readFileSync(progPath, "utf8")) : {};
const saveProg = () => writeFileSync(progPath, JSON.stringify(index));
const writeBlock = (bytes) => { const gz = gzipSync(bytes, { level: 6 }); const k = sha(gz); const f = `${OUT}/b/${k.replace(":", "_")}.gz`; if (!existsSync(f)) writeFileSync(f, gz); return { kappa: k, stored: gz.length }; };
const packScales = (sc) => { const u = new Uint16Array(sc.length); for (let i = 0; i < sc.length; i++) u[i] = f32ToF16(sc[i]); return new Uint8Array(u.buffer); };

// LDLQ proxy Hessian: H = Σ_t e_t e_tᵀ over a token subset of the embedding table → L (for every K=d matrix).
// L is cached to disk so a resume skips the 543 MB embed re-fetch + the O(d³) decompose (and the memory peak).
let Ld = null; const Lpath = OUT + "/_L.bin";
if (MODE === "ldlq") {
  if (existsSync(Lpath)) { const buf = readFileSync(Lpath); Ld = new Float64Array(buf.buffer, buf.byteOffset, buf.length / 8); console.log("  loaded cached proxy L (" + (buf.length / 1e6).toFixed(0) + "MB)"); }
  else {
    process.stdout.write("  building proxy Hessian (embed EᵀE)… ");
    let eb = await fetchTensor("embed"); const eq = new Int8Array(eb.buffer, eb.byteOffset, vocab * d), es = new Float32Array(eb.buffer, eb.byteOffset + vocab * d, vocab * nbD);
    const T = 4000, H = new Float64Array(d * d), e = new Float64Array(d); let s = 12345; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let n = 0; n < T; n++) { const tk = (rnd() * vocab) | 0; for (let a = 0; a < d; a++) e[a] = eq[tk * d + a] * es[tk * nbD + (a >> 5)]; for (let a = 0; a < d; a++) { const ea = e[a], row = a * d; for (let b = a; b < d; b++) H[row + b] += ea * e[b]; } }
    eb = null; const es2 = null;                                 // release the 543 MB embed before the decompose
    for (let a = 0; a < d; a++) for (let b = a + 1; b < d; b++) H[b * d + a] = H[a * d + b];
    let tr = 0; for (let a = 0; a < d; a++) tr += H[a * d + a]; const dmp = 0.01 * tr / d; for (let a = 0; a < d; a++) H[a * d + a] += dmp;
    Ld = ldlDecompose(H, d).L; writeFileSync(Lpath, Buffer.from(Ld.buffer)); console.log("done (cached L)");
  }
}

let tIn = 0, tOut = 0, t0 = Date.now(), nLdlq = 0, E8 = null;
const tlist = manifest.tensors;
for (let ti = 0; ti < tlist.length; ti++) {
  const t = tlist[ti]; if (index[t.name]) { tOut += index[t.name].stored || 0; continue; }   // resume
  const bytes = await fetchTensor(t.name); if (!bytes || bytes.length === 0) continue;
  let rec;
  if (MODE === "q4") {                                       // native Q4: fetchTensor already returns engine [nibbles][f32 scales] — store verbatim
    rec = { fmt: t.blk ? "q4" : "f32", N: t.N, K: t.K, ...writeBlock(bytes) };
  } else if (MODE === "q3" || MODE === "e8") {                // q3: all → 3-bit fields. e8: layers → E₈ codewords (2.5 b/w); embed+lm_head stay q3f
    if (!t.blk) { rec = { fmt: "f32", N: t.N, K: t.K, ...writeBlock(bytes) }; }
    else { const N = t.N, K = t.K, qlen = N * K / 2, nb = K / 32; const q = bytes.subarray(0, qlen), s = new Float32Array(bytes.buffer, bytes.byteOffset + qlen, N * nb);
      const W = new Float32Array(N * K); for (let i = 0; i < N * K; i++) { const nib = (q[i >> 1] >> ((i & 1) * 4)) & 0xf; W[i] = (nib - 8) * s[(((i / K) | 0) * nb) + (((i % K) >> 5))]; }
      const e8only = process.env.E8_ONLY;                   // diagnostic bisect: "attn" | "ffn" restricts which tensor class goes e8q
      const e8Eligible = !e8only || (e8only === "attn" ? /\.(wq|wk|wv|wo)$/.test(t.name) : /\.(w_gate|w_up|w_down)$/.test(t.name));
      if (MODE === "e8" && t.name !== "embed" && t.name !== "lm_head" && e8Eligible) {
        if (!E8) {                                            // build the codebook ONCE from this model's own weights (deterministic; resumable via _lut.bin)
          const lutPath = OUT + "/_lut.bin";
          if (existsSync(lutPath)) { const b = readFileSync(lutPath); E8 = { lut: new Float32Array(b.buffer, b.byteOffset, 2048) }; }
          else { const sample = W.subarray(0, Math.min(1 << 21, N * K)); E8 = buildE8LUT(sample); writeFileSync(lutPath, Buffer.from(E8.lut.buffer)); }
          E8.index = E8.index || new Map(Array.from({ length: 256 }, (_, c) => [Array.from({ length: 8 }, (_, i) => Math.abs(Math.round(E8.lut[c * 8 + i] * 2))).join(",") + ",", c]));
          E8.rec = writeBlock(new Uint8Array(E8.lut.buffer.slice(0)));   // the LUT as a content-addressed block (the substrate anchor)
          console.log(`\n  E₈ LUT sealed: ${E8.rec.kappa.slice(0, 40)}…`);
        }
        const r = packE8(W, N, K, E8.lut, E8.index, f32ToF16);
        rec = { fmt: "e8q", N, K, fp16: true, ...writeBlock(r.blob) };
      } else {
        const r = packQ3(W, N, K); const blob = new Uint8Array(r.q.length + r.s.byteLength); blob.set(r.q, 0); blob.set(new Uint8Array(r.s.buffer), r.q.length);
        rec = { fmt: "q3", N, K, ...writeBlock(blob) };
      }
    }
  } else if (t.blk && t.name !== "embed") {
    const N = t.N, K = t.K, qlen = N * K, nb = K / 32;
    const q = bytes.subarray(0, qlen), s = new Float32Array(bytes.buffer, bytes.byteOffset + qlen, N * nb);
    const W = new Float32Array(qlen); for (let i = 0; i < qlen; i++) W[i] = (q[i] << 24 >> 24) * s[(((i / K) | 0) * nb) + (((i % K) >> 5))];
    if (MODE === "incoherent") {
      const r = requant2bit(bytes.subarray(0, qlen), s, N, K); const blob = new Uint8Array(r.q.length + r.s.byteLength); blob.set(r.q, 0); blob.set(new Uint8Array(r.s.buffer), r.q.length);
      rec = { fmt: "2bit", N, K, Kp: r.Kp, incoherent: true, ...writeBlock(blob) };
    } else {
      const sc = new Float32Array(N * nb); for (let i = 0; i < N; i++) for (let b = 0; b < nb; b++) { let mx = 0; for (let j = 0; j < 32; j++) { const a = Math.abs(W[i * K + b * 32 + j]); if (a > mx) mx = a; } sc[i * nb + b] = (mx / 3) || 1e-12; }
      const useL = (K === d) ? Ld : null; if (useL) nLdlq++;
      const qw = ldlqRound2bit(W, N, K, useL, sc, 256); const f16 = packScales(sc);   // banded LDLQ (256) — feasible at 7B scale
      const blob = new Uint8Array(qw.byteLength + f16.length); blob.set(new Uint8Array(qw.buffer), 0); blob.set(f16, qw.byteLength);
      rec = { fmt: "2bit", N, K, ldlq: !!useL, incoherent: false, fp16: true, ...writeBlock(blob) };
    }
    nLdlq;
  } else {
    rec = { fmt: t.name === "embed" ? "q8" : "f32", N: t.N, K: t.K, ...writeBlock(bytes) };
  }
  index[t.name] = rec; tIn += bytes.length; tOut += rec.stored;
  if (ti % 10 === 0) { saveProg(); process.stdout.write(`\r  ${Object.keys(index).length}/${tlist.length} tensors · ${MB(tOut)}MB · ${((Date.now() - t0) / 1000).toFixed(0)}s   `); }
}
saveProg();
if (MODE === "e8" && !E8 && existsSync(OUT + "/_lut.bin")) {     // resume edge: all tensors journaled, LUT κ still needed
  const b = readFileSync(OUT + "/_lut.bin");
  E8 = { lut: new Float32Array(b.buffer, b.byteOffset, 2048) }; E8.rec = writeBlock(new Uint8Array(E8.lut.buffer.slice(0)));
}
const root = sha(Buffer.from(Object.keys(index).sort().map(n => n + ":" + index[n].kappa).join("\n")));
const { n_heads, n_kv_heads, n_layers, hd, rope_base, attn_bias, qk_norm, qk_norm_dim, tied } = manifest;
const outBits = (MODE === "q3" || MODE === "e8") ? 3 : MODE === "q4" ? 4 : 8;
const out = { format: "holo-2bit/1", mode: MODE, model: meta["general.name"] || "model", source: URL, bits: outBits, ...(MODE === "q3" || MODE === "e8" ? { layout: "q3f" } : {}), ...(E8 ? { e8lut: E8.rec.kappa } : {}), twoBit: MODE !== "q4" && MODE !== "q3" && MODE !== "e8", incoherent: MODE === "incoherent", root, d, n_heads, n_kv_heads, ff, vocab, n_layers, hd, rope_base, attn_bias, qk_norm, qk_norm_dim, tied, tensors: index };
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(out, null, 1));
console.log(`\n\ncompiled → ${OUT}  [${MODE}]`);
console.log(`  ${Object.keys(index).length} tensors · κ-object ${MB(tOut)}MB · ${nLdlq} matrices LDLQ'd (proxy H), rest scalar`);
console.log(`  root κ ${root.slice(0, 44)}…  ·  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
