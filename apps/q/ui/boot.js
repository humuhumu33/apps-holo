// ui/boot.js — the app's orchestrator: theme → conscience → κ-store → engine → shell →
// feature modules → restore. One import graph, no build step, everything substrate-local.

import { makeBus, makeState } from "../core/state.js";
import { kappaBackend } from "../core/backend.js";
import { makeChatStore } from "../core/store.js";
import { makePresets } from "../core/presets.js";
import { makeMcpHub } from "../core/mcphub.js";
import { installKeymap } from "../core/keymap.js";
import * as loader from "../core/loader.js";
import { createEngine } from "../core/engine.js";
import strings, { makeT } from "../locales/en.js";
import { initMarkdown } from "../render/markdown.js";
import { mountShell, SVG } from "./shell.js";
import { makeMessagesView } from "./messages.js";
import { makeChat } from "./chat.js";
import { makeComposer } from "./composer.js";
import { makeSidebar } from "./sidebar.js";
import { makeSidePanel } from "./sidepanel.js";
import { makeSettings, makeSettingsStore } from "./settings.js";
import { exportConversation } from "./importexport.js";

const t = makeT(strings);

(async function boot() {
  try {
    await bootInner();
  } catch (e) {
    console.error("[holo-q boot]", e);
    const s = document.getElementById("status") || document.body.appendChild(document.createElement("div"));
    s.textContent = "boot error: " + (e && e.message || e);
  }
})();

async function bootInner() {
  // ── substrate context ─────────────────────────────────────────────────────
  const bus = makeBus();
  const state = makeState();
  const backend = kappaBackend();
  const chatStore = makeChatStore(backend);
  const presets = makePresets(chatStore);
  const settings = makeSettingsStore(chatStore);
  await settings.load();
  document.documentElement.dataset.palette = settings.get("palette") || "auto";

  // conscience (ADR-033): fail-soft for ABSENCE (outside the OS frame), fail-closed when present.
  let evaluateText = () => ({ outcome: "unverified" });
  let gateOk = false;
  try {
    const c = await import("../_shared/holo-conscience.js");
    evaluateText = c.evaluateText;
    try { const r = await c.verifyConstitution(); gateOk = !!(r && r.ok); } catch {}
  } catch {}
  state.gateOk = gateOk;

  const mcpHub = makeMcpHub({ chatStore, bus });
  const ctx = { bus, state, chatStore, presets, settings, loader, evaluateText, mcpHub };
  mcpHub.restore().then(() => {   // reconnect enabled servers in the background (non-blocking)
    for (const s of mcpHub.list()) if (s.enabled) mcpHub.connect(s.id).catch(() => {});
  });

  // ── shell + features ──────────────────────────────────────────────────────
  const root = document.getElementById("app");
  const { els, setNav, setPanel, toast } = mountShell(root, { t });
  setNav(state.navOpen); setPanel(state.panelOpen);

  // `view` renders; its actions late-bind to `chat` (created right after) through a proxy.
  const view = makeMessagesView({ els, t, act: lateAct(), settings });
  const chat = makeChat({ ctx, view, els, t, toast });
  const composer = makeComposer({ ctx, els, t, act: chat, toast });
  makeSidebar({ ctx, els, t, act: chat, toast });
  const panel = makeSidePanel({ ctx, els, t });
  const settingsSheet = makeSettings({ ctx, els, t, toast, act: chat });

  function lateAct() { return new Proxy({}, { get: (_, k) => (...a) => chat?.[k]?.(...a) }); }

  // header wiring
  els.navtoggle.onclick = () => setNav(document.body.classList.contains("nav-closed"));
  els.paneltoggle.onclick = () => { setPanel(!document.body.classList.contains("panel-open")); panel.render(); };
  els.newchat.onclick = () => chat.newConversation();
  els.navsettings.onclick = () => settingsSheet.open();
  bus.on("close-nav", () => setNav(false));

  // share: the conversation's verifiable JSON to the native share sheet / clipboard
  els.sharebtn.onclick = async () => {
    exportConversation(ctx, chat, "json");
    toast(t("com_ui_export") + " ✓");
  };
  bus.on("conversation-opened", () => { els.sharebtn.disabled = false; });

  // model menu
  function renderModelMenu() {
    els.modelmenu.innerHTML = "";
    loader.MODELS.forEach((m, i) => {
      const row = document.createElement("div");
      row.className = "mrow" + (i === state.modelIndex && state.engine ? " active" : "");
      row.innerHTML = `<div><div class="mn">${m.name}</div><div class="md">${m.size}${i === state.modelIndex && state.engine ? " · active" : ""}</div></div><span class="tag">κ-object</span>`;
      row.onclick = () => { els.modelmenu.hidden = true; pickModel(i); };
      els.modelmenu.appendChild(row);
    });
  }
  els.modelbtn.onclick = (e) => { e.stopPropagation(); renderModelMenu(); els.modelmenu.hidden = !els.modelmenu.hidden; };
  document.addEventListener("click", () => { els.modelmenu.hidden = true; });
  bus.on("model-pick", pickModel);

  async function pickModel(i) {
    if (state.loading || (i === state.modelIndex && state.engine)) return;
    state.loading = true;
    const m = loader.MODELS[i];
    els.modelname.textContent = m.name; els.modelbadge.hidden = true;
    els.status.innerHTML = `<span class="gen">${t("com_ui_model_loading")}</span>`;
    try {
      state.engine?.destroy(); state.engine = null; els.submit.disabled = true;
      const loaded = await loader.loadModel(m, {
        onStatus: (s) => { els.status.textContent = s || ""; },
        onProgress: (done, total, what) => { els.status.textContent = `${m.name} — ${total ? Math.round((done / total) * 100) : 0}% (${what})`; },
      });
      if (!loaded || !loaded.gpu) { els.modelname.textContent = t("com_ui_choose_model"); return; }
      state.engine = await createEngine(m, loaded);
      state.modelIndex = i;
      els.modelbadge.hidden = false;
      els.status.innerHTML = `<span class="kk">${state.engine.modelKappa.slice(0, 30)}…</span> <span style="color:var(--faint)">· verified κ-object, resident on your GPU</span>`;
      bus.emit("engine-ready");
    } finally { state.loading = false; }
  }

  // keyboard map
  installKeymap({
    newChat: () => chat.newConversation(),
    toggleNav: () => setNav(document.body.classList.contains("nav-closed")),
    focusInput: () => composer.focus(),
    send: () => chat.send(),
    stop: () => chat.stop(),
    modelMenu: () => els.modelbtn.click(),
  });

  // warm the markdown pipeline in idle time (so the first answer renders instantly)
  if (window.requestIdleCallback) requestIdleCallback(() => initMarkdown());
  else setTimeout(() => initMarkdown(), 300);

  // ── boot sequence: restore last conversation, then load the default model ──
  const ptrs = await chatStore.listConversations();
  if (ptrs.length) await chat.openConversation(ptrs[0].conversationId);
  else await chat.newConversation();

  const noauto = new URLSearchParams(location.search).get("noauto");
  if (!noauto) {
    if (!navigator.gpu) els.status.textContent = "This device has no WebGPU — Holo Q runs the model locally and needs it.";
    else await pickModel(loader.defaultModelIndex());
  }

  // OS frame handshake — the Hologram OS desktop frame listens for this.
  try { if (window.parent && window.parent !== window) window.parent.postMessage({ type: "holo-q-ready", gate: gateOk }, "*"); } catch {}
  window.__holoq = { ctx, chat, loader };   // debugging / witness handle
  window.__ready = true;
}
