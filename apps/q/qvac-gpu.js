// QVAC WebGPU decode engine — GPU-resident inference for the int8 Llama model.
//
// "type-1" lean path: int8 weights + KV cache live on the GPU; each token is ONE
// command buffer chaining every kernel (intermediates stay in GPU buffers, no
// per-op CPU round-trip), with a single async readback of the logits. The wasm
// hands over the weights via qvac_gpu_export(); JS keeps only the embedding table
// for the host-side lookup. Mirrors the CPU DecodeSession op-for-op so its output
// matches (greedy decode → identical tokens).

// Per-block GEMV (Q8: int8 1B/weight, or Q4: nibble 2 weights/byte), weights in
// [out,in] layout (K-split reads are contiguous → coalesced), with a scale per
// 32-weight block (GGUF-native precision). One workgroup per output row, 64
// threads reduce over K. `add` fuses a residual: o = x·dequant(qw,sc) [+ r].
import { requant2bit, signsFor } from "./qvac-2bit.mjs";

const mmKernel = (bits, add, q3f = false) => `
@group(0) @binding(0) var<storage,read> x: array<f32>;
@group(0) @binding(1) var<storage,read> qw: array<u32>;
@group(0) @binding(2) var<storage,read> sc: array<f32>;
${add
    ? "@group(0) @binding(3) var<storage,read> r: array<f32>;\n@group(0) @binding(4) var<storage,read_write> o: array<f32>;\n@group(0) @binding(5) var<uniform> P: vec4<u32>;"
    : "@group(0) @binding(3) var<storage,read_write> o: array<f32>;\n@group(0) @binding(4) var<uniform> P: vec4<u32>;"}
var<workgroup> red: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(local_invocation_id) lid:vec3<u32>){
  let n=wg.y*65535u+wg.x; let K=P.x; let nblk=P.z; let t=lid.x;
  if(n>=P.y){return;}                                    // 2D grid for N>65535 (big vocab)
  var acc=0.0;
${bits === 2
    ? `  let words=K>>4u; let rowW=n*words; let rowS=n*nblk; var w=t;     // 2-bit: 16 weights/u32
  loop{ if(w>=words){break;} let packed=qw[rowW+w]; let kb=w<<4u; let sca=sc[rowS+(kb>>5u)];
    for(var j=0u;j<16u;j=j+1u){ acc=acc+x[kb+j]*f32(i32((packed>>(j*2u))&3u)*2-3)*sca; } w=w+64u;
  }`
    : bits === 3 && q3f
    ? `  let rowB=n*nblk; var blk=t;                                       // Q3 FIELDS: 10×3-bit per u32 (+ the 3 spare 2-bit stubs = w30/w31); 1 shift+and per weight
  loop{ if(blk>=nblk){break;} let bp=(rowB+blk)*3u; let p0=qw[bp]; let p1=qw[bp+1u]; let p2=qw[bp+2u]; let kb=blk<<5u; var bacc=0.0;
    for(var j=0u;j<10u;j=j+1u){ bacc=bacc+x[kb+j]*f32(i32((p0>>(j*3u))&7u)-3); }
    for(var j=0u;j<10u;j=j+1u){ bacc=bacc+x[kb+10u+j]*f32(i32((p1>>(j*3u))&7u)-3); }
    for(var j=0u;j<10u;j=j+1u){ bacc=bacc+x[kb+20u+j]*f32(i32((p2>>(j*3u))&7u)-3); }
    let sp=(p0>>30u)|((p1>>30u)<<2u)|((p2>>30u)<<4u);
    bacc=bacc+x[kb+30u]*f32(i32(sp&7u)-3)+x[kb+31u]*f32(i32((sp>>3u)&7u)-3);
    acc=acc+bacc*sc[rowB+blk]; blk=blk+64u;
  }`
    : bits === 3
    ? `  let rowB=n*nblk; var blk=t;                                       // Q3: bit-planes — 3 u32 per 32-block, level {−7…7}
  loop{ if(blk>=nblk){break;} let bp=(rowB+blk)*3u; let p0=qw[bp]; let p1=qw[bp+1u]; let p2=qw[bp+2u]; let sca=sc[rowB+blk]; let kb=blk<<5u;
    for(var j=0u;j<32u;j=j+1u){ let q=((p0>>j)&1u)|(((p1>>j)&1u)<<1u)|(((p2>>j)&1u)<<2u); acc=acc+x[kb+j]*f32(i32(q)-3)*sca; } blk=blk+64u;
  }`
    : bits === 4
    ? `  let words=K>>3u; let rowW=n*words; let rowS=n*nblk; var w=t;     // Q4: 8 nibbles/u32, hoisted block scale (word-oriented)
  loop{ if(w>=words){break;} let packed=qw[rowW+w]; let kb=w<<3u; let sca=sc[rowS+(kb>>5u)];
    for(var j=0u;j<8u;j=j+1u){ acc=acc+x[kb+j]*f32(i32((packed>>(j*4u))&0xfu)-8)*sca; } w=w+64u;
  }`
    : `  var k=t;
  loop{ if(k>=K){break;}
    let g=n*K+k;
    let q=f32(i32(((qw[g/4u]>>((g%4u)*8u))&0xffu)<<24u)>>24u);
    acc=acc+x[k]*q*sc[n*nblk + (k>>5u)];
    k=k+64u;
  }`}
  red[t]=acc; workgroupBarrier();
  var s=32u; loop{ if(s==0u){break;} if(t<s){ red[t]=red[t]+red[t+s]; } workgroupBarrier(); s=s/2u; }
  if(t==0u){ o[P.w + n]=red[0]${add ? "+r[n]" : ""}; }  // P.w = output-row base (0 except tiled lm_head)
}`;

// native-2-bit input rotation (incoherence undo): x′ = FWHT(sign ⊙ x) over Kp = next-pow2(K). MULTI-
// WORKGROUP / multi-pass so any Kp works (no shared-memory limit): a load+sign pass, log2(Kp) in-place
// butterfly passes (one per stride; WebGPU orders passes in an encoder), then a normalise pass. The
// weights were quantized in this same rotated basis (requant2bit) so the rotation cancels: Ŵ′·x′ = W·x.
const FWHT_LOAD = `
@group(0) @binding(0) var<storage,read> x: array<f32>;
@group(0) @binding(1) var<storage,read> sgn: array<f32>;
@group(0) @binding(2) var<storage,read_write> xr: array<f32>;
@group(0) @binding(3) var<uniform> P: vec4<u32>;                 // K (real), Kp (padded)
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>){ let i=gid.x; let K=P.x; let Kp=P.y; if(i>=Kp){return;} var xi=0.0; if(i<K){ xi=x[i]; } xr[i]=xi*sgn[i]; }`;
const FWHT_BFLY = `
@group(0) @binding(0) var<storage,read_write> xr: array<f32>;
@group(0) @binding(1) var<uniform> P: vec4<u32>;                 // Kp, len
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>){ let i=gid.x; let Kp=P.x; let len=P.y; if(i>=(Kp>>1u)){return;} let blk=i/len; let j=i%len; let a=blk*(len<<1u)+j; let b=a+len; let u=xr[a]; let v=xr[b]; xr[a]=u+v; xr[b]=u-v; }`;
const FWHT_NORM = `
@group(0) @binding(0) var<storage,read_write> xr: array<f32>;
@group(0) @binding(1) var<uniform> P: vec4<u32>;                 // Kp
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>){ let i=gid.x; let Kp=P.x; if(i>=Kp){return;} xr[i]=xr[i]*(1.0/sqrt(f32(Kp))); }`;

const RMS = `
@group(0) @binding(0) var<storage,read> x: array<f32>;
@group(0) @binding(1) var<storage,read> gamma: array<f32>;
@group(0) @binding(2) var<storage,read_write> o: array<f32>;
@group(0) @binding(3) var<uniform> P: vec4<u32>;                 // d
var<workgroup> sh: array<f32,256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid:vec3<u32>){
  let d=P.x; let t=lid.x;
  var s=0.0; var i=t; loop{ if(i>=d){break;} s=s+x[i]*x[i]; i=i+256u; }
  sh[t]=s; workgroupBarrier();
  var stride=128u; loop{ if(stride==0u){break;} if(t<stride){ sh[t]=sh[t]+sh[t+stride]; } workgroupBarrier(); stride=stride/2u; }
  let inv=1.0/sqrt(sh[0]/f32(d)+1e-9);
  var j=t; loop{ if(j>=d){break;} o[j]=x[j]*inv*gamma[j]; j=j+256u; }
}`;

// Qwen3 QK-Norm: per-head RMSNorm over head_dim (≤128), one workgroup per head.
const QKNORM = `
@group(0) @binding(0) var<storage,read_write> x: array<f32>;     // [nh*hd] in place
@group(0) @binding(1) var<storage,read> w: array<f32>;           // [hd]
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // nh, hd, _, _
var<workgroup> sh: array<f32, 128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(local_invocation_id) lid:vec3<u32>){
  let h=wg.x; let hd=P.y; let t=lid.x; let base=h*hd;
  var v=0.0; if(t<hd){ v=x[base+t]; }
  sh[t]=v*v; workgroupBarrier();
  var s=64u; loop{ if(s==0u){break;} if(t<s){ sh[t]=sh[t]+sh[t+s]; } workgroupBarrier(); s=s/2u; }
  let inv=1.0/sqrt(sh[0]/f32(hd)+1e-6);
  if(t<hd){ x[base+t]=v*inv*w[t]; }
}`;

const ROPE = (theta) => `
@group(0) @binding(0) var<storage,read_write> x: array<f32>;     // [nh*hd] in place
@group(0) @binding(1) var<uniform> P: vec4<u32>;                 // nh, hd, pos, _
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){
  let nh=P.x; let hd=P.y; let pos=f32(P.z); let half=hd/2u;
  let id=g.x; if(id>=nh*half){return;}
  let head=id/half; let i=id%half; let base=head*hd;
  let freq=pow(${theta}, -2.0*f32(i)/f32(hd));
  let ang=pos*freq; let c=cos(ang); let s=sin(ang);
  let a=x[base+i]; let b=x[base+i+half];
  x[base+i]=a*c-b*s;
  x[base+i+half]=b*c+a*s;
}`;

// One workgroup per head; 64 threads cooperate on scores → softmax → weighted V.
const ATTN = `
@group(0) @binding(0) var<storage,read> q: array<f32>;           // [nh*hd]
@group(0) @binding(1) var<storage,read> kc: array<f32>;          // [cap*kvdim] position-major
@group(0) @binding(2) var<storage,read> vc: array<f32>;
@group(0) @binding(3) var<storage,read_write> o: array<f32>;     // [nh*hd]
@group(0) @binding(4) var<uniform> P: vec4<u32>;                 // nh, nkv, hd, pos(attend 0..pos)
var<workgroup> sc: array<f32, 1024>;                             // max context length (≥ cap)
var<workgroup> red: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(local_invocation_id) lid:vec3<u32>){
  let h=wg.x; let nh=P.x; let nkv=P.y; let hd=P.z; let pos=P.w;
  let group=nh/nkv; let kh=h/group; let kvdim=nkv*hd;
  let scale=1.0/sqrt(f32(hd)); let qb=h*hd; let kb=kh*hd; let t=lid.x;
  var j=t; loop{ if(j>pos){break;} var d=0.0; for(var c=0u;c<hd;c++){ d=d+q[qb+c]*kc[j*kvdim+kb+c]; } sc[j]=d*scale; j=j+64u; }
  workgroupBarrier();
  var lm=-1e30; j=t; loop{ if(j>pos){break;} lm=max(lm,sc[j]); j=j+64u; }
  red[t]=lm; workgroupBarrier();
  var s=32u; loop{ if(s==0u){break;} if(t<s){ red[t]=max(red[t],red[t+s]); } workgroupBarrier(); s=s/2u; }
  let mx=red[0]; workgroupBarrier();
  var ld=0.0; j=t; loop{ if(j>pos){break;} let e=exp(sc[j]-mx); sc[j]=e; ld=ld+e; j=j+64u; }
  red[t]=ld; workgroupBarrier();
  s=32u; loop{ if(s==0u){break;} if(t<s){ red[t]=red[t]+red[t+s]; } workgroupBarrier(); s=s/2u; }
  let dn=red[0]; workgroupBarrier();
  var c=t; loop{ if(c>=hd){break;} var acc=0.0; for(var jj=0u;jj<=pos;jj++){ acc=acc+sc[jj]*vc[jj*kvdim+kb+c]; } o[qb+c]=acc/dn; c=c+64u; }
}`;

const SILUMUL = `
@group(0) @binding(0) var<storage,read> gate: array<f32>;
@group(0) @binding(1) var<storage,read> up: array<f32>;
@group(0) @binding(2) var<storage,read_write> o: array<f32>;
@group(0) @binding(3) var<uniform> P: vec4<u32>;                 // ff
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){
  let i=g.x; if(i>=P.x){return;}
  let v=gate[i]; o[i]=(v/(1.0+exp(-v)))*up[i];
}`;

const ADD = `
@group(0) @binding(0) var<storage,read> a: array<f32>;
@group(0) @binding(1) var<storage,read> b: array<f32>;
@group(0) @binding(2) var<storage,read_write> o: array<f32>;
@group(0) @binding(3) var<uniform> P: vec4<u32>;                 // n
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){ let i=g.x; if(i>=P.x){return;} o[i]=a[i]+b[i]; }`;

// MoE accumulate: o += w · x  (w = router weight, passed as f32 bits in P.y). Sums
// each active expert's contribution into the residual without a separate add.
const AXPY = `
@group(0) @binding(0) var<storage,read_write> o: array<f32>;
@group(0) @binding(1) var<storage,read> x: array<f32>;
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // n, f32bits(w)
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){ let i=g.x; if(i>=P.x){return;} o[i]=o[i]+bitcast<f32>(P.y)*x[i]; }`;

// ── GPU decode head (penalty + argmax ON the GPU): kills the per-token 600 KB logits readback,
// the measured ~13 ms/token queue+readback tax — only the chosen token id (4 B) crosses back. ──
const PENALTY = `
@group(0) @binding(0) var<storage,read_write> l: array<f32>;
@group(0) @binding(1) var<storage,read> ids: array<u32>;
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // count, f32bits(rp)
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){ let i=g.x; if(i>=P.x){return;} let id=ids[i]; let rp=bitcast<f32>(P.y); let v=l[id]; if(v>0.0){ l[id]=v/rp; } else { l[id]=v*rp; } }`;
// two-stage argmax; tie-break = smallest index on equal value (matches the JS first-max scan exactly)
const ARGMAX1 = `
@group(0) @binding(0) var<storage,read> l: array<f32>;
@group(0) @binding(1) var<storage,read_write> o: array<vec2<u32>>; // (f32bits(max), idx) per workgroup
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // vocab
var<workgroup> wm: array<f32,256>; var<workgroup> wi: array<u32,256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(local_invocation_id) lid:vec3<u32>){
  let V=P.x; let t=lid.x; var bm=-3.0e38; var bi=0xffffffffu; var i=wg.x*256u+t;
  loop{ if(i>=V){break;} let v=l[i]; if(v>bm||(v==bm&&i<bi)){bm=v;bi=i;} i=i+65536u; }
  wm[t]=bm; wi[t]=bi; workgroupBarrier();
  var s=128u; loop{ if(s==0u){break;} if(t<s&&(wm[t+s]>wm[t]||(wm[t+s]==wm[t]&&wi[t+s]<wi[t]))){wm[t]=wm[t+s];wi[t]=wi[t+s];} workgroupBarrier(); s=s/2u; }
  if(t==0u){ o[wg.x]=vec2<u32>(bitcast<u32>(wm[0]),wi[0]); }
}`;
const ARGMAX2 = `
@group(0) @binding(0) var<storage,read> c: array<vec2<u32>>;
@group(0) @binding(1) var<storage,read_write> o: array<u32>;
var<workgroup> wm: array<f32,256>; var<workgroup> wi: array<u32,256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid:vec3<u32>){
  let t=lid.x; let e=c[t]; wm[t]=bitcast<f32>(e.x); wi[t]=e.y; workgroupBarrier();
  var s=128u; loop{ if(s==0u){break;} if(t<s&&(wm[t+s]>wm[t]||(wm[t+s]==wm[t]&&wi[t+s]<wi[t]))){wm[t]=wm[t+s];wi[t]=wi[t+s];} workgroupBarrier(); s=s/2u; }
  if(t==0u){ o[0]=wi[0]; }
}`;

// ── E₈ codebook GEMV (2.5 bits/weight): per 8 weights ONE u16 codeword = 8 shape bits into a
// 256×8 |magnitude| LUT (the sealed E₈ codebook, a κ-object) + 8 sign bits; per-32 f16 scale.
// Decode = 1 LUT read + sign-select + fma per weight (~4 ops — cheaper than even q3f) at 0.625×
// q3f's traffic. The LUT rides a storage binding (8 KB, scalar-cache hot). ──
const mmE8Kernel = (add) => `
@group(0) @binding(0) var<storage,read> x: array<f32>;
@group(0) @binding(1) var<storage,read> qw: array<u32>;
@group(0) @binding(2) var<storage,read> sc: array<u32>;
@group(0) @binding(3) var<storage,read> lut: array<f32>;
${add
    ? "@group(0) @binding(4) var<storage,read> r: array<f32>;\n@group(0) @binding(5) var<storage,read_write> o: array<f32>;\n@group(0) @binding(6) var<uniform> P: vec4<u32>;"
    : "@group(0) @binding(4) var<storage,read_write> o: array<f32>;\n@group(0) @binding(5) var<uniform> P: vec4<u32>;"}
var<workgroup> red: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(local_invocation_id) lid:vec3<u32>){
  let n=wg.y*65535u+wg.x; let K=P.x; let nblk=P.z; let t=lid.x;
  if(n>=P.y){return;}
  var acc=0.0;
  let rowC=n*nblk*2u; let rowS=n*nblk; var blk=t;
  loop{ if(blk>=nblk){break;}
    let si=rowS+blk; let s2=sc[si>>1u]; let sca=select(unpack2x16float(s2).x, unpack2x16float(s2).y, (si&1u)==1u);
    let kb=blk<<5u; var bacc=0.0;
    for(var c=0u;c<2u;c=c+1u){
      let w2=qw[rowC+blk*2u+c];
      for(var h2=0u;h2<2u;h2=h2+1u){
        let code=(w2>>(h2*16u))&0xffffu; let shp=(code&0xffu)<<3u; let sgn=code>>8u;
        let kk=kb+(c*2u+h2)*8u;
        for(var j=0u;j<8u;j=j+1u){ let mag=lut[shp+j]; bacc=bacc+x[kk+j]*select(mag,-mag,((sgn>>j)&1u)==1u); }
      }
    }
    acc=acc+bacc*sca; blk=blk+64u;
  }
  red[t]=acc; workgroupBarrier();
  var s=32u; loop{ if(s==0u){break;} if(t<s){ red[t]=red[t]+red[t+s]; } workgroupBarrier(); s=s/2u; }
  if(t==0u){ o[P.w + n]=red[0]${add ? "+r[n]" : ""}; }
}`;

// batched decode: embed lookup ON the GPU (token id read from the seq ring) → B.x, no CPU per token
const EMBED = (bits, q3f) => `
@group(0) @binding(0) var<storage,read> ring: array<u32>;
@group(0) @binding(1) var<storage,read> eq: array<u32>;
@group(0) @binding(2) var<storage,read> es: array<f32>;
@group(0) @binding(3) var<storage,read_write> x: array<f32>;
@group(0) @binding(4) var<uniform> P: vec4<u32>;                 // ringIdx, d
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) g:vec3<u32>){
  let i=g.x; let d=P.y; if(i>=d){return;} let tok=ring[P.x]; let sb=tok*(d/32u)+(i>>5u);
${bits === 3 && q3f ? `  let bp=sb*3u; let j=i&31u; var q:u32;
  if(j<10u){ q=(eq[bp]>>(j*3u))&7u; } else if(j<20u){ q=(eq[bp+1u]>>((j-10u)*3u))&7u; } else if(j<30u){ q=(eq[bp+2u]>>((j-20u)*3u))&7u; }
  else { let sp=(eq[bp]>>30u)|((eq[bp+1u]>>30u)<<2u)|((eq[bp+2u]>>30u)<<4u); if(j==30u){ q=sp&7u; } else { q=(sp>>3u)&7u; } }
  x[i]=f32(i32(q)-3)*es[sb];`
  : bits === 4 ? `  let gg=tok*d+i; let nib=(eq[gg>>3u]>>((gg&7u)*4u))&0xfu; x[i]=f32(i32(nib)-8)*es[sb];`
  : `  let gg=tok*d+i; let b=(eq[gg>>2u]>>((gg&3u)*8u))&0xffu; x[i]=f32(i32(b<<24u)>>24u)*es[sb];`}
}`;
// dedup-aware repetition penalty over the ring's last-64 window (exact Set semantics: first occurrence only)
const PENALTY2 = `
@group(0) @binding(0) var<storage,read_write> l: array<f32>;
@group(0) @binding(1) var<storage,read> ring: array<u32>;
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // seqLen, f32bits(rp)
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3<u32>){
  let t=g.x; let n=P.x; if(t>=min(64u,n)){return;} let id=ring[n-1u-t];
  for(var j=0u;j<t;j=j+1u){ if(ring[n-1u-j]==id){return;} }
  let rp=bitcast<f32>(P.y); let v=l[id]; if(v>0.0){ l[id]=v/rp; } else { l[id]=v*rp; }
}`;
const APPEND = `
@group(0) @binding(0) var<storage,read_write> ring: array<u32>;
@group(0) @binding(1) var<storage,read> w: array<u32>;
@group(0) @binding(2) var<uniform> P: vec4<u32>;                 // ringIdx
@compute @workgroup_size(1)
fn main(){ ring[P.x]=w[0]; }`;

const fbits = (f) => new Uint32Array(new Float32Array([f]).buffer)[0];
const s8 = (b) => (b << 24) >> 24;

// STREAMING constructor: `manifest` is the parsed dims+tensor list; `fetchTensor(name)`
// returns ONE tensor's bytes ([q][f32 scales] or [f32]) on demand. The converted
// ~1 GB of weights is never held whole in wasm — each tensor is fetched, uploaded
// to the GPU, then freed — so 1.7 B+ fits under the wasm memory ceiling.
// ── OPFS frame store: the model's frames live on DISK, paged in on demand ──
// Converts once (downloads + dequant), writes every frame to a single OPFS file
// keyed by content, and persists it. On later loads, if the file already exists
// at the right size, conversion is SKIPPED — the model is read straight off disk.
// This is the RAM-wall break: the bytes never sit in JS heap; only the slice
// being played touches RAM (the browser's own page cache is the bounded cache).
async function openFrameStore(key, totalBytes) {
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(key, { create: true });
  let file = await fh.getFile();
  const ready = file.size === totalBytes;                  // already converted + on disk?
  return {
    ready, fh, file,
    async beginWrite() { this._w = await fh.createWritable(); },
    async write(pos, bytes) { await this._w.write({ type: "write", position: pos, data: bytes }); },
    async endWrite() { await this._w.close(); this.file = await fh.getFile(); },
    async read(off, len) { return new Uint8Array(await this.file.slice(off, off + len).arrayBuffer()); },
  };
}

export async function createQvacGPU(manifest, fetchTensor, cap = 64, eos = 2, stream = false, onProgress = null, frameStore = null, cacheBudget = 0) {
  if (!navigator.gpu) throw new Error("no WebGPU");
  const prog = (done, total, label) => { try { onProgress && onProgress(done, total, label); } catch {} };
  const tmap = {}; for (const t of manifest.tensors) tmap[t.name] = t;
  const { d, n_heads, n_kv_heads, ff, vocab, n_layers, hd } = manifest;
  const bits = manifest.bits || 8;
  const q3f = bits === 3 && manifest.layout === "q3f";             // Q3 FIELD layout (10×3-bit/u32 + spare stubs): ~½ the unpack ALU of bit-planes, same 12 B/block
  const kv_dim = n_kv_heads * hd;
  const ropeBase = manifest.rope_base || 10000;                    // Llama 10000, Qwen2/3 1e6
  const ropeLit = Number.isInteger(ropeBase) ? ropeBase + ".0" : "" + ropeBase;
  const attnBias = !!manifest.attn_bias;                           // Qwen2 has q/k/v bias
  const qkNorm = !!manifest.qk_norm;                               // Qwen3/OLMoE have q/k RMSNorm
  const qkFull = qkNorm && manifest.qk_norm_dim === d;             // OLMoE: RMSNorm over the FULL q/k vector (not per-head)
  const moe = !!manifest.moe;                                      // mixture-of-experts (router + per-token expert subset)
  const nExp = moe ? manifest.moe.n_experts : 0, nUsed = moe ? manifest.moe.n_used : 0;
  const remote = stream === "remote";                             // "remote": packed layers stream from a served .qvf via HTTP Range (bound by disk, not RAM/quota)
  const opfs = stream === "opfs" || remote;                        // both use the packed-layer disk path; only the store differs
  const frameGran = stream === "frame";                            // legacy: play ONE matrix at a time (JS, per-matrix)
  stream = !!stream; let streamBuf = 0;                            // streamBuf = the streamed-weight working set
  // NATIVE 2-bit (ADR-0054): weights re-quantized to incoherent 2-bit at load, matmuls read 2-bit DIRECTLY
  // on the GPU + a per-matmul input Hadamard. Resident-dense only for now (streaming/MoE keep Q8/Q4).
  const twoBit = !!manifest.twoBit && !stream && !moe && !frameGran;
  const rotate = twoBit && manifest.incoherent !== false;   // incoherence path rotates inputs; LDLQ κ-objects (incoherent:false) do not
  const preQuant = twoBit && !!manifest.preQuantized;        // load-direct: weights arrive ALREADY 2-bit (compiled offline) — no re-quant at load
  const nextP2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };
  const maxKp = rotate ? nextP2(Math.max(d, ff, kv_dim, n_heads * hd)) : 0;
  const qlenOf = (t) => bits === 3 ? (t.N * (t.K / 32)) * 12 : bits === 4 ? (t.N * t.K) / 2 : t.N * t.K;   // Q3 = 3 u32 (12 bytes) per 32-block
  const slenOf = (t) => t.N * (t.K / 32) * 4;

  const adapter = await navigator.gpu.requestAdapter();
  // Big-vocab models (Qwen: 151 k × d int8 ≈ 136 MB) exceed the default 128 MB
  // storage-buffer binding limit — request the adapter's max so the bind succeeds.
  const L = adapter.limits;
  const canTs = adapter.features.has("timestamp-query");   // per-pass GPU profiling (dev: window.__profile)
  const dev = await adapter.requestDevice({
    requiredFeatures: canTs ? ["timestamp-query"] : [],
    requiredLimits: {
      maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
      maxBufferSize: L.maxBufferSize,
      maxComputeWorkgroupsPerDimension: L.maxComputeWorkgroupsPerDimension,
    },
  });
  // track total GPU memory allocated (weights + KV cache + scratch) so the system
  // monitor can show — and free — exactly what this model holds on the GPU.
  let gpuBytes = 0;
  const _createBuffer = dev.createBuffer.bind(dev);
  dev.createBuffer = (desc) => { gpuBytes += desc.size || 0; return _createBuffer(desc); };
  const U = GPUBufferUsage;
  let pid = 0;
  const pipe = (code, name) => { const p = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } }); p._id = ++pid; p._name = name || "p" + pid; return p; };
  const P_mm = pipe(mmKernel(twoBit ? 2 : bits, false, q3f), "mm"), P_mmadd = pipe(mmKernel(twoBit ? 2 : bits, true, q3f), "mmadd"), P_rms = pipe(RMS, "rms"), P_rope = pipe(ROPE(ropeLit), "rope"), P_attn = pipe(ATTN, "attn"), P_sm = pipe(SILUMUL, "silu"), P_qkn = pipe(QKNORM, "qkn");
  const P_fwL = twoBit ? pipe(FWHT_LOAD, "fwht") : null, P_fwB = twoBit ? pipe(FWHT_BFLY, "fwht") : null, P_fwN = twoBit ? pipe(FWHT_NORM, "fwht") : null;
  const P_axpy = moe ? pipe(AXPY, "axpy") : null;
  // E₈ codebook tensors (fmt e8q): own pipelines + the sealed 256×8 LUT as a GPU buffer
  const hasE8 = manifest.tensors.some((t) => t.fmt === "e8q");
  const P_mmE8 = hasE8 ? pipe(mmE8Kernel(false), "mmE8") : null, P_mmE8add = hasE8 ? pipe(mmE8Kernel(true), "mmE8add") : null;
  let lutBuf = null;
  if (hasE8) {
    const lu = manifest.e8lutData; if (!lu || lu.length !== 2048) throw new Error("e8q tensors but no/bad e8lutData (need 256×8 f32)");
    lutBuf = dev.createBuffer({ size: lu.byteLength, usage: U.STORAGE | U.COPY_DST }); dev.queue.writeBuffer(lutBuf, 0, lu);
  }
  // ── per-pass GPU timestamps (dev-only; armed per-step by window.__profile, zero cost when off) ──
  let PROF = null;
  const profInit = () => { if (PROF || !canTs) return; PROF = { qs: dev.createQuerySet({ type: "timestamp", count: 4096 }), buf: dev.createBuffer({ size: 4096 * 8, usage: U.QUERY_RESOLVE | U.COPY_SRC }), stg: dev.createBuffer({ size: 4096 * 8, usage: U.MAP_READ | U.COPY_DST }), i: 0, tags: [], active: false }; };

  const sbuf = (n) => dev.createBuffer({ size: Math.max(16, n * 4), usage: U.STORAGE | U.COPY_DST | U.COPY_SRC });
  const ubuf = (arr) => { const b = dev.createBuffer({ size: 16, usage: U.UNIFORM | U.COPY_DST }); dev.queue.writeBuffer(b, 0, arr); return b; };

  // ── weights → GPU ──
  // Resident: every layer's matrices get their own GPU buffer (all live on-GPU).
  // Stream (store-as-memory): keep the layer matrices in JS and page each layer
  // into ONE reusable buffer set per token — only the working set (1 layer) is
  // ever GPU-resident, so GPU memory is O(1 layer), not O(depth).
  // MoE packs only the attention matrices per layer; the FFN is per-expert frames
  // streamed on demand. Dense packs attention + the FFN trio.
  const ROLES = moe ? ["wq", "wk", "wv", "wo"] : ["wq", "wk", "wv", "wo", "w_gate", "w_up", "w_down"];
  const W = {}, Wb = {}, R = {}, FB = {};
  let RM = null, RMscale = null;                            // single reusable "frame" buffer (frame mode)
  const padQ = (q) => { if (q.length % 4) { const p = new Uint8Array(Math.ceil(q.length / 4) * 4); p.set(q); return p; } return q; };
  // fetchTensor may be sync (wasm) or async (disk-streamed ingestion); `await`
  // handles both (await on a plain value returns it). So all of setup is async.
  const parts = async (name) => {
    const t = tmap[name], bytes = await fetchTensor(name);
    if (t.fmt === "e8q") {                                  // E₈ codebook tensor: [u16 codewords N·K/4 B (4 u16 per 32 weights)][f16 scales N·K/16 B]
      const ql = t.N * t.K / 4;
      return { q: padQ(bytes.subarray(0, ql)), sRaw: bytes.subarray(ql).slice(), N: t.N, K: t.K, e8: true };
    }
    if (preQuant) {                                         // load-direct: bytes ARE [2-bit packed (N·Kp/4)][f32 scales]
      const Kp = rotate ? nextP2(t.K) : t.K, q2 = (t.N * Kp) / 4;
      return { q: padQ(bytes.subarray(0, q2)), s: new Float32Array(bytes.buffer, bytes.byteOffset + q2, t.N * (Kp / 32)), N: t.N, K: t.K, Kp };
    }
    const qlen = qlenOf(t), slen = slenOf(t);
    const q = padQ(bytes.subarray(0, qlen)), s = new Float32Array(bytes.subarray(qlen, qlen + slen).slice().buffer);
    if (twoBit) { const r = requant2bit(q, s, t.N, t.K); return { q: r.q, s: r.s, N: t.N, K: t.K, Kp: r.Kp }; }   // requant-at-load = incoherence (LDLQ needs pre-compile)
    return { q, s, N: t.N, K: t.K };
  };
  const upW = async (name) => {
    const p = await parts(name);
    const sBytes = p.sRaw || p.s;                           // e8q scales stay raw f16 bytes; others are f32 arrays
    const qbuf = dev.createBuffer({ size: p.q.byteLength, usage: U.STORAGE | U.COPY_DST }); dev.queue.writeBuffer(qbuf, 0, p.q);
    const sbuf2 = dev.createBuffer({ size: Math.max(16, sBytes.byteLength), usage: U.STORAGE | U.COPY_DST }); dev.queue.writeBuffer(sbuf2, 0, sBytes);
    const Kp = twoBit ? p.Kp : p.K;
    W[name] = { qbuf, sbuf: sbuf2, uni: ubuf(new Uint32Array([Kp, p.N, Kp / 32, 0])), N: p.N, K: p.K, Kp, e8: !!p.e8 };
  };
  if (!frameGran) await upW("lm_head");                    // resident in resident/layer modes; TILED (played) in frame mode
  let RQ = null, RS = null, packLayout = null, packStride = 0, packQbytes = 0;
  let opfsStore = null;
  const frameMan = {};                                     // name → {off, qlen, slen, N, K} (frame layout)
  if (frameGran) {
    // FRAME PLAYER: each weight matrix is a "frame", played through ONE reusable
    // buffer sized to the largest single matrix. The frames live either in JS
    // (frame mode) or on DISK in OPFS (opfs mode — the RAM-wall break).
    const names = [];
    for (let l = 0; l < n_layers; l++) for (const role of ROLES) names.push(`l${l}.${role}`);
    names.push("lm_head");
    let mq = 0, ms = 0, off = 0;
    for (const name of names) {                            // deterministic layout (sizes from the manifest, no fetch)
      const t = tmap[name], ql = Math.ceil(qlenOf(t) / 4) * 4, sl = slenOf(t);
      frameMan[name] = { off, qlen: ql, slen: sl, N: t.N, K: t.K };
      off += ql + sl;
      if (name !== "lm_head") { mq = Math.max(mq, ql); ms = Math.max(ms, sl); }
    }
    RM = dev.createBuffer({ size: mq, usage: U.STORAGE | U.COPY_DST });
    RMscale = dev.createBuffer({ size: Math.max(16, ms), usage: U.STORAGE | U.COPY_DST });
    streamBuf = mq + Math.max(16, ms);
    if (opfs) {
      opfsStore = await openFrameStore(`qvac-${vocab}-${n_layers}-${d}-b${bits}.frames`, off);
      if (!opfsStore.ready) {                              // not on disk yet → convert + write (once)
        await opfsStore.beginWrite();
        for (const name of names) { const p = await parts(name), m = frameMan[name]; await opfsStore.write(m.off, p.q); await opfsStore.write(m.off + m.qlen, new Uint8Array(p.s.buffer, p.s.byteOffset, p.s.byteLength)); }
        await opfsStore.endWrite();
      }
    } else {                                               // frame mode: frames in JS
      for (let l = 0; l < n_layers; l++) for (const role of ROLES) { const p = await parts(`l${l}.${role}`); FB[`l${l}.${role}`] = { q: p.q, s: p.s, uni: ubuf(new Uint32Array([p.K, p.N, p.K / 32, 0])), N: p.N }; }
      FB["lm_head"] = await parts("lm_head");
    }
  } else if (stream) {
    // Pack each layer's 7 matrices into ONE q-blob + ONE scale-blob (roles laid
    // out at 256-aligned offsets — the storage-buffer binding-offset granularity).
    // Then the per-token upload is just 2 big writeBuffers/layer instead of 14
    // small ones (cuts 392 calls → 56 and makes each copy a fat, fast DMA), and
    // each role's matmul binds its sub-range. Only one layer is GPU-resident.
    // The packed bytes live in JS ("layer") or on DISK in OPFS ("opfs" — the
    // RAM-wall break); EITHER way the per-layer body is the SAME proven layerBody().
    const al = (n) => Math.ceil(n / 256) * 256;
    const qbl = (t) => Math.ceil(qlenOf(t) / 4) * 4;       // padded q length — from manifest, no fetch
    packLayout = {}; let qo = 0, so = 0;
    for (const role of ROLES) { const t = tmap[`l0.${role}`]; qo = al(qo); so = al(so); packLayout[role] = { qoff: qo, qsize: qbl(t), soff: so, ssize: slenOf(t), N: t.N, K: t.K }; qo += qbl(t); so += slenOf(t); }
    const packQ = al(qo), packS = al(so);
    RQ = dev.createBuffer({ size: packQ, usage: U.STORAGE | U.COPY_DST });
    RS = dev.createBuffer({ size: Math.max(16, packS), usage: U.STORAGE | U.COPY_DST });
    streamBuf = packQ + Math.max(16, packS);
    for (const role of ROLES) {
      const L = packLayout[role];
      R[role] = { qbuf: { buffer: RQ, offset: L.qoff, size: L.qsize }, sbuf: { buffer: RS, offset: L.soff, size: L.ssize }, uni: ubuf(new Uint32Array([L.K, L.N, L.K / 32, 0])), N: L.N };
    }
    const packLayer = async (l) => {                       // build one layer's packed (q,s) from the GGUF
      const q = new Uint8Array(packQ), s = new Uint8Array(packS);
      for (const role of ROLES) { const p = await parts(`l${l}.${role}`); q.set(p.q, packLayout[role].qoff); s.set(new Uint8Array(p.s.buffer, p.s.byteOffset, p.s.byteLength), packLayout[role].soff); }
      return { q, s };
    };
    if (opfs) {                                            // DISK-backed: page each layer's packed blob in per token
      packQbytes = packQ; packStride = packQ + packS;
      if (remote) {                                        // already on the server's disk as a .qvf → just read it via Range
        opfsStore = frameStore; prog(n_layers, n_layers, "layers");
      } else {
        opfsStore = await openFrameStore(`qvac-packed-${vocab}-${n_layers}-${d}-b${bits}.frames`, packStride * n_layers);
        if (!opfsStore.ready) {                            // not on disk yet → convert + write (once)
          await opfsStore.beginWrite();
          for (let l = 0; l < n_layers; l++) { const pk = await packLayer(l); await opfsStore.write(l * packStride, pk.q); await opfsStore.write(l * packStride + packQ, pk.s); prog(l + 1, n_layers, "layers"); }
          await opfsStore.endWrite();
        } else prog(n_layers, n_layers, "layers");
      }
    } else {                                               // JS-backed: packed blobs stay in the heap, paged in per token
      for (let l = 0; l < n_layers; l++) { Wb[l] = await packLayer(l); prog(l + 1, n_layers, "layers"); }
    }
  } else {
    for (let l = 0; l < n_layers; l++) for (const role of ROLES) await upW(`l${l}.${role}`);
  }

  const Nrm = {};
  const upN = async (name) => { const f = new Float32Array((await fetchTensor(name)).slice().buffer); const buf = dev.createBuffer({ size: Math.max(16, f.byteLength), usage: U.STORAGE | U.COPY_DST }); dev.queue.writeBuffer(buf, 0, f); Nrm[name] = buf; };
  await upN("final_norm");
  for (let l = 0; l < n_layers; l++) { await upN(`l${l}.attn_norm`); await upN(`l${l}.ffn_norm`); }
  // Qwen2 q/k/v projection biases (f32 vectors, same store as norms)
  if (attnBias) for (let l = 0; l < n_layers; l++) { await upN(`l${l}.bq`); await upN(`l${l}.bk`); await upN(`l${l}.bv`); }
  // Qwen3 per-head q/k RMSNorm weights ([hd] f32)
  if (qkNorm) for (let l = 0; l < n_layers; l++) { await upN(`l${l}.q_norm`); await upN(`l${l}.k_norm`); }

  // embed: per-block int8/nibbles + scales, kept in JS for the host-side lookup
  const eT = tmap["embed"], eb = await fetchTensor("embed"), eqlen = qlenOf(eT);
  const embedQ = eb.subarray(0, eqlen);
  const embedS = new Float32Array(eb.subarray(eqlen, eqlen + slenOf(eT)).slice().buffer);

  // ── scratch + KV cache (GPU-resident) ──
  // The query/attention dim is n_heads·hd, which can EXCEED the hidden d (e.g.
  // Qwen3-30B-A3B: 32·128=4096 vs d=2048). q and the attn output (wo's input) must
  // be sized by q_dim, not d — else the wq matmul overflows a too-small buffer.
  const q_dim = n_heads * hd;
  const B = { x: sbuf(d), normed: sbuf(d), q: sbuf(q_dim), k: sbuf(kv_dim), v: sbuf(kv_dim), attn: sbuf(q_dim), attn_out: sbuf(d), h: sbuf(d), normed2: sbuf(d), gate: sbuf(ff), up: sbuf(ff), hid: sbuf(ff), mlp: sbuf(d), cur: sbuf(d), logits: sbuf(vocab) };
  const staging = dev.createBuffer({ size: vocab * 4, usage: U.MAP_READ | U.COPY_DST });
  const kcache = [], vcache = [];
  for (let l = 0; l < n_layers; l++) { kcache.push(sbuf(cap * kv_dim)); vcache.push(sbuf(cap * kv_dim)); }
  const uDim = ubuf(new Uint32Array([d, 0, 0, 0])), uFF = ubuf(new Uint32Array([ff, 0, 0, 0]));
  const uRopeQ = ubuf(new Uint32Array([n_heads, hd, 0, 0])), uRopeK = ubuf(new Uint32Array([n_kv_heads, hd, 0, 0])), uAttn = ubuf(new Uint32Array([n_heads, n_kv_heads, hd, 0]));
  const uQkn = ubuf(new Uint32Array([n_heads, hd, 0, 0])); // QK-Norm (P.y=hd; head count from dispatch)
  const uLm = frameGran ? ubuf(new Uint32Array([d, 0, d / 32, 0])) : null; // tiled lm_head: [K=d, rows, nblk, base]
  const uFr = opfs ? ubuf(new Uint32Array([0, 0, 0, 0])) : null;            // shared per-frame uniform (rewritten per matrix)

  // ── MoE: router (CPU), per-expert GPU buffers, expert streamer + cache ──
  // The router picks n_used of n_experts per token (CPU top-k off a tiny matmul);
  // only those experts' weights are streamed (frameStore.readExpert) and uploaded
  // into ONE reusable gate/up/down buffer set. Bytes/token ≈ n_used/n_experts of FFN.
  let routerCPU = null, stagingD = null, ExpQ = null, ExpS = null, uMoeIn = null, uMoeDn = null;
  const expCache = new Map(); let expBytesCached = 0; const expInflight = new Map();
  if (moe) {
    routerCPU = [];
    for (let l = 0; l < n_layers; l++) routerCPU.push(new Float32Array((await fetchTensor(`l${l}.router`)).slice().buffer)); // [nExp*d] per layer
    stagingD = dev.createBuffer({ size: d * 4, usage: U.MAP_READ | U.COPY_DST });
    const eq = (bits === 4 ? (ff * d) / 2 : ff * d), es = (ff * d / 32) * 4;     // one expert matrix's q / scale bytes
    ExpQ = { gate: sbuf(eq / 4), up: sbuf(eq / 4), down: sbuf(eq / 4) };          // sbuf takes element count → *4 bytes
    ExpS = { gate: sbuf(es / 4), up: sbuf(es / 4), down: sbuf(es / 4) };
    uMoeIn = ubuf(new Uint32Array([d, ff, d / 32, 0]));     // gate/up: K=d, N=ff
    uMoeDn = ubuf(new Uint32Array([ff, d, ff / 32, 0]));    // down:   K=ff, N=d
    var uAxpy = ubuf(new Uint32Array([d, 0, 0, 0]));        // AXPY: [n=d, f32bits(weight)] (weight rewritten per expert)
  }
  // Stream + cache one expert role frame ([q][scales]); returns {q,s} Uint8Arrays.
  const readExpert = async (l, e, role) => {
    const key = (l * nExp + e) * 3 + { gate: 0, up: 1, down: 2 }[role];
    if (expCache.has(key)) return expCache.get(key);
    if (expInflight.has(key)) return expInflight.get(key);
    const eq = (bits === 4 ? (ff * d) / 2 : ff * d);
    const p = Promise.resolve(frameStore.readExpert(l, e, role)).then((b) => {
      expInflight.delete(key);
      const v = { q: b.subarray(0, eq), s: b.subarray(eq) };
      expCache.set(key, v); expBytesCached += b.byteLength;
      const budget = Math.max(cacheBudget, (nUsed * 3 + 4) * b.byteLength);
      if (expBytesCached > budget) for (const k of expCache.keys()) { if (expBytesCached <= budget) break; const old = expCache.get(k); expBytesCached -= old.q.byteLength + old.s.byteLength; expCache.delete(k); }
      return v;
    });
    expInflight.set(key, p); return p;
  };

  // bind groups are stable across steps (same buffers) → build once, cache by key
  let bid = 0;
  const tag = (b) => { if (b._id === undefined) b._id = ++bid; return b; };
  const bgCache = new Map();
  const pass = (enc, pipeline, bufs, groups) => {
    let key = "p" + pipeline._id;
    // each entry is a GPUBuffer, or a sub-range {buffer, offset, size} (batched streaming)
    const entries = bufs.map((b, i) => {
      if (b && b.buffer) { key += `:${tag(b.buffer)._id}@${b.offset || 0}`; return { binding: i, resource: { buffer: b.buffer, offset: b.offset || 0, size: b.size } }; }
      key += ":" + tag(b)._id; return { binding: i, resource: { buffer: b } };
    });
    let bg = bgCache.get(key);
    if (!bg) { bg = dev.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }); bgCache.set(key, bg); }
    let desc;                                                       // profiling: timestamp this pass (lm_head's 2D grid tagged apart)
    if (PROF && PROF.active && PROF.i + 2 <= 4096) { desc = { timestampWrites: { querySet: PROF.qs, beginningOfPassWriteIndex: PROF.i, endOfPassWriteIndex: PROF.i + 1 } }; PROF.tags.push(pipeline._name + (Array.isArray(groups) ? ":lm" : "")); PROF.i += 2; }
    const p = enc.beginComputePass(desc);
    p.setPipeline(pipeline);
    p.setBindGroup(0, bg);
    if (Array.isArray(groups)) p.dispatchWorkgroups(groups[0], groups[1]); else p.dispatchWorkgroups(groups);
    p.end();
  };
  // N output rows → 2D grid (x ≤ 65535, the WebGPU per-dimension limit); the
  // kernel reconstructs n = y*65535 + x. Needed for Qwen's 151 k vocab lm_head.
  const grid = (N) => N > 65535 ? [65535, Math.ceil(N / 65535)] : N;
  // native-2-bit: rotate the matmul input into `rot` (FWHT over Kp), then the 2-bit GEMV reads `rot`.
  let rot = null; const signBufs = new Map(), fwhtUnis = new Map();
  const wgN = (n) => Math.ceil(n / 256);
  const fwUni = (key, arr) => { let u = fwhtUnis.get(key); if (!u) { u = ubuf(arr); fwhtUnis.set(key, u); } return u; };
  const fwhtRotate = (enc, xb, K, Kp) => {                 // x′ = FWHT(sign ⊙ pad(x)) → rot, in place over Kp
    if (!rot) rot = sbuf(maxKp);
    let sg = signBufs.get(Kp); if (!sg) { const a = signsFor(Kp); sg = dev.createBuffer({ size: a.byteLength, usage: U.STORAGE | U.COPY_DST }); dev.queue.writeBuffer(sg, 0, a); signBufs.set(Kp, sg); }
    pass(enc, P_fwL, [xb, sg, rot, fwUni("L" + K + "_" + Kp, new Uint32Array([K, Kp, 0, 0]))], wgN(Kp));
    for (let len = 1; len < Kp; len <<= 1) pass(enc, P_fwB, [rot, fwUni("B" + Kp + "_" + len, new Uint32Array([Kp, len, 0, 0]))], wgN(Kp >> 1));
    pass(enc, P_fwN, [rot, fwUni("N" + Kp, new Uint32Array([Kp, 0, 0, 0]))], wgN(Kp));
    return rot;
  };
  const mmW = (enc, xb, ws, ob) => ws.e8
    ? pass(enc, P_mmE8, [xb, ws.qbuf, ws.sbuf, lutBuf, ob, ws.uni], grid(ws.N))
    : pass(enc, P_mm, [rotate ? fwhtRotate(enc, xb, ws.K, ws.Kp) : xb, ws.qbuf, ws.sbuf, ob, ws.uni], grid(ws.N));
  const mmAddW = (enc, xb, ws, r, ob) => ws.e8
    ? pass(enc, P_mmE8add, [xb, ws.qbuf, ws.sbuf, lutBuf, r, ob, ws.uni], grid(ws.N))
    : pass(enc, P_mmadd, [rotate ? fwhtRotate(enc, xb, ws.K, ws.Kp) : xb, ws.qbuf, ws.sbuf, r, ob, ws.uni], grid(ws.N));
  const rms = (enc, xb, gname, ob) => pass(enc, P_rms, [xb, Nrm[gname], ob, uDim], 1);

  // one transformer layer's passes; `ws(role)` returns the role's weight-set
  // (resident = W[`l.role`], stream = the reusable R[role]). Returns B.cur.
  // `up` overrides the position-dependent bindings for batched decode: {ropeQ, ropeK, attn, pos}.
  function layerBody(enc, l, cur, ws, up = null) {
    const _uRopeQ = up ? up.ropeQ : uRopeQ, _uRopeK = up ? up.ropeK : uRopeK, _uAttn = up ? up.attn : uAttn, _pos = up ? up.pos : pos;
    return layerBodyU(enc, l, cur, ws, _uRopeQ, _uRopeK, _uAttn, _pos);
  }
  function layerBodyU(enc, l, cur, ws, uRopeQ, uRopeK, uAttn, pos) {
    rms(enc, cur, `l${l}.attn_norm`, B.normed);
    if (_calib) enc.copyBufferToBuffer(B.normed, 0, snapBuf, l * d * 4, d * 4);   // calibration: snapshot this layer's attention input (for LDLQ Hessian)
    if (attnBias) {
      mmAddW(enc, B.normed, ws("wq"), Nrm[`l${l}.bq`], B.q);
      mmAddW(enc, B.normed, ws("wk"), Nrm[`l${l}.bk`], B.k);
      mmAddW(enc, B.normed, ws("wv"), Nrm[`l${l}.bv`], B.v);
    } else {
      mmW(enc, B.normed, ws("wq"), B.q);
      mmW(enc, B.normed, ws("wk"), B.k);
      mmW(enc, B.normed, ws("wv"), B.v);
    }
    if (qkNorm) {
      pass(enc, P_qkn, [B.q, Nrm[`l${l}.q_norm`], uQkn], n_heads);
      pass(enc, P_qkn, [B.k, Nrm[`l${l}.k_norm`], uQkn], n_kv_heads);
    }
    pass(enc, P_rope, [B.q, uRopeQ], Math.ceil(n_heads * (hd / 2) / 64));
    pass(enc, P_rope, [B.k, uRopeK], Math.ceil(n_kv_heads * (hd / 2) / 64));
    enc.copyBufferToBuffer(B.k, 0, kcache[l], pos * kv_dim * 4, kv_dim * 4);
    enc.copyBufferToBuffer(B.v, 0, vcache[l], pos * kv_dim * 4, kv_dim * 4);
    pass(enc, P_attn, [B.q, kcache[l], vcache[l], B.attn, uAttn], n_heads);
    mmAddW(enc, B.attn, ws("wo"), cur, B.h);                // h = attn·Wo + residual
    rms(enc, B.h, `l${l}.ffn_norm`, B.normed2);
    if (_calib) enc.copyBufferToBuffer(B.normed2, 0, snapBuf, (n_layers + l) * d * 4, d * 4);   // calibration: snapshot this layer's MLP input (for LDLQ)
    mmW(enc, B.normed2, ws("w_gate"), B.gate);
    mmW(enc, B.normed2, ws("w_up"), B.up);
    pass(enc, P_sm, [B.gate, B.up, B.hid, uFF], Math.ceil(ff / 64));
    mmAddW(enc, B.hid, ws("w_down"), B.h, B.cur);           // cur = mlp·Wdown + residual
    return B.cur;
  }

  let pos = 0, cached = [], lastLogits = null, timing = null;

  // ── streamed-layer cache + prefetch pipeline (opfs / remote) ──
  // The layer access pattern is fully predictable (0..n_layers every token), so we
  // prefetch ahead and overlap the storage→host read with GPU compute of earlier
  // layers. A bounded RAM cache keeps as many layers resident as the budget allows
  // (a model ≤ budget runs warm with zero re-fetch; a bigger model streams the tail,
  // RAM stays bounded). cacheBudget = bytes; 0 = no cache (pure stream).
  const layerCache = new Map();      // layer → packed Uint8Array
  const inflight = new Map();        // layer → Promise (dedupe concurrent reads)
  let cacheBytes = 0;
  const PREFETCH = 4;                // read-ahead depth (concurrent reads in flight)
  // Effective budget is at least the prefetch window, so prefetched buffers survive
  // until consumed even in pure-stream (budget 0) mode. A larger cacheBudget keeps
  // more layers warm across tokens (a model ≤ budget runs with no re-fetch).
  const effBudget = () => Math.max(cacheBudget, (PREFETCH + 2) * packStride);
  const getLayer = (l) => {
    if (layerCache.has(l)) return Promise.resolve(layerCache.get(l));
    if (inflight.has(l)) return inflight.get(l);
    const p = Promise.resolve(opfsStore.read(l * packStride, packStride)).then((buf) => {
      inflight.delete(l); layerCache.set(l, buf); cacheBytes += buf.byteLength;
      return buf;
    });
    inflight.set(l, p);
    return p;
  };
  const evictBelow = (l) => {        // drop already-consumed layers once over budget
    const b = effBudget();
    if (cacheBytes <= b) return;
    for (const k of layerCache.keys()) {
      if (cacheBytes <= b) break;
      if (k < l) { cacheBytes -= layerCache.get(k).byteLength; layerCache.delete(k); }
    }
  };

  // Atlas-Probe extension (additive, off by default): when _capHidden is an array, each step
  // reads back B.normed — the final-layer hidden state (post final_norm, the vector fed to lm_head),
  // the model's contextual representation of the token — for fingerprinting. Inert during decode.
  let _capHidden = null, hidStaging = null, _calib = null, snapBuf = null, snapStg = null;
  async function step(token, noRead = false) {                     // noRead: leave logits ON the GPU (decode()'s fast path; resident-dense only)
    const tE = performance.now();
    if (typeof window !== "undefined" && window.__profile) { profInit(); if (PROF) { PROF.active = true; PROF.i = 0; PROF.tags = []; } }
    else if (PROF) PROF.active = false;
    // embed lookup (CPU, per-block dequant) → x
    const x = new Float32Array(d);
    const o = token * d, sb = token * (d / 32);
    if (bits === 4) {
      for (let i = 0; i < d; i++) { const gg = o + i; const nib = (embedQ[gg >> 1] >> ((gg & 1) * 4)) & 0xf; x[i] = (nib - 8) * embedS[sb + (i >> 5)]; }
    } else if (bits === 3 && q3f) {                           // Q3 FIELD embed lookup (mirrors the q3f kernel unpack)
      const eq32 = new Uint32Array(embedQ.buffer, embedQ.byteOffset, embedQ.byteLength >> 2), bb = token * (d / 32);
      for (let i = 0; i < d; i++) {
        const bp = (bb + (i >> 5)) * 3, j = i & 31; let q;
        if (j < 10) q = (eq32[bp] >>> (j * 3)) & 7;
        else if (j < 20) q = (eq32[bp + 1] >>> ((j - 10) * 3)) & 7;
        else if (j < 30) q = (eq32[bp + 2] >>> ((j - 20) * 3)) & 7;
        else { const sp = (eq32[bp] >>> 30) | ((eq32[bp + 1] >>> 30) << 2) | ((eq32[bp + 2] >>> 30) << 4); q = j === 30 ? sp & 7 : (sp >>> 3) & 7; }
        x[i] = (q - 3) * embedS[sb + (i >> 5)];
      }
    } else if (bits === 3) {                                  // Q3 bit-plane embed lookup
      const eq32 = new Uint32Array(embedQ.buffer, embedQ.byteOffset, embedQ.byteLength >> 2), bb = token * (d / 32);
      for (let i = 0; i < d; i++) { const bp = (bb + (i >> 5)) * 3, j = i & 31, q = ((eq32[bp] >>> j) & 1) | (((eq32[bp + 1] >>> j) & 1) << 1) | (((eq32[bp + 2] >>> j) & 1) << 2); x[i] = (q - 3) * embedS[sb + (i >> 5)]; }
    } else {
      for (let i = 0; i < d; i++) x[i] = s8(embedQ[o + i]) * embedS[sb + (i >> 5)];
    }
    dev.queue.writeBuffer(B.x, 0, x);
    dev.queue.writeBuffer(uRopeQ, 0, new Uint32Array([n_heads, hd, pos, 0]));
    dev.queue.writeBuffer(uRopeK, 0, new Uint32Array([n_kv_heads, hd, pos, 0]));
    dev.queue.writeBuffer(uAttn, 0, new Uint32Array([n_heads, n_kv_heads, hd, pos]));

    const tS = performance.now();
    let cur = B.x;
    if (moe) {
      // MoE forward: attention (packed, prefetched) + per-token expert subset. Only
      // the n_used experts the router picks are streamed/uploaded → bytes/token ≈
      // n_used/n_experts of the FFN, so a huge MoE costs ~its active params/token.
      if (opfs) for (let l = 0; l < Math.min(PREFETCH, n_layers); l++) getLayer(l);
      for (let l = 0; l < n_layers; l++) {
        if (opfs) { const buf = await getLayer(l); if (l + PREFETCH < n_layers) getLayer(l + PREFETCH); dev.queue.writeBuffer(RQ, 0, buf.subarray(0, packQbytes)); dev.queue.writeBuffer(RS, 0, buf.subarray(packQbytes)); evictBelow(l); }
        else { dev.queue.writeBuffer(RQ, 0, Wb[l].q); dev.queue.writeBuffer(RS, 0, Wb[l].s); }
        const R_ = (role) => R[role];
        // attention (+ residual into B.h), then ffn_norm → B.normed2
        let enc = dev.createCommandEncoder();
        rms(enc, cur, `l${l}.attn_norm`, B.normed);
        mmW(enc, B.normed, R_("wq"), B.q); mmW(enc, B.normed, R_("wk"), B.k); mmW(enc, B.normed, R_("wv"), B.v);
        const DBG = (typeof window !== "undefined") ? window : {};
        // OLMoE: full-vector q/k RMSNorm. NOT in place (B.normed is free after the q/k/v
        // matmuls) — an in-place storage read-write RMS misbehaves on this driver.
        if (qkFull && !DBG.__skipQKN) {
          rms(enc, B.q, `l${l}.q_norm`, B.normed); enc.copyBufferToBuffer(B.normed, 0, B.q, 0, d * 4);
          rms(enc, B.k, `l${l}.k_norm`, B.normed); enc.copyBufferToBuffer(B.normed, 0, B.k, 0, kv_dim * 4);
        }
        else if (qkNorm) { pass(enc, P_qkn, [B.q, Nrm[`l${l}.q_norm`], uQkn], n_heads); pass(enc, P_qkn, [B.k, Nrm[`l${l}.k_norm`], uQkn], n_kv_heads); }
        pass(enc, P_rope, [B.q, uRopeQ], Math.ceil(n_heads * (hd / 2) / 64));
        pass(enc, P_rope, [B.k, uRopeK], Math.ceil(n_kv_heads * (hd / 2) / 64));
        enc.copyBufferToBuffer(B.k, 0, kcache[l], pos * kv_dim * 4, kv_dim * 4);
        enc.copyBufferToBuffer(B.v, 0, vcache[l], pos * kv_dim * 4, kv_dim * 4);
        pass(enc, P_attn, [B.q, kcache[l], vcache[l], B.attn, uAttn], n_heads);
        mmAddW(enc, B.attn, R_("wo"), cur, B.h);               // h = attn·Wo + residual
        rms(enc, B.h, `l${l}.ffn_norm`, B.normed2);
        enc.copyBufferToBuffer(B.normed2, 0, stagingD, 0, d * 4);
        dev.queue.submit([enc.finish()]);
        // router (CPU): top-k experts off the small d→n_experts matmul, softmax weights
        await stagingD.mapAsync(GPUMapMode.READ);
        const nf = new Float32Array(stagingD.getMappedRange().slice(0)); stagingD.unmap();
        const rw = routerCPU[l], rl = new Float32Array(nExp);
        for (let e = 0; e < nExp; e++) { let s = 0; const base = e * d; for (let j = 0; j < d; j++) s += nf[j] * rw[base + j]; rl[e] = s; }
        const idx = Array.from({ length: nExp }, (_, i) => i).sort((a, b) => rl[b] - rl[a]).slice(0, nUsed);
        if (DBG.__expLog) for (const e of idx) DBG.__expLog.push(l * nExp + e);   // (layer,expert) activations, in order — reuse analysis
        let mx = -1e30; for (const e of idx) if (rl[e] > mx) mx = rl[e];
        let den = 0; const wt = new Map(); for (const e of idx) { const ex = Math.exp(rl[e] - mx); wt.set(e, ex); den += ex; }
        for (const e of idx) wt.set(e, wt.get(e) / den);
        // accumulate experts into B.cur (init = residual h)
        const encI = dev.createCommandEncoder(); encI.copyBufferToBuffer(B.h, 0, B.cur, 0, d * 4); dev.queue.submit([encI.finish()]);
        if (DBG.__skipExperts) { cur = B.cur; continue; }   // debug: residual only (no FFN)
        for (const e of idx) { readExpert(l, e, "gate"); readExpert(l, e, "up"); readExpert(l, e, "down"); } // prefetch the chosen experts
        for (const e of idx) {
          const [g, u, dn] = await Promise.all([readExpert(l, e, "gate"), readExpert(l, e, "up"), readExpert(l, e, "down")]);
          dev.queue.writeBuffer(ExpQ.gate, 0, g.q); dev.queue.writeBuffer(ExpS.gate, 0, g.s);
          dev.queue.writeBuffer(ExpQ.up, 0, u.q); dev.queue.writeBuffer(ExpS.up, 0, u.s);
          dev.queue.writeBuffer(ExpQ.down, 0, dn.q); dev.queue.writeBuffer(ExpS.down, 0, dn.s);
          dev.queue.writeBuffer(uAxpy, 0, new Uint32Array([d, fbits(wt.get(e)), 0, 0]));
          const enc3 = dev.createCommandEncoder();
          mmW(enc3, B.normed2, { qbuf: ExpQ.gate, sbuf: ExpS.gate, uni: uMoeIn, N: ff }, B.gate);
          mmW(enc3, B.normed2, { qbuf: ExpQ.up, sbuf: ExpS.up, uni: uMoeIn, N: ff }, B.up);
          pass(enc3, P_sm, [B.gate, B.up, B.hid, uFF], Math.ceil(ff / 64));
          mmW(enc3, B.hid, { qbuf: ExpQ.down, sbuf: ExpS.down, uni: uMoeDn, N: d }, B.mlp);
          pass(enc3, P_axpy, [B.cur, B.mlp, uAxpy], Math.ceil(d / 64));   // B.cur += w_e · expert_out
          dev.queue.submit([enc3.finish()]);
        }
        cur = B.cur;
      }
      const encF = dev.createCommandEncoder();
      rms(encF, cur, "final_norm", B.normed);
      mmW(encF, B.normed, W["lm_head"], B.logits);
      encF.copyBufferToBuffer(B.logits, 0, staging, 0, vocab * 4);
      dev.queue.submit([encF.finish()]);
    } else if (frameGran) {
      // Play the model: page ONE matrix into the frame buffer, run its matmul,
      // submit, repeat. A weight-matmul's submit must flush before the next frame
      // overwrites the buffer (queue order makes the reuse safe). Non-weight ops
      // (norm/rope/attn/silu) ride along in the current encoder.
      let enc = dev.createCommandEncoder();
      // play a frame: flush the encoder (so reuse is safe), then load the matrix
      // from JS (frame) or DISK (opfs) into the frame buffer. opfs read is async.
      const play = async (name) => {
        dev.queue.submit([enc.finish()]); enc = dev.createCommandEncoder();
        if (opfs) { const m = frameMan[name], buf = await opfsStore.read(m.off, m.qlen + m.slen); dev.queue.writeBuffer(RM, 0, buf.subarray(0, m.qlen)); dev.queue.writeBuffer(RMscale, 0, buf.subarray(m.qlen)); dev.queue.writeBuffer(uFr, 0, new Uint32Array([m.K, m.N, m.K / 32, 0])); return { qbuf: RM, sbuf: RMscale, uni: uFr, N: m.N }; }
        const p = FB[name]; dev.queue.writeBuffer(RM, 0, p.q); dev.queue.writeBuffer(RMscale, 0, p.s); return { qbuf: RM, sbuf: RMscale, uni: p.uni, N: p.N };
      };
      for (let l = 0; l < n_layers; l++) {
        rms(enc, cur, `l${l}.attn_norm`, B.normed);
        let w = await play(`l${l}.wq`); if (attnBias) mmAddW(enc, B.normed, w, Nrm[`l${l}.bq`], B.q); else mmW(enc, B.normed, w, B.q);
        if (qkNorm) pass(enc, P_qkn, [B.q, Nrm[`l${l}.q_norm`], uQkn], n_heads);
        pass(enc, P_rope, [B.q, uRopeQ], Math.ceil(n_heads * (hd / 2) / 64));
        w = await play(`l${l}.wk`); if (attnBias) mmAddW(enc, B.normed, w, Nrm[`l${l}.bk`], B.k); else mmW(enc, B.normed, w, B.k);
        if (qkNorm) pass(enc, P_qkn, [B.k, Nrm[`l${l}.k_norm`], uQkn], n_kv_heads);
        pass(enc, P_rope, [B.k, uRopeK], Math.ceil(n_kv_heads * (hd / 2) / 64));
        enc.copyBufferToBuffer(B.k, 0, kcache[l], pos * kv_dim * 4, kv_dim * 4);
        w = await play(`l${l}.wv`); if (attnBias) mmAddW(enc, B.normed, w, Nrm[`l${l}.bv`], B.v); else mmW(enc, B.normed, w, B.v);
        enc.copyBufferToBuffer(B.v, 0, vcache[l], pos * kv_dim * 4, kv_dim * 4);
        pass(enc, P_attn, [B.q, kcache[l], vcache[l], B.attn, uAttn], n_heads);
        w = await play(`l${l}.wo`); mmAddW(enc, B.attn, w, cur, B.h);
        rms(enc, B.h, `l${l}.ffn_norm`, B.normed2);
        w = await play(`l${l}.w_gate`); mmW(enc, B.normed2, w, B.gate);
        w = await play(`l${l}.w_up`); mmW(enc, B.normed2, w, B.up);
        pass(enc, P_sm, [B.gate, B.up, B.hid, uFF], Math.ceil(ff / 64));
        w = await play(`l${l}.w_down`); mmAddW(enc, B.hid, w, B.h, B.cur);
        cur = B.cur;
      }
      rms(enc, cur, "final_norm", B.normed);
      // PLAY the lm_head in row-tiles through the same frame buffer — not resident.
      const lm = opfs ? null : FB["lm_head"], lmM = frameMan["lm_head"];
      const rowQ = bits === 4 ? d / 2 : d, rowS = (d / 32) * 4, T = Math.floor(RM.size / rowQ);
      for (let v0 = 0; v0 < vocab; v0 += T) {
        const rows = Math.min(T, vocab - v0);
        dev.queue.submit([enc.finish()]); enc = dev.createCommandEncoder();
        if (opfs) {
          dev.queue.writeBuffer(RM, 0, await opfsStore.read(lmM.off + v0 * rowQ, rows * rowQ));
          dev.queue.writeBuffer(RMscale, 0, await opfsStore.read(lmM.off + lmM.qlen + v0 * rowS, rows * rowS));
        } else {
          dev.queue.writeBuffer(RM, 0, lm.q.subarray(v0 * rowQ, (v0 + rows) * rowQ));
          dev.queue.writeBuffer(RMscale, 0, new Uint8Array(lm.s.buffer, lm.s.byteOffset + v0 * rowS, rows * rowS));
        }
        dev.queue.writeBuffer(uLm, 0, new Uint32Array([d, rows, d / 32, v0]));
        pass(enc, P_mm, [B.normed, RM, RMscale, B.logits, uLm], grid(rows));
      }
      enc.copyBufferToBuffer(B.logits, 0, staging, 0, vocab * 4);
      dev.queue.submit([enc.finish()]);
    } else if (stream) {
      // page each layer's matrices into the reusable buffers, run that layer,
      // submit, repeat — only one layer is GPU-resident at a time. Buffer reuse
      // is safe: the queue runs writeBuffer(L+1) only after submit(L) finishes.
      // Source is JS heap ("layer") or DISK ("opfs"/"remote"). For disk sources we
      // PREFETCH a window of layers ahead so the storage→host read overlaps the GPU
      // compute of earlier layers (the access pattern is fully predictable), and a
      // bounded RAM cache serves warm layers without re-fetching.
      if (opfs) for (let l = 0; l < Math.min(PREFETCH, n_layers); l++) getLayer(l);
      for (let l = 0; l < n_layers; l++) {
        if (opfs) {                                        // page this layer's packed blob off DISK (prefetched)
          const buf = await getLayer(l);
          if (l + PREFETCH < n_layers) getLayer(l + PREFETCH); // keep the window full
          dev.queue.writeBuffer(RQ, 0, buf.subarray(0, packQbytes));
          dev.queue.writeBuffer(RS, 0, buf.subarray(packQbytes));
          evictBelow(l);
        } else {
          dev.queue.writeBuffer(RQ, 0, Wb[l].q);           // one fat DMA for the whole layer's matrices
          dev.queue.writeBuffer(RS, 0, Wb[l].s);           // + one for all its scales
        }
        const enc = dev.createCommandEncoder();
        cur = layerBody(enc, l, cur, (role) => R[role]);
        dev.queue.submit([enc.finish()]);
      }
      const encF = dev.createCommandEncoder();
      rms(encF, cur, "final_norm", B.normed);
      mmW(encF, B.normed, W["lm_head"], B.logits);
      encF.copyBufferToBuffer(B.logits, 0, staging, 0, vocab * 4);
      dev.queue.submit([encF.finish()]);
    } else {
      const enc = dev.createCommandEncoder();
      for (let l = 0; l < n_layers; l++) cur = layerBody(enc, l, cur, (role) => W[`l${l}.${role}`]);
      rms(enc, cur, "final_norm", B.normed);
      mmW(enc, B.normed, W["lm_head"], B.logits);
      if (!noRead) enc.copyBufferToBuffer(B.logits, 0, staging, 0, vocab * 4);
      dev.queue.submit([enc.finish()]);
    }
    if (noRead) { timing = { encode: tS - tE, exec: performance.now() - tS }; pos++; return null; }
    await staging.mapAsync(GPUMapMode.READ);
    const logits = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    if (PROF && PROF.active && PROF.i > 0) {                        // resolve + aggregate per-pipeline GPU ns → window.__profileData
      const e = dev.createCommandEncoder(); e.resolveQuerySet(PROF.qs, 0, PROF.i, PROF.buf, 0); e.copyBufferToBuffer(PROF.buf, 0, PROF.stg, 0, PROF.i * 8); dev.queue.submit([e.finish()]);
      await PROF.stg.mapAsync(GPUMapMode.READ);
      const ts = new BigInt64Array(PROF.stg.getMappedRange().slice(0)); PROF.stg.unmap();
      const agg = {}; let sum = 0, t0 = ts[0], t1 = ts[PROF.i - 1];
      for (let k = 0; k < PROF.i; k += 2) { const ms = Number(ts[k + 1] - ts[k]) / 1e6; const tg = PROF.tags[k >> 1]; (agg[tg] = agg[tg] || { ms: 0, n: 0 }).ms += ms; agg[tg].n++; sum += ms; }
      window.__profileData = { passes: agg, passSumMs: sum, gpuSpanMs: Number(t1 - t0) / 1e6, nPasses: PROF.i >> 1 };
    }
    if (_capHidden) {                                       // Atlas-Probe: read back the final hidden state for this token
      hidStaging = hidStaging || dev.createBuffer({ size: d * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const e2 = dev.createCommandEncoder(); e2.copyBufferToBuffer(B.normed, 0, hidStaging, 0, d * 4); dev.queue.submit([e2.finish()]);
      await hidStaging.mapAsync(GPUMapMode.READ); _capHidden.push(Array.from(new Float32Array(hidStaging.getMappedRange().slice(0)))); hidStaging.unmap();
    }
    timing = { encode: tS - tE, exec: performance.now() - tS };
    pos++;
    return logits;
  }

  function reset() { pos = 0; cached = []; lastLogits = null; }

  async function sync(tokens) {
    let p = 0;
    while (p < cached.length && p < tokens.length && cached[p] === tokens[p]) p++;
    if (p < cached.length) { reset(); p = 0; }
    if (p === tokens.length && lastLogits === null && tokens.length > 0) { reset(); p = 0; }   // decode() ended on EOS (logits left penalized on-GPU) — re-derive for raw-logits callers
    for (let i = p; i < tokens.length; i++) { lastLogits = await step(tokens[i]); cached.push(tokens[i]); }
  }

  function argmax(a) { let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[bi]) bi = i; return bi; }

  // Greedy decode with a repetition penalty (deterministic → a teleported mind
  // still continues identically). Penalizing recently-seen tokens breaks the
  // greedy loops a small base model otherwise falls into.
  async function generate(prompt, maxNew, repPenalty = 1.3) {
    await sync(prompt);
    let logits = lastLogits, seq = prompt.slice();
    for (let n = 0; n < maxNew; n++) {
      if (seq.length >= cap) break;
      const pen = logits.slice();                       // keep cached logits raw
      for (const id of new Set(seq.slice(Math.max(0, seq.length - 64)))) pen[id] = Math.fround(pen[id] > 0 ? pen[id] / repPenalty : pen[id] * repPenalty);   // f32 like the GPU head — heads must tie-break identically
      const next = argmax(pen);
      if (next === eos) break;                          // EOS → stop
      seq.push(next);
      logits = await step(next);
      lastLogits = logits;
      cached.push(next);
    }
    return seq;
  }

  // BATCHED GPU greedy decode: the whole [penalty → argmax → append → embed → forward] chain runs
  // ON the GPU for BATCH tokens per submit — the token ids live in a GPU seq-ring, the embed lookup
  // is a kernel, and per-position uniforms are prewritten (positions are deterministic). ONE fence
  // per BATCH tokens instead of per token: the measured ~20 ms/token submit/fence tax drops ~6×.
  // Greedy semantics match generate() exactly (same penalty formula over the last-64 unique window
  // — PENALTY2 dedups by first occurrence — and the same first-max argmax tie-break).
  let DEC = null;
  const BATCH = 6;
  async function decode(prompt, maxNew, repPenalty = 1.3) {
    if (stream || frameGran || moe || (bits === 3 && !q3f)) return generate(prompt, maxNew, repPenalty);   // GPU-embed variants cover q3f/q4/q8
    if (!DEC) {
      const mk = (n) => Array.from({ length: BATCH }, () => ubuf(new Uint32Array(4)));
      const eqB = dev.createBuffer({ size: embedQ.byteLength, usage: U.STORAGE | U.COPY_DST });
      dev.queue.writeBuffer(eqB, 0, embedQ.buffer, embedQ.byteOffset, embedQ.byteLength);
      const esB = dev.createBuffer({ size: embedS.byteLength, usage: U.STORAGE | U.COPY_DST });
      dev.queue.writeBuffer(esB, 0, embedS.buffer, embedS.byteOffset, embedS.byteLength);
      DEC = {
        pen2: pipe(PENALTY2, "pen2"), a1: pipe(ARGMAX1, "amax1"), a2: pipe(ARGMAX2, "amax2"),
        app: pipe(APPEND, "append"), emb: pipe(EMBED(bits, q3f), "embed"),
        eqB, esB, ring: dev.createBuffer({ size: Math.max(cap, 1024) * 4, usage: U.STORAGE | U.COPY_DST | U.COPY_SRC }),
        uA1: ubuf(new Uint32Array([vocab, 0, 0, 0])), tmp: sbuf(512),
        out: dev.createBuffer({ size: 16, usage: U.STORAGE | U.COPY_SRC }),
        stg: dev.createBuffer({ size: BATCH * 4, usage: U.MAP_READ | U.COPY_DST }),
        uP: mk(), uE: mk(), uRQ: mk(), uRK: mk(), uA: mk(),
      };
    }
    await sync(prompt);
    const seq = prompt.slice();
    dev.queue.writeBuffer(DEC.ring, 0, new Uint32Array(seq));      // ring ← current seq (penalty window + embed source)
    let done = false;
    while (!done && seq.length - prompt.length < maxNew && seq.length < cap) {
      const n = Math.min(BATCH, maxNew - (seq.length - prompt.length), cap - seq.length);
      const base = seq.length, pos0 = pos;
      for (let k = 0; k < n; k++) {                                // prewritten per-step uniforms (queued writes, no fence)
        dev.queue.writeBuffer(DEC.uP[k], 0, new Uint32Array([base + k, fbits(repPenalty), 0, 0]));
        dev.queue.writeBuffer(DEC.uE[k], 0, new Uint32Array([base + k, d, 0, 0]));
        dev.queue.writeBuffer(DEC.uRQ[k], 0, new Uint32Array([n_heads, hd, pos0 + k, 0]));
        dev.queue.writeBuffer(DEC.uRK[k], 0, new Uint32Array([n_kv_heads, hd, pos0 + k, 0]));
        dev.queue.writeBuffer(DEC.uA[k], 0, new Uint32Array([n_heads, n_kv_heads, hd, pos0 + k]));
      }
      const enc = dev.createCommandEncoder();
      for (let k = 0; k < n; k++) {
        pass(enc, DEC.pen2, [B.logits, DEC.ring, DEC.uP[k]], 1);
        pass(enc, DEC.a1, [B.logits, DEC.tmp, DEC.uA1], 256);
        pass(enc, DEC.a2, [DEC.tmp, DEC.out], 1);
        pass(enc, DEC.app, [DEC.ring, DEC.out, DEC.uE[k]], 1);     // ring[base+k] = winner
        pass(enc, DEC.emb, [DEC.ring, DEC.eqB, DEC.esB, B.x, DEC.uE[k]], Math.ceil(d / 256));
        let cur = B.x;
        const up = { ropeQ: DEC.uRQ[k], ropeK: DEC.uRK[k], attn: DEC.uA[k], pos: pos0 + k };
        for (let l = 0; l < n_layers; l++) cur = layerBody(enc, l, cur, (role) => W[`l${l}.${role}`], up);
        rms(enc, cur, "final_norm", B.normed);
        mmW(enc, B.normed, W["lm_head"], B.logits);
      }
      enc.copyBufferToBuffer(DEC.ring, base * 4, DEC.stg, 0, n * 4);
      dev.queue.submit([enc.finish()]);
      pos = pos0 + n;
      await DEC.stg.mapAsync(GPUMapMode.READ);
      const win = new Uint32Array(DEC.stg.getMappedRange().slice(0)).subarray(0, n); DEC.stg.unmap();
      for (let k = 0; k < n; k++) {
        if (win[k] === eos) { pos = pos0 + k; done = true; break; }   // trim + rewind: stale KV beyond pos is never read
        seq.push(win[k]); cached.push(win[k]);
      }
    }
    lastLogits = null;                                             // raw-logits callers re-derive via sync()'s guard
    return seq;
  }

  // Atlas-Probe: run a token sequence through the model and return the final-layer hidden state
  // at each position (the real contextual activations) — one Float32 vector of length d per token.
  async function captureHidden(tokens) { reset(); _capHidden = []; try { await sync(tokens); return _capHidden; } finally { _capHidden = null; } }
  // Atlas/E₈ calibration (ADR-0054): run a corpus and collect each layer's ATTENTION-INPUT Hessian
  // H = XᵀX (the input to wq/wk/wv) by snapshotting B.normed per layer during the forward — feeds LDLQ.
  async function collectInputHessians(tokens) {
    reset();
    const SZ = 2 * n_layers * d;                          // [attn inputs: n_layers·d][ffn inputs: n_layers·d]
    snapBuf = snapBuf || sbuf(SZ);
    snapStg = snapStg || dev.createBuffer({ size: SZ * 4, usage: U.MAP_READ | U.COPY_DST });
    _calib = true;
    const attn = Array.from({ length: n_layers }, () => new Float64Array(d * d));   // wq/wk/wv input Hessian
    const ffn = Array.from({ length: n_layers }, () => new Float64Array(d * d));    // gate/up input Hessian
    const acc = (H, x, o) => { for (let a = 0; a < d; a++) { const xa = x[o + a], row = a * d; for (let b = a; b < d; b++) H[row + b] += xa * x[o + b]; } };
    try {
      for (const tok of tokens) {
        await step(tok);
        const enc = dev.createCommandEncoder(); enc.copyBufferToBuffer(snapBuf, 0, snapStg, 0, SZ * 4); dev.queue.submit([enc.finish()]);
        await snapStg.mapAsync(GPUMapMode.READ); const all = new Float32Array(snapStg.getMappedRange().slice(0)); snapStg.unmap();
        for (let l = 0; l < n_layers; l++) { acc(attn[l], all, l * d); acc(ffn[l], all, (n_layers + l) * d); }
      }
    } finally { _calib = null; }
    const sym = (H) => { for (let a = 0; a < d; a++) for (let b = a + 1; b < d; b++) H[b * d + a] = H[a * d + b]; };
    for (let l = 0; l < n_layers; l++) { sym(attn[l]); sym(ffn[l]); }
    return { attn, ffn };
  }
  return { step, reset, sync, generate, decode, argmax, captureHidden, collectInputHessians, dims: manifest, streaming: stream, gran: remote ? "remote (served disk)" : (stream === "opfs" ? "opfs (disk)" : (frameGran ? "frame" : (stream ? "layer" : "resident"))), frameBufBytes: streamBuf, destroy: () => { try { dev.destroy(); } catch {} }, get gpuBytes() { return gpuBytes; }, get pos() { return pos; }, get timing() { return timing; } };
}
