// holo-splash.js — the default Hologram "streaming" boot screen, shared by EVERY Holo app.
//
//   <holo-splash app="Holo Linux"></holo-splash>
//
// One source of truth for the boot experience: every app streams, κ-verified, like a real
// hologram — same mark, same motion, same type, same golden-ratio composition. The ONLY
// per-app input is app="…". Self-contained custom element: Shadow DOM (styles never leak or
// clash), zero dependencies, no web fonts (system stack), offline-safe — a single file each
// app vendors. Shows on connect; its progress bar tracks REAL work — the host drives
// progress(0..1) through boot milestones and calls complete() when streaming starts, so the
// splash lasts exactly as long as the boot/provision actually takes (a gentle trickle keeps the
// bar moving between milestones). With a `duration` attribute and no driver, it falls back to a
// timed fill. Then it fades through black, removes itself, and fires a bubbling "done" event.
//
// Golden ratio (φ = 1.618) governs every size and position; ONE type unit (--u) governs every
// text node, so the "Streaming …" label and the "Powered by HOLOGRAM" footer are identical in
// family and size (only weight/letter-spacing differ, for emphasis).

// The canonical Hologram mark (boot/boot/icons/os_hologram.svg), inlined so the element is
// self-contained and boots offline. currentColor → brand teal via CSS.
const MARK =
  '<svg viewBox="-104 -104 208 208" fill="currentColor" role="img" aria-label="Hologram"><g><circle cx="0.20" cy="-97.39" r="2.61"/><circle cx="-22.86" cy="-86.55" r="2.71"/><circle cx="22.54" cy="-86.32" r="2.81"/><circle cx="-0.03" cy="-76.01" r="2.71"/><circle cx="45.26" cy="-75.92" r="7.80"/><circle cx="-45.82" cy="-75.86" r="2.61"/><circle cx="68.34" cy="-65.13" r="7.70"/><circle cx="-68.83" cy="-65.00" r="2.61"/><circle cx="-22.91" cy="-64.90" r="2.61"/><circle cx="22.71" cy="-64.88" r="2.51"/><circle cx="91.24" cy="-54.34" r="2.61"/><circle cx="-45.94" cy="-54.25" r="7.83"/><circle cx="-91.17" cy="-54.19" r="2.71"/><circle cx="-0.03" cy="-54.19" r="2.71"/><circle cx="45.35" cy="-54.19" r="7.80"/><circle cx="-22.86" cy="-43.64" r="2.71"/><circle cx="22.71" cy="-43.49" r="2.51"/><circle cx="68.29" cy="-43.47" r="7.73"/><circle cx="-68.60" cy="-43.37" r="7.73"/><circle cx="-45.85" cy="-32.63" r="7.77"/><circle cx="45.36" cy="-32.60" r="7.80"/><circle cx="-91.26" cy="-32.55" r="2.71"/><circle cx="0.10" cy="-32.51" r="2.61"/><circle cx="91.24" cy="-32.51" r="2.61"/><circle cx="68.22" cy="-21.95" r="7.83"/><circle cx="22.67" cy="-21.84" r="7.87"/><circle cx="-22.86" cy="-21.82" r="2.71"/><circle cx="-68.57" cy="-21.80" r="7.80"/><circle cx="45.45" cy="-11.06" r="7.73"/><circle cx="-0.19" cy="-11.04" r="7.87"/><circle cx="91.35" cy="-11.01" r="2.81"/><circle cx="-91.54" cy="-10.97" r="2.51"/><circle cx="-45.87" cy="-10.87" r="7.73"/><circle cx="22.71" cy="-0.27" r="8.06"/><circle cx="-22.89" cy="-0.21" r="7.90"/><circle cx="68.28" cy="-0.15" r="7.87"/><circle cx="-68.62" cy="-0.11" r="8.00"/><circle cx="-0.06" cy="10.98" r="7.87"/><circle cx="45.54" cy="11.00" r="7.83"/><circle cx="-45.85" cy="11.02" r="7.77"/><circle cx="-91.26" cy="11.10" r="2.71"/><circle cx="91.24" cy="11.13" r="2.61"/><circle cx="22.71" cy="21.64" r="2.71"/><circle cx="-68.74" cy="21.66" r="7.87"/><circle cx="-22.86" cy="21.67" r="7.87"/><circle cx="68.28" cy="21.67" r="7.87"/><circle cx="-91.54" cy="32.46" r="2.61"/><circle cx="0.15" cy="32.46" r="2.71"/><circle cx="-45.72" cy="32.50" r="7.73"/><circle cx="45.54" cy="32.59" r="7.83"/><circle cx="91.35" cy="32.63" r="2.81"/><circle cx="-23.01" cy="43.23" r="2.61"/><circle cx="68.25" cy="43.31" r="7.83"/><circle cx="-68.71" cy="43.34" r="7.83"/><circle cx="22.71" cy="43.37" r="2.90"/><circle cx="91.39" cy="53.92" r="2.71"/><circle cx="45.48" cy="53.95" r="7.87"/><circle cx="-45.86" cy="53.97" r="7.80"/><circle cx="-91.34" cy="53.99" r="2.61"/><circle cx="0.20" cy="54.09" r="2.61"/><circle cx="-68.57" cy="64.90" r="7.80"/><circle cx="-22.86" cy="64.92" r="2.71"/><circle cx="68.28" cy="64.92" r="2.71"/><circle cx="22.54" cy="65.15" r="2.81"/><circle cx="-45.88" cy="75.56" r="7.80"/><circle cx="0.10" cy="75.62" r="2.61"/><circle cx="45.32" cy="75.62" r="2.61"/><circle cx="22.53" cy="86.47" r="2.71"/><circle cx="-22.86" cy="86.75" r="2.71"/><circle cx="-0.03" cy="97.29" r="2.71"/></g></svg>';

const TEMPLATE = `
<style>
  /* ── golden-ratio + type system ──────────────────────────────────────────────
     φ = 1.618. ONE type unit --u drives every text node; --g1/--g2/--g3 are φ¹/φ²/φ³
     of it, used for vertical rhythm. Position anchors are the golden lines 38.2% / 61.8%. */
  :host {
    position: fixed; inset: 0; z-index: 2147483000; display: block; overflow: hidden;
    --phi: 1.618;
    --u: clamp(18px, 1.9vmin, 22px);          /* the ONE type size — ~13% larger than before */
    --g1: calc(var(--u) * 1.618);             /* φ¹ */
    --g2: calc(var(--u) * 2.618);             /* φ² */
    --g3: calc(var(--u) * 4.236);             /* φ³ */
    --teal: #7defc9;
    font-family: "Segoe UI", system-ui, -apple-system, "Oxygen", sans-serif;  /* the ONE family */
    color: #fff;
    background: radial-gradient(120% 120% at 20% 0%, #1b2a4a 0%, #0d1117 60%, #05070c 100%);
    opacity: 1; transition: opacity 0.55s ease;     /* the shared black-veil fade-out */
  }
  :host(.gone) { opacity: 0; pointer-events: none; }
  /* aurora — the same wallpaper the OS greeter wears, screen-blended over the black base */
  .aurora { position: absolute; inset: 0; mix-blend-mode: screen; pointer-events: none; }
  .aurora i { position: absolute; border-radius: 50%; filter: blur(60px); opacity: 0.5; }
  .aurora .a { left: 8%; top: 12%; width: 42vw; height: 42vw; background: radial-gradient(circle, rgba(52,211,166,0.5), transparent 62%); }
  .aurora .b { right: 6%; bottom: 4%; width: 46vw; height: 46vw; background: radial-gradient(circle, rgba(64,99,214,0.45), transparent 62%); }
  .aurora .c { left: 44%; top: 48%; width: 30vw; height: 30vw; background: radial-gradient(circle, rgba(125,239,201,0.26), transparent 62%); }
  /* the breathing Hologram mark — centred on the UPPER golden line (38.2%), φ-sized */
  .mark { position: absolute; left: 50%; top: 38.2%; transform: translate(-50%, -50%);
    width: min(38.2vmin, 21rem); aspect-ratio: 1; color: var(--teal);
    filter: drop-shadow(0 0 18px rgba(125,239,201,0.45)) drop-shadow(0 0 48px rgba(125,239,201,0.22));
    animation: breathe 2.618s ease-in-out infinite; }   /* φ²-second cadence */
  .mark svg { width: 100%; height: 100%; display: block; }
  @keyframes breathe { 0%, 100% { transform: translate(-50%, -50%) scale(1); opacity: 0.9; }
                       50%       { transform: translate(-50%, -50%) scale(1.04); opacity: 1; } }
  /* label — one φ³ ABOVE the bar. font-size: var(--u) (same as the footer). */
  .label { position: absolute; left: 50%; top: calc(61.8% - var(--g3)); transform: translateX(-50%);
    font-size: var(--u); font-weight: 400; line-height: 1; letter-spacing: 0.06em; white-space: nowrap;
    color: rgba(255,255,255,0.82); }
  .label b { font-weight: 600; color: #fff; letter-spacing: 0.12em; }
  /* ONE progress bar — on the LOWER golden line (61.8%), φ-derived width */
  .bar { position: absolute; left: 50%; top: 61.8%; transform: translateX(-50%);
    width: min(38.2vw, 30rem); height: 2px; border-radius: 2px; background: rgba(255,255,255,0.13); overflow: hidden; }
  .fill { height: 100%; width: 0; border-radius: 2px; background: rgba(255,255,255,0.92);
    box-shadow: 0 0 10px rgba(255,255,255,0.45); transition: width 0.3s cubic-bezier(0.3, 0, 0.25, 1); }
  /* footer — φ² inset from the bottom. font-size: var(--u) (SAME as the label). */
  .foot { position: absolute; left: 50%; bottom: var(--g2); transform: translateX(-50%);
    font-size: var(--u); font-weight: 400; line-height: 1; letter-spacing: 0.06em; white-space: nowrap;
    color: rgba(231,237,250,0.5); }
  .foot b { font-weight: 600; color: var(--teal); letter-spacing: 0.14em; }
  @media (prefers-reduced-motion: reduce) { .mark { animation: none; } }   /* freeze the breath, keep the bar */
</style>
<div class="aurora" aria-hidden="true"><i class="a"></i><i class="b"></i><i class="c"></i></div>
<div class="mark" aria-hidden="true">${MARK}</div>
<div class="label">Streaming <b class="app"></b></div>
<div class="bar"><div class="fill"></div></div>
<div class="foot">Powered by <b>HOLOGRAM</b></div>
`;

class HoloSplash extends HTMLElement {
  connectedCallback() {
    if (this._init) return;
    this._init = true;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = TEMPLATE;
    root.querySelector(".app").textContent = this.getAttribute("app") || "";
    this._fill = root.querySelector(".fill");
    this._shown = 0;      // visible bar fraction
    this._milestone = 0;  // highest real milestone reported
    this._cap = 0;        // trickle ceiling (a little above the milestone)

    const dur = +this.getAttribute("duration");
    if (dur > 0) {
      // Timed mode: no boot to track (generic template / demo) — fill smoothly over `duration`,
      // then finish. The first progress()/complete() call switches it to live mode.
      requestAnimationFrame(() => {
        if (this._driven || !this._fill) return;
        this._fill.style.transition = "width " + dur + "ms cubic-bezier(0.3, 0, 0.25, 1)";
        this._fill.style.width = "100%";
      });
      this._timer = setTimeout(() => { if (!this._driven) this.complete(); }, dur);
    } else {
      // Live mode: the host drives progress() to real boot milestones; a gentle trickle keeps the
      // bar moving between them (and through long synchronous work like κ-disk provisioning), so the
      // bar always reflects the actual time taken. complete() snaps to 100% when streaming begins.
      this._iv = setInterval(() => this._trickle(), 200);
      this._safety = setTimeout(() => this.complete(), 120000);   // never trap the user behind the splash
    }
  }
  // Report a real milestone in [0,1). Monotonic; lifts the trickle ceiling a little above it.
  progress(f) {
    this._driven = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    f = Math.max(0, Math.min(0.999, +f || 0));
    this._milestone = Math.max(this._milestone, f);
    this._cap = Math.min(0.97, this._milestone + 0.1);
    if (this._shown < this._milestone) this._shown = this._milestone;
    this._apply();
  }
  _trickle() {
    if (this._done) return;
    if (this._shown < this._cap) { this._shown += (this._cap - this._shown) * 0.08; this._apply(); }
  }
  _apply() { if (this._fill) this._fill.style.width = (Math.min(this._shown, 0.999) * 100).toFixed(2) + "%"; }
  // Boot reached the streaming point: fill to 100%, then fade out.
  complete() {
    if (this._completing || this._done) return;
    this._completing = true; this._driven = true;
    clearInterval(this._iv); clearTimeout(this._timer); clearTimeout(this._safety);
    this._shown = 1;
    if (this._fill) { this._fill.style.transition = "width 0.35s ease-out"; this._fill.style.width = "100%"; }
    setTimeout(() => this.dismiss(), 380);   // let the bar visibly complete before fading
  }
  // Get out of the way immediately (e.g. on a boot error) so what's underneath shows.
  dismiss() {
    if (this._done) return;
    this._done = true;
    clearInterval(this._iv); clearTimeout(this._timer); clearTimeout(this._safety);
    const done = () => { this.dispatchEvent(new CustomEvent("done", { bubbles: true })); this.remove(); };
    this.addEventListener("transitionend", (e) => { if (e.propertyName === "opacity") done(); }, { once: true });
    setTimeout(done, 700);                  // fallback if transitionend doesn't fire (> the 0.55s fade)
    this.classList.add("gone");
  }
  disconnectedCallback() { clearInterval(this._iv); clearTimeout(this._timer); clearTimeout(this._safety); }
}

if (!customElements.get("holo-splash")) customElements.define("holo-splash", HoloSplash);
