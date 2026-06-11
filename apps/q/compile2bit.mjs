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
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";

const URL = process.argv[2] || "https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q8_0.gguf";
const OUT = process.argv[3] || "./_smollm2-135m.2bit";
const MODE = process.argv[4] || "ldlq";
const readRange = async (url, start, len) => { for (let a = 0; a < 8; a++) { try { const r = await fetch(url, { headers: { Range: `bytes=${start}-${start + len - 1}` }, redirect: "follow" }); if (r.ok || r.status === 206) return new Uint8Array(await r.arrayBuffer()); } catch {} await new Promise(z => setTimeout(z, 500 * (a + 1))); } throw new Error("range fetch failed @" + start); };
const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");
const MB = (n) => (n / 1e6).toFixed(1);

console.log(`compiling [${MODE}] ${URL}`);
const { dataOffset, tensors, headerBytes } = await readHeader(URL, readRange);
const meta = parseGgufHeader(headerBytes).meta;
const manifest = buildManifest(meta, tensors, 8);
if (manifest.moe) throw new Error("MoE not supported by the 2-bit compiler yet");
const fetchTensor = makeDiskFetcher({ url: URL, readRange, dataOffset, tensors, manifest, bits: 8 });
const { d, ff, vocab } = manifest, nbD = d / 32;

mkdirSync(OUT + "/b", { recursive: true });
const progPath = OUT + "/progress.json";
const index = existsSync(progPath) ? JSON.parse(readFileSync(progPath, "utf8")) : {};
const saveProg = () => writeFileSync(progPath, JSON.stringify(index));
const writeBlock = (bytes) => { const gz = gzipSync(bytes, { level: 6 }); const k = sha(gz); const f = `${OUT}/b/${k.replace(":", "_")}.gz`; if (!existsSync(f)) writeFileSync(f, gz); return { kappa: k, stored: gz.length }; };
const packScales = (sc) => { const u = new Uint16Array(sc.length); for (let i = 0; i < sc.length; i++) u[i] = f32ToF16(sc[i]); return new Uint8Array(u.buffer); };

// LDLQ proxy Hessian: H = Σ_t e_t e_tᵀ over a token subset of the embedding table → L (for every K=d matrix)
let Ld = null;
if (MODE === "ldlq") {
  process.stdout.write("  building proxy Hessian (embed EᵀE)… ");
  const eb = await fetchTensor("embed"); const eq = new Int8Array(eb.buffer, eb.byteOffset, vocab * d), es = new Float32Array(eb.buffer, eb.byteOffset + vocab * d, vocab * nbD);
  const T = 4000, H = new Float64Array(d * d), e = new Float64Array(d); let s = 12345; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let n = 0; n < T; n++) { const tk = (rnd() * vocab) | 0; for (let a = 0; a < d; a++) e[a] = eq[tk * d + a] * es[tk * nbD + (a >> 5)]; for (let a = 0; a < d; a++) { const ea = e[a], row = a * d; for (let b = a; b < d; b++) H[row + b] += ea * e[b]; } }
  for (let a = 0; a < d; a++) for (let b = a + 1; b < d; b++) H[b * d + a] = H[a * d + b];
  let tr = 0; for (let a = 0; a < d; a++) tr += H[a * d + a]; const dmp = 0.01 * tr / d; for (let a = 0; a < d; a++) H[a * d + a] += dmp;
  Ld = ldlDecompose(H, d).L; console.log("done");
}

let tIn = 0, tOut = 0, t0 = Date.now(), nLdlq = 0;
const tlist = manifest.tensors;
for (let ti = 0; ti < tlist.length; ti++) {
  const t = tlist[ti]; if (index[t.name]) { tOut += index[t.name].stored || 0; continue; }   // resume
  const bytes = await fetchTensor(t.name); if (!bytes || bytes.length === 0) continue;
  let rec;
  if (t.blk && t.name !== "embed") {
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
const root = sha(Buffer.from(Object.keys(index).sort().map(n => n + ":" + index[n].kappa).join("\n")));
const { n_heads, n_kv_heads, n_layers, hd, rope_base, attn_bias, qk_norm, qk_norm_dim, tied } = manifest;
const out = { format: "holo-2bit/1", mode: MODE, model: meta["general.name"] || "model", source: URL, twoBit: true, incoherent: MODE === "incoherent", root, d, n_heads, n_kv_heads, ff, vocab, n_layers, hd, rope_base, attn_bias, qk_norm, qk_norm_dim, tied, tensors: index };
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(out, null, 1));
console.log(`\n\ncompiled → ${OUT}  [${MODE}]`);
console.log(`  ${Object.keys(index).length} tensors · κ-object ${MB(tOut)}MB · ${nLdlq} matrices LDLQ'd (proxy H), rest scalar`);
console.log(`  root κ ${root.slice(0, 44)}…  ·  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
