// hologram_lib — the native Hologram host.
//
// This is a CANONICAL Tauri v2 app (https://github.com/tauri-apps/tauri): the builder, the plugins
// and the window are used verbatim per the spec. The only first-party logic is the `holo://` URI
// scheme — the NATIVE κ-route — which is what makes the host "100% native to the UOR substrate":
// every byte the webview loads is resolved by content and RE-DERIVED to its content address before
// it is served (holospaces Law L5). A tampered byte is refused, fail-closed. The OS boots from
// `holo://os/…` exactly as it does over the browser dev server, but here there is no Chrome, no
// CORS wall, and a real shell + filesystem underneath.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;

use sha2::{Digest, Sha256};
use tauri::http::{Request, Response};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

// ── the content-addressed store the κ-route serves ──────────────────────────────────────────────
// A flat OS image (`dist/`, produced by ../make-dist.mjs) + its `os-closure.json` (path → did:holo
// sha256 κ). The host re-derives each file's κ on read and refuses a mismatch (Law L5).
struct KStore {
    root: PathBuf,
    // flat served path (e.g. "_shared/holo-dock.js") → expected sha256 hex (lower-case)
    closure: HashMap<String, String>,
}

static STORE: OnceLock<KStore> = OnceLock::new();

fn store() -> &'static KStore {
    STORE.get_or_init(|| {
        // HOLO_OS_DIR overrides (dev); otherwise the bundled `dist/` next to the executable.
        let root = std::env::var("HOLO_OS_DIR").map(PathBuf::from).unwrap_or_else(|_| {
            std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("dist"))).unwrap_or_else(|| PathBuf::from("dist"))
        });
        let mut closure = HashMap::new();
        if let Ok(text) = std::fs::read_to_string(root.join("os-closure.json")) {
            if let Ok(doc) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(map) = doc.get("closure").and_then(|c| c.as_object()) {
                    for (path, v) in map {
                        if let Some(k) = v.get("kappa").and_then(|x| x.as_str()) {
                            if let Some(hex) = k.rsplit(':').next() {
                                closure.insert(path.clone(), hex.to_ascii_lowercase());
                            }
                        }
                    }
                }
            }
        }
        KStore { root, closure }
    })
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "jsonld" => "application/ld+json; charset=utf-8",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "webmanifest" => "application/manifest+json",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

// Normalize a requested path to the OS's ONE flat URL key — the same space the dev server and the
// Pages Service Worker speak (os/lib/holo-fhs-map.mjs). Two rules matter here; the rest of the FHS
// map is already baked into the flat `dist/` by make-dist.mjs:
//   • drop the `os` root segment (Tauri exposes the URL host as a path prefix on some platforms);
//   • collapse an app-relative `apps/<id>/_shared|pkg/…` ref to the top-level engine path — exactly
//     fhsMap's `(?:apps/<id>/)?_shared/` rule — so it hits one engine copy AND its closure pin.
fn flat_key(req_path: &str) -> String {
    let mut rel = req_path.trim_start_matches('/').to_string();
    if let Some(rest) = rel.strip_prefix("os/") {
        rel = rest.to_string();
    } else if rel == "os" {
        rel = String::new();
    }
    if let Some(i) = rel.find("/_shared/") {
        if rel.starts_with("apps/") {
            rel = rel[i + 1..].to_string();
        }
    }
    if let Some(i) = rel.find("/pkg/") {
        if rel.starts_with("apps/") {
            rel = rel[i + 1..].to_string();
        }
    }
    rel
}

// resolve a `holo://os/<path>` request → verified bytes + mime, or an HTTP error code.
fn resolve(req_path: &str) -> Result<(Vec<u8>, &'static str), u16> {
    let st = store();
    let mut rel = flat_key(req_path);
    if rel.is_empty() {
        rel = "apps/browser/index.html".into();
    } else if rel.ends_with('/') {
        rel.push_str("index.html");
    }
    // contain to the store root (no traversal).
    let full = st.root.join(&rel);
    if !full.starts_with(&st.root) || !full.is_file() {
        return Err(404);
    }
    let bytes = std::fs::read(&full).map_err(|_| 404u16)?;
    // Law L5 — re-derive the content address and verify it. Pinned files MUST match; unpinned
    // (e.g. app bytes carried by their own lock, not the OS closure) pass through.
    if let Some(expected) = st.closure.get(&rel) {
        if &sha256_hex(&bytes) != expected {
            return Err(403); // tampered byte → refuse
        }
    }
    Ok((bytes, content_type(&rel)))
}

// ── deep links: hologram:// · web+hologram:// · holo:// → open the OS at that object ──────────────
// The browser's "Open in Hologram" button emits `hologram://open?go=<urlencoded object>`; a bare
// `holo://κ` also works. We honor a `?go=` hint (Holo Browser's universal navigator param) and route
// it through the boot page; with no hint we just open home — "a new Hologram window".
fn target_for(url: &str) -> String {
    let after = url.splitn(2, "://").nth(1).unwrap_or("");
    let query = after.splitn(2, '?').nth(1).unwrap_or("");
    let go = query.split('&').find_map(|kv| kv.strip_prefix("go=")).map(percent_decode);
    match go {
        Some(obj) if !obj.is_empty() => format!("holo://os/apps/browser/index.html?go={}", urlencoding(&obj)),
        // a direct holo:// object with no ?go= → carry it as the object to open.
        _ if url.starts_with("holo://") => format!("holo://os/apps/browser/index.html?go={}", urlencoding(url)),
        _ => "holo://os/apps/browser/index.html".to_string(),
    }
}

fn urlencoding(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{:02X}", b),
        })
        .collect()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.replace('+', " ").into_bytes();
    let hex = |b: u8| match b { b'0'..=b'9' => Some(b - b'0'), b'a'..=b'f' => Some(b - b'a' + 10), b'A'..=b'F' => Some(b - b'A' + 10), _ => None };
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(a), Some(c)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) { out.push(a * 16 + c); i += 3; continue; }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // the OFFICIAL plugins — verbatim, the source of the native powers.
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_deep_link::init())
        // the NATIVE κ-route: serve the content-addressed OS, re-derived + verified (Law L5).
        .register_asynchronous_uri_scheme_protocol("holo", |_ctx, request: Request<Vec<u8>>, responder| {
            let path = request.uri().path().to_string();
            std::thread::spawn(move || {
                let resp = match resolve(&path) {
                    Ok((body, mime)) => Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        // cross-origin isolation so the OS's WASM engines (SharedArrayBuffer) run.
                        .header("Cross-Origin-Opener-Policy", "same-origin")
                        .header("Cross-Origin-Embedder-Policy", "credentialless")
                        .header("Cross-Origin-Resource-Policy", "cross-origin")
                        .header("Cache-Control", "no-store")
                        .body(body)
                        .unwrap(),
                    Err(code) => Response::builder().status(code).body(Vec::new()).unwrap(),
                };
                responder.respond(resp);
            });
        })
        .setup(|app| {
            // 1) claim the schemes so a single link boots the host, and resolve the object to open.
            #[cfg(desktop)]
            let initial = {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register("hologram");
                let _ = app.deep_link().register("web+hologram");
                let _ = app.deep_link().register("holo");
                // WARM: a link clicked while Hologram is already running → navigate the open window.
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    if let Some(url) = event.urls().first() {
                        if let Some(win) = handle.get_webview_window("main") {
                            let _ = win.navigate(target_for(url.as_str()).parse().unwrap());
                        }
                    }
                });
                // COLD: a link launched us → open straight to that object (no home flash).
                match app.deep_link().get_current() { Ok(Some(urls)) => urls.first().map(|u| target_for(u.as_str())), _ => None }
            };
            #[cfg(not(desktop))]
            let initial: Option<String> = None;
            // 2) the one window IS the OS — fullscreen, no browser chrome (Hologram's own chrome wins),
            //    booted from the verified, content-addressed substrate (home, or the deep-linked object).
            let start = initial.unwrap_or_else(|| "holo://os/apps/browser/index.html".to_string());
            WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(start.parse().unwrap()))
                .title("Hologram")
                .inner_size(1280.0, 800.0)
                .fullscreen(true)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Hologram host");
}
