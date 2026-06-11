// holo-code-providers.mjs — the inference brain, behind one interface so Holo Code is brain-agnostic.
// Claude Code asks a remote server to think; Holo Code asks a LOCAL provider. Two are shipped:
//
//   • local      — a deterministic, no-LLM agent that turns your request into REAL substrate tool
//                   calls (read/grep/edit/…) and narrates grounded results. It is honest: it never
//                   pretends to be a language model. It exists so the agent loop is fully interactive
//                   and witnessable today, with zero model download.
//   • holo-q     — the verifiable on-device LLM (Holo Q / QVAC WebGPU, ADR-0052). Wired here as a
//                   lazy adapter and activated by "Connect Holo Q"; dormant until the model κ-disk is
//                   present. This is the "eventually integrate with Holo Q" seam — surfaced, not faked.
//
// A provider implements:  async *stream(messages, { tools, signal }) → events
//   event ∈ { type:"thinking", text } | { type:"text", text } | { type:"tool_use", name, input }
//          | { type:"end" }
// The loop is stateless across calls: history carries prior tool_use/tool_result, exactly like the spec.

// ── intent parsing for the local agent — a small, legible grammar over the tool catalog ─────────
const lastUser = (messages) => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return String(messages[i].content || ""); return ""; };
const lastIsToolResult = (messages) => messages.length && messages[messages.length - 1].role === "tool";

function parseIntent(text) {
  const t = text.trim();
  let m;
  if ((m = /^(?:read|show|cat|open)\s+(.+)$/i.exec(t))) return { name: "read_file", input: { path: m[1].trim() } };
  if ((m = /^(?:ls|list|dir)(?:\s+(.+))?$/i.exec(t))) return { name: "list_dir", input: { path: (m[1] || "/home/user").trim() } };
  if ((m = /^(?:grep|search)\s+(.+)$/i.exec(t))) return { name: "grep", input: { pattern: m[1].trim() } };
  if ((m = /^(?:glob|find\s+files?)\s+(.+)$/i.exec(t))) return { name: "glob", input: { pattern: m[1].trim() } };
  if ((m = /^verify\s+(.+)$/i.exec(t))) return { name: "verify", input: { path: m[1].trim() } };
  if ((m = /^share\s+(.+)$/i.exec(t))) return { name: "share", input: { path: m[1].trim() } };
  // write <path> :: <content>   (|| separates content; newline-friendly)
  if ((m = /^(?:write|create)\s+(\S+)\s*(?:::|=|:)\s*([\s\S]+)$/i.exec(t))) return { name: "write_file", input: { path: m[1].trim(), content: m[2] } };
  if ((m = /^(?:write|create)\s+(\S+)\s*$/i.exec(t))) return { name: "write_file", input: { path: m[1].trim(), content: "// " + m[1].trim() + " — created by holo code\n" } };
  // in <path> replace <old> with <new>
  if ((m = /^(?:edit|in)\s+(\S+)\s+replace\s+([\s\S]+?)\s+with\s+([\s\S]+)$/i.exec(t))) return { name: "edit_file", input: { path: m[1].trim(), old: m[2], new: m[3] } };
  if ((m = /^build\s+([\s\S]+)$/i.exec(t))) return { name: "build", input: { source: m[1] } };
  if ((m = /^run\s+(.+)$/i.exec(t))) return { name: "run", input: { ref: m[1].trim() } };
  if ((m = /^(?:spawn|delegate|agent)\s+(.+)$/i.exec(t))) return { name: "spawn_agent", input: { goal: m[1].trim() } };
  return null;
}

const HELP = [
  "I'm the local agent — a deterministic brain that runs real tools over your content-addressed workspace. No model download, nothing leaves this machine.",
  "",
  "Try:",
  "  read src/greet.js            · list                      · grep greet",
  "  glob **/*.js                 · verify src/greet.js       · share README.md",
  "  write notes.md :: hello      · in src/greet.js replace world with holo",
  "  spawn refactor the greeter   · build … · run …",
  "",
  "For natural-language reasoning, click “Connect Holo Q” to wire the on-device verifiable LLM (ADR-0052).",
].join("\n");

// summarize a tool result into a short grounded closing line (the assistant's reply after a tool runs).
function summarize(toolName, result) {
  if (!result) return "done.";
  if (result.ok === false) return "That didn't work: " + (result.text || "tool error") + ".";
  switch (toolName) {
    case "read_file": return `Read ${result.meta?.bytes != null ? result.meta.bytes + " bytes from " : ""}the file. It's open in the viewer, addressed by its κ (verifiable, Law L5).`;
    case "list_dir": return `Listed ${result.meta?.count ?? 0} entr${(result.meta?.count === 1) ? "y" : "ies"}.`;
    case "grep": return `Found ${result.meta?.count ?? 0} match${(result.meta?.count === 1) ? "" : "es"}.`;
    case "glob": return `Matched ${result.meta?.count ?? 0} file${(result.meta?.count === 1) ? "" : "s"}.`;
    case "write_file": return `Wrote the file. Its new content address: ${result.kappa || "(derived)"}.`;
    case "edit_file": return `Applied the edit — see the diff in the viewer. New κ: ${result.kappa || "(derived)"}.`;
    case "verify": return result.text;
    case "share": return result.text;
    case "spawn_agent": return result.text;
    default: return result.text || "done.";
  }
}

// ── the local provider ──────────────────────────────────────────────────────────────────────
export const localProvider = {
  id: "local", label: "Local Agent", kind: "deterministic",
  available() { return true; },
  async *stream(messages, _opts = {}) {
    if (lastIsToolResult(messages)) {
      const tr = messages[messages.length - 1];
      yield { type: "text", text: summarize(tr.tool, tr.result) };
      yield { type: "end" };
      return;
    }
    const text = lastUser(messages);
    const intent = parseIntent(text);
    if (!intent) {
      yield { type: "thinking", text: "no tool intent matched — answering directly" };
      const reply = /^(help|\?|what can you do|hello|hi)\b/i.test(text.trim()) || !text.trim()
        ? HELP
        : "I parse explicit tool requests in v1 (the deterministic brain). " + HELP;
      yield { type: "text", text: reply };
      yield { type: "end" };
      return;
    }
    yield { type: "thinking", text: `plan: ${intent.name}(${Object.keys(intent.input).join(", ")})` };
    yield { type: "tool_use", name: intent.name, input: intent.input };
    // the loop runs the tool, appends a tool_result, and calls stream() again → the summarize branch.
  },
};

// ── the Holo Q provider (verifiable on-device LLM) — lazy, dormant until connected ─────────────
export const holoQProvider = {
  id: "holo-q", label: "Holo Q", kind: "verifiable-llm",
  _engine: null, _status: "disconnected",
  available() { try { return !!navigator.gpu; } catch { return false; } },
  status() { return this._status; },
  // connect() lazy-imports the QVAC WebGPU engine from the sibling Holo Q app and binds a model
  // κ-disk. Heavy (multi-GB model) — only invoked on explicit "Connect Holo Q". The model bytes are
  // verified sector-by-sector off the substrate before they ever reach the GPU (Law L5, ADR-0052).
  async connect(onProgress) {
    if (this._engine) return { ok: true, status: "connected" };
    if (!this.available()) { this._status = "unavailable"; return { ok: false, status: "unavailable", reason: "WebGPU not available in this browser" }; }
    try {
      this._status = "connecting";
      const mod = await import("../q/qvac-gpu.js");           // sibling Holo Q app, by served path
      // The model manifest + κ-disk fetchTensor are provided by Holo Q's ingest pipeline. In v1 this
      // app does not bundle a model; connecting reports that Holo Q must supply one. The adapter is
      // complete — wire a manifest + fetchTensor here and generation goes live.
      this._createQvacGPU = mod.createQvacGPU;
      this._status = "needs-model";
      return { ok: false, status: "needs-model", reason: "QVAC engine loaded; provide a model κ-disk via Holo Q to begin generation." };
    } catch (e) {
      this._status = "error";
      return { ok: false, status: "error", reason: "could not load the Holo Q engine: " + (e?.message || e) };
    }
  },
  async *stream(messages, _opts = {}) {
    if (!this._engine) {
      yield { type: "text", text: "Holo Q is not generating yet (the model κ-disk isn't loaded). The adapter is wired — connect Holo Q with a model to enable verifiable on-device generation. Meanwhile the local agent handles tool-driven work." };
      yield { type: "end" };
      return;
    }
    // when an engine + model are bound: greedy decode is deterministic, so the output re-derives
    // byte-for-byte (an inference receipt, Law L5). Structured tool-calling from generated text is
    // a follow-on; v1 streams conversational text.
    const prompt = lastUser(messages);
    const out = await this._engine.generate(prompt, 256);
    yield { type: "text", text: String(out) };
    yield { type: "end" };
  },
};

export const PROVIDERS = { local: localProvider, "holo-q": holoQProvider };
export function getProvider(id) { return PROVIDERS[id] || localProvider; }
export default { PROVIDERS, getProvider, localProvider, holoQProvider };
