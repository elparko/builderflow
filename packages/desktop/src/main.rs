use muda::accelerator::{Accelerator, Code, Modifiers};
use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DesktopConfig {
    server_url: String,
    client_label: String,
    #[serde(default)]
    recent_servers: Vec<String>,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        let host = get_hostname();
        Self {
            server_url: "http://127.0.0.1:4848".to_string(),
            client_label: host,
            recent_servers: vec!["http://127.0.0.1:4848".to_string()],
        }
    }
}

#[derive(Debug)]
enum UserEvent {
    Navigate(String),
    Reload,
    ToggleServerModal,
    DownloadNotice {
        filename: String,
        path: String,
        success: bool,
    },
}

fn get_hostname() -> String {
    Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            Command::new("hostname")
                .arg("-s")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "Mac".to_string())
}

fn config_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join("Library")
        .join("Application Support")
        .join("BuilderFlow")
        .join("config.json")
}

fn load_config() -> DesktopConfig {
    let path = config_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(mut cfg) = serde_json::from_str::<DesktopConfig>(&raw) {
            if cfg.server_url.trim().is_empty() {
                cfg.server_url = "http://127.0.0.1:4848".to_string();
            }
            if cfg.client_label.trim().is_empty() {
                cfg.client_label = get_hostname();
            }
            return cfg;
        }
    }
    DesktopConfig::default()
}

fn save_config(cfg: &DesktopConfig) {
    let path = config_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(path, json);
    }
}

fn normalize_url(input: &str) -> String {
    let trimmed = input.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return "http://127.0.0.1:4848".to_string();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && !url.chars().any(|c| c.is_control())
}

fn url_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    let authority = rest
        .split(['/', '?', '#'])
        .next()?
        .to_ascii_lowercase();
    if authority.is_empty() {
        return None;
    }
    let default_port = if scheme_lower == "https" { ":443" } else { ":80" };
    let normalized = authority.strip_suffix(default_port).unwrap_or(&authority);
    Some(format!("{scheme_lower}://{normalized}"))
}

fn is_external_http_url(url: &str, current_server: &str) -> bool {
    if !is_http_url(url) {
        return false;
    }
    match (url_origin(url), url_origin(current_server)) {
        (Some(target), Some(current)) => target != current,
        _ => true,
    }
}

fn open_external_url(url: &str) {
    if !is_http_url(url) {
        return;
    }
    let _ = Command::new("open").arg(url).spawn();
}

fn downloads_dir() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let dir = PathBuf::from(home).join("Downloads");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn unique_download_path(dir: &Path, suggested: &Path) -> PathBuf {
    let raw_name = suggested
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .unwrap_or("builderflow-download");

    let candidate = dir.join(raw_name);
    if !candidate.exists() {
        return candidate;
    }

    let name_path = Path::new(raw_name);
    let stem = name_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(raw_name);
    let ext = name_path.extension().and_then(|e| e.to_str());

    for idx in 1..10_000u32 {
        let next_name = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
            _ => format!("{stem} ({idx})"),
        };
        let next = dir.join(next_name);
        if !next.exists() {
            return next;
        }
    }

    dir.join(raw_name)
}

fn reveal_in_finder(path: &Path) {
    let _ = Command::new("open").arg("-R").arg(path).spawn();
}

fn parse_cli_url() -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    for i in 1..args.len() {
        if args[i] == "--url" {
            if let Some(val) = args.get(i + 1) {
                return Some(normalize_url(val));
            }
        } else if let Some(val) = args[i].strip_prefix("--url=") {
            return Some(normalize_url(val));
        }
    }
    std::env::var("BUILDERFLOW_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| normalize_url(&v))
}

fn build_init_script(client_label: &str, current_url: &str, recent_servers: &[String]) -> String {
    let label_json = serde_json::to_string(client_label).unwrap_or_else(|_| "\"Mac\"".to_string());
    let url_json = serde_json::to_string(current_url).unwrap_or_else(|_| "\"http://127.0.0.1:4848\"".to_string());
    let recent_json = serde_json::to_string(recent_servers).unwrap_or_else(|_| "[]".to_string());

    format!(
        r#"
(function() {{
  if (window.__BF_DESKTOP_INIT__) return;
  window.__BF_DESKTOP_INIT__ = true;

  const CLIENT_LABEL = {label_json};
  const CURRENT_SERVER = {url_json};
  const RECENT_SERVERS = {recent_json};

  // Tag every /api/* fetch with this Mac's identity so the Server Mac coordinator knows who owns jobs/leases
  const origFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {{
    try {{
      const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
      if (urlStr.startsWith('/api/') || urlStr.includes('/api/')) {{
        const nextInit = Object.assign({{}}, init || {{}});
        const headers = new Headers(nextInit.headers || {{}});
        if (!headers.has('X-BuilderFlow-Client')) {{
          headers.set('X-BuilderFlow-Client', CLIENT_LABEL);
        }}
        nextInit.headers = headers;
        return origFetch(input, nextInit);
      }}
    }} catch (_) {{}}
    return origFetch(input, init);
  }};

  // Tag WebSocket connections with hello handshake for live multi-Mac presence
  const OrigWS = window.WebSocket;
  window.WebSocket = function(url, protocols) {{
    const ws = protocols ? new OrigWS(url, protocols) : new OrigWS(url);
    ws.addEventListener('open', () => {{
      try {{
        ws.send(JSON.stringify({{ type: 'hello', label: CLIENT_LABEL, host: CLIENT_LABEL }}));
      }} catch (_) {{}}
    }});
    return ws;
  }};
  window.WebSocket.prototype = OrigWS.prototype;
  window.WebSocket.CONNECTING = OrigWS.CONNECTING;
  window.WebSocket.OPEN = OrigWS.OPEN;
  window.WebSocket.CLOSING = OrigWS.CLOSING;
  window.WebSocket.CLOSED = OrigWS.CLOSED;

  // Open external links & target="_blank" anchors in the macOS default browser,
  // while letting <a download> proceed through WKWebView's download handler.
  document.addEventListener('click', (e) => {{
    try {{
      const a = e.target && e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      if (a.hasAttribute('download')) return;
      const rawHref = a.getAttribute('href') || '';
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
      const resolved = new URL(a.href, window.location.href);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      const isBlank = (a.getAttribute('target') || '').toLowerCase() === '_blank';
      const isExternal = resolved.origin !== window.location.origin;
      if (isExternal || isBlank) {{
        e.preventDefault();
        if (window.ipc && window.ipc.postMessage) {{
          window.ipc.postMessage(JSON.stringify({{ type: 'open_external', url: resolved.href }}));
        }}
      }}
    }} catch (_) {{}}
  }}, true);

  // Route window.open() for external URLs to the macOS default browser
  const origWindowOpen = window.open ? window.open.bind(window) : null;
  window.open = function(url, target, features) {{
    try {{
      if (url != null) {{
        const resolved = new URL(String(url), window.location.href);
        if ((resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
            resolved.origin !== window.location.origin) {{
          if (window.ipc && window.ipc.postMessage) {{
            window.ipc.postMessage(JSON.stringify({{ type: 'open_external', url: resolved.href }}));
          }}
          return null;
        }}
      }}
    }} catch (_) {{}}
    return origWindowOpen ? origWindowOpen(url, target, features) : null;
  }};

  // Toast helper for completed/failed downloads saved into ~/Downloads
  let bfToastTimer = null;
  window.__bfNotifyDownload = (filename, filePath, success) => {{
    try {{
      let toast = document.getElementById('bf-download-toast');
      if (!toast) {{
        toast = document.createElement('div');
        toast.id = 'bf-download-toast';
        document.body.appendChild(toast);
      }}
      toast.className = success ? 'open' : 'open err';
      toast.innerHTML = '';
      const label = document.createElement('span');
      label.textContent = success ? `Saved to Downloads: ${{filename}}` : `Download failed: ${{filename}}`;
      toast.appendChild(label);
      if (success && filePath) {{
        const btn = document.createElement('button');
        btn.textContent = 'Show in Finder';
        btn.onclick = () => {{
          if (window.ipc && window.ipc.postMessage) {{
            window.ipc.postMessage(JSON.stringify({{ type: 'reveal_download', path: filePath }}));
          }}
          toast.classList.remove('open');
        }};
        toast.appendChild(btn);
      }}
      if (bfToastTimer) clearTimeout(bfToastTimer);
      bfToastTimer = setTimeout(() => toast.classList.remove('open'), 6000);
    }} catch (_) {{}}
  }};

  // Lightweight Coordinator HUD pill + Server Switcher modal
  function mountOverlay() {{
    if (document.getElementById('bf-desktop-hud')) return;

    const style = document.createElement('style');
    style.textContent = `
      #bf-desktop-hud {{
        position: fixed;
        right: 12px;
        bottom: 12px;
        z-index: 99999;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.88);
        color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.28);
        font: 12px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        box-shadow: 0 6px 20px rgba(0,0,0,0.35);
        user-select: none;
      }}
      #bf-desktop-hud .bf-dot {{
        width: 8px; height: 8px; border-radius: 50%;
        background: #22c55e; flex: none;
      }}
      #bf-desktop-hud .bf-dot.busy {{ background: #f59e0b; }}
      #bf-desktop-hud .bf-dot.err {{ background: #ef4444; }}
      #bf-desktop-hud button {{
        background: rgba(255,255,255,0.08);
        color: #f8fafc;
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 999px;
        padding: 3px 8px;
        font: inherit;
        cursor: pointer;
      }}
      #bf-desktop-hud button:hover {{ background: rgba(255,255,255,0.16); }}
      #bf-desktop-hud button.locked {{ background: rgba(245, 158, 11, 0.25); border-color: rgba(245, 158, 11, 0.6); color: #fde68a; }}
      #bf-server-modal-bg {{
        position: fixed; inset: 0; z-index: 100000;
        background: rgba(2, 6, 23, 0.65);
        display: none; align-items: center; justify-content: center;
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
      }}
      #bf-server-modal-bg.open {{ display: flex; }}
      #bf-server-modal {{
        width: 420px; max-width: 92vw;
        background: #0f172a; color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.3);
        border-radius: 12px; padding: 16px;
        box-shadow: 0 20px 50px rgba(0,0,0,0.5);
      }}
      #bf-server-modal h3 {{ margin: 0 0 6px; font-size: 15px; }}
      #bf-server-modal p {{ margin: 0 0 12px; color: #94a3b8; font-size: 12px; }}
      #bf-server-modal input {{
        width: 100%; box-sizing: border-box;
        padding: 8px 10px; border-radius: 8px;
        background: #1e293b; color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.35);
        font: 13px ui-monospace, SFMono-Regular, Menlo, monospace;
        margin-bottom: 10px;
      }}
      #bf-server-modal .bf-recent {{ display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }}
      #bf-server-modal .bf-chip {{
        background: #1e293b; color: #cbd5e1; border: 1px solid rgba(148,163,184,0.25);
        border-radius: 6px; padding: 3px 8px; font-size: 11px; cursor: pointer;
      }}
      #bf-server-modal .bf-actions {{ display: flex; justify-content: flex-end; gap: 8px; }}
      #bf-server-modal .bf-actions button {{
        padding: 6px 12px; border-radius: 8px; border: 1px solid rgba(148,163,184,0.3);
        background: #1e293b; color: #f8fafc; cursor: pointer;
      }}
      #bf-server-modal .bf-actions button.primary {{
        background: #2563eb; border-color: #3b82f6;
      }}
      #bf-download-toast {{
        position: fixed;
        left: 14px;
        bottom: 14px;
        z-index: 100001;
        display: none;
        align-items: center;
        gap: 10px;
        max-width: 440px;
        padding: 8px 12px;
        border-radius: 10px;
        background: rgba(15, 23, 42, 0.94);
        color: #f8fafc;
        border: 1px solid rgba(34, 197, 94, 0.45);
        font: 12px/1.3 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.4);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
      }}
      #bf-download-toast.open {{ display: flex; }}
      #bf-download-toast.err {{ border-color: rgba(239, 68, 68, 0.55); color: #fecaca; }}
      #bf-download-toast span {{
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }}
      #bf-download-toast button {{
        flex: none;
        background: rgba(255, 255, 255, 0.1);
        color: #f8fafc;
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 6px;
        padding: 3px 8px;
        font: inherit;
        cursor: pointer;
      }}
      #bf-download-toast button:hover {{ background: rgba(255, 255, 255, 0.2); }}
    `;
    document.head.appendChild(style);

    const hud = document.createElement('div');
    hud.id = 'bf-desktop-hud';
    hud.innerHTML = `
      <span class="bf-dot" id="bf-hud-dot"></span>
      <span id="bf-hud-text">Connecting…</span>
      <button id="bf-hud-lock" title="Claim or release exclusive Design lock on the Server Mac">Lock</button>
      <button id="bf-hud-server" title="Switch BuilderFlow Server Mac (Cmd+K)">Server</button>
    `;
    document.body.appendChild(hud);

    const modalBg = document.createElement('div');
    modalBg.id = 'bf-server-modal-bg';
    modalBg.innerHTML = `
      <div id="bf-server-modal">
        <h3>Connect to BuilderFlow Server</h3>
        <p>Point this Mac at your local daemon (<code>http://127.0.0.1:4848</code>) or your Server Mac over LAN/Tailscale (e.g. <code>http://server-mac.local:4848</code>).</p>
        <input id="bf-server-input" type="text" placeholder="http://127.0.0.1:4848" />
        <div class="bf-recent" id="bf-recent-list"></div>
        <div class="bf-actions">
          <button id="bf-server-cancel">Cancel</button>
          <button id="bf-server-go" class="primary">Connect</button>
        </div>
      </div>
    `;
    document.body.appendChild(modalBg);

    const input = modalBg.querySelector('#bf-server-input');
    const recentList = modalBg.querySelector('#bf-recent-list');
    input.value = CURRENT_SERVER;

    RECENT_SERVERS.forEach((u) => {{
      const chip = document.createElement('button');
      chip.className = 'bf-chip';
      chip.textContent = u;
      chip.onclick = () => {{ input.value = u; }};
      recentList.appendChild(chip);
    }});

    window.__bfToggleServerModal = () => {{
      modalBg.classList.toggle('open');
      if (modalBg.classList.contains('open')) {{
        input.focus();
        input.select();
      }}
    }};

    hud.querySelector('#bf-hud-server').onclick = window.__bfToggleServerModal;
    modalBg.querySelector('#bf-server-cancel').onclick = () => modalBg.classList.remove('open');
    modalBg.onclick = (e) => {{ if (e.target === modalBg) modalBg.classList.remove('open'); }};
    const submitServer = () => {{
      const url = input.value.trim();
      if (url && window.ipc && window.ipc.postMessage) {{
        window.ipc.postMessage(JSON.stringify({{ type: 'switch_server', url }}));
      }}
      modalBg.classList.remove('open');
    }};
    modalBg.querySelector('#bf-server-go').onclick = submitServer;
    input.addEventListener('keydown', (e) => {{
      if (e.key === 'Enter') submitServer();
      if (e.key === 'Escape') modalBg.classList.remove('open');
    }});

    let currentLeaseOwner = null;
    const lockBtn = hud.querySelector('#bf-hud-lock');
    lockBtn.onclick = async () => {{
      try {{
        if (currentLeaseOwner === CLIENT_LABEL) {{
          await fetch('/api/coordinator/lease?lane=design', {{ method: 'DELETE' }});
        }} else {{
          const res = await fetch('/api/coordinator/lease', {{
            method: 'POST',
            headers: {{ 'Content-Type': 'application/json' }},
            body: JSON.stringify({{ lane: 'design', owner: CLIENT_LABEL, reason: 'Locked from ' + CLIENT_LABEL }}),
          }});
          if (res.status === 409) {{
            const body = await res.json();
            alert('Design lane is currently locked by ' + (body.lease && body.lease.owner || 'another Mac'));
          }}
        }}
        pollCoordinator();
      }} catch (_) {{}}
    }};

    const dot = hud.querySelector('#bf-hud-dot');
    const text = hud.querySelector('#bf-hud-text');

    async function pollCoordinator() {{
      try {{
        const res = await fetch('/api/coordinator');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const c = await res.json();
        const active = (c.activeJobs || []).length;
        const queued = (c.queuedJobs || []).length;
        const clients = (c.connectedClients || []).length;
        const designLease = (c.leases || []).find((l) => l.lane === 'design');
        currentLeaseOwner = designLease ? designLease.owner : null;

        if (active > 0 || queued > 0) {{
          dot.className = 'bf-dot busy';
          const first = c.activeJobs[0];
          text.textContent = `${{c.serverHost}} · ${{first ? first.lane + ': ' + first.label : 'Busy'}} (${{active}} active, ${{queued}} queued)`;
        }} else {{
          dot.className = 'bf-dot';
          text.textContent = `${{c.serverHost}} · ${{clients}} client${{clients === 1 ? '' : 's'}}`;
        }}

        if (designLease) {{
          lockBtn.className = 'locked';
          lockBtn.textContent = designLease.owner === CLIENT_LABEL ? 'Unlock' : `Locked: ${{designLease.owner}}`;
        }} else {{
          lockBtn.className = '';
          lockBtn.textContent = 'Lock';
        }}
      }} catch (_) {{
        dot.className = 'bf-dot err';
        text.textContent = 'Server offline';
      }}
    }}

    pollCoordinator();
    setInterval(pollCoordinator, 3000);
  }}

  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', mountOverlay);
  }} else {{
    mountOverlay();
  }}
}})();
"#
    )
}

fn main() -> wry::Result<()> {
    let mut cfg = load_config();
    if let Some(cli_url) = parse_cli_url() {
        cfg.server_url = cli_url.clone();
        if !cfg.recent_servers.contains(&cli_url) {
            cfg.recent_servers.insert(0, cli_url);
            cfg.recent_servers.truncate(6);
        }
        save_config(&cfg);
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // Native macOS Menu Bar via muda
    let menu_bar = Menu::new();

    let app_menu = Submenu::new("BuilderFlow", true);
    let _ = app_menu.append_items(&[
        &PredefinedMenuItem::about(Some("About BuilderFlow"), None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::hide(None),
        &PredefinedMenuItem::hide_others(None),
        &PredefinedMenuItem::show_all(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::quit(None),
    ]);
    let _ = menu_bar.append(&app_menu);

    let edit_menu = Submenu::new("Edit", true);
    let _ = edit_menu.append_items(&[
        &PredefinedMenuItem::undo(None),
        &PredefinedMenuItem::redo(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::cut(None),
        &PredefinedMenuItem::copy(None),
        &PredefinedMenuItem::paste(None),
        &PredefinedMenuItem::select_all(None),
    ]);
    let _ = menu_bar.append(&edit_menu);

    let server_menu = Submenu::new("Server", true);
    let item_switch = MenuItem::new(
        "Connect to Server…",
        true,
        Some(Accelerator::new(Some(Modifiers::SUPER), Code::KeyK)),
    );
    let item_local = MenuItem::new("Use Local Server (127.0.0.1:4848)", true, None);
    let item_reload = MenuItem::new(
        "Reload",
        true,
        Some(Accelerator::new(Some(Modifiers::SUPER), Code::KeyR)),
    );
    let _ = server_menu.append_items(&[&item_switch, &item_local, &PredefinedMenuItem::separator(), &item_reload]);
    let _ = menu_bar.append(&server_menu);

    let window_menu = Submenu::new("Window", true);
    let _ = window_menu.append_items(&[
        &PredefinedMenuItem::minimize(None),
        &PredefinedMenuItem::maximize(None),
        &PredefinedMenuItem::close_window(None),
    ]);
    let _ = menu_bar.append(&window_menu);

    let window = WindowBuilder::new()
        .with_title(format!("BuilderFlow — {} ({})", cfg.server_url, cfg.client_label))
        .with_inner_size(tao::dpi::LogicalSize::new(1360.0, 860.0))
        .build(&event_loop)
        .expect("Failed to create window");

    #[cfg(target_os = "macos")]
    menu_bar.init_for_nsapp();

    let switch_id = item_switch.id().clone();
    let local_id = item_local.id().clone();
    let reload_id = item_reload.id().clone();
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        if event.id == switch_id {
            let _ = menu_proxy.send_event(UserEvent::ToggleServerModal);
        } else if event.id == local_id {
            let _ = menu_proxy.send_event(UserEvent::Navigate("http://127.0.0.1:4848".to_string()));
        } else if event.id == reload_id {
            let _ = menu_proxy.send_event(UserEvent::Reload);
        }
    }));

    let current_server = Arc::new(Mutex::new(cfg.server_url.clone()));
    let active_downloads: Arc<Mutex<HashMap<String, PathBuf>>> = Arc::new(Mutex::new(HashMap::new()));
    let completed_downloads: Arc<Mutex<Vec<PathBuf>>> = Arc::new(Mutex::new(Vec::new()));

    let init_script = build_init_script(&cfg.client_label, &cfg.server_url, &cfg.recent_servers);
    let ipc_proxy = proxy.clone();
    let ipc_completed = Arc::clone(&completed_downloads);
    let nw_server = Arc::clone(&current_server);
    let dl_start_map = Arc::clone(&active_downloads);
    let dl_done_map = Arc::clone(&active_downloads);
    let dl_done_completed = Arc::clone(&completed_downloads);
    let dl_done_proxy = proxy.clone();

    let webview = WebViewBuilder::new()
        .with_url(&cfg.server_url)
        .with_initialization_script(&init_script)
        .with_clipboard(true)
        .with_new_window_req_handler(move |url| {
            let server = nw_server
                .lock()
                .map(|s| s.clone())
                .unwrap_or_else(|_| "http://127.0.0.1:4848".to_string());
            if is_external_http_url(&url, &server) {
                open_external_url(&url);
                return false;
            }
            true
        })
        .with_download_started_handler(move |url, path| {
            let dir = downloads_dir();
            let target = unique_download_path(&dir, path);
            if let Ok(mut map) = dl_start_map.lock() {
                map.insert(url, target.clone());
            }
            *path = target;
            true
        })
        .with_download_completed_handler(move |url, reported_path, success| {
            let resolved_path = dl_done_map
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&url))
                .or(reported_path);
            let filename = resolved_path
                .as_ref()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            let path_str = if success {
                if let Some(ref p) = resolved_path {
                    if let Ok(mut list) = dl_done_completed.lock() {
                        if list.len() >= 50 {
                            list.remove(0);
                        }
                        list.push(p.clone());
                    }
                    p.to_string_lossy().to_string()
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            let _ = dl_done_proxy.send_event(UserEvent::DownloadNotice {
                filename,
                path: path_str,
                success,
            });
        })
        .with_ipc_handler(move |req| {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(req.body()) {
                match val.get("type").and_then(|v| v.as_str()) {
                    Some("switch_server") => {
                        if let Some(url) = val.get("url").and_then(|v| v.as_str()) {
                            let _ = ipc_proxy.send_event(UserEvent::Navigate(normalize_url(url)));
                        }
                    }
                    Some("open_external") => {
                        if let Some(url) = val.get("url").and_then(|v| v.as_str()) {
                            open_external_url(url);
                        }
                    }
                    Some("reveal_download") => {
                        if let Some(path_str) = val.get("path").and_then(|v| v.as_str()) {
                            let requested = PathBuf::from(path_str);
                            let allowed = ipc_completed
                                .lock()
                                .map(|list| list.iter().any(|p| p == &requested))
                                .unwrap_or(false);
                            if allowed && requested.exists() {
                                reveal_in_finder(&requested);
                            }
                        }
                    }
                    _ => {}
                }
            }
        })
        .build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *control_flow = ControlFlow::Exit,

            Event::UserEvent(user_event) => match user_event {
                UserEvent::Navigate(url) => {
                    cfg.server_url = url.clone();
                    if let Ok(mut s) = current_server.lock() {
                        *s = url.clone();
                    }
                    if !cfg.recent_servers.contains(&url) {
                        cfg.recent_servers.insert(0, url.clone());
                        cfg.recent_servers.truncate(6);
                    }
                    save_config(&cfg);
                    window.set_title(&format!("BuilderFlow — {} ({})", cfg.server_url, cfg.client_label));
                    let _ = webview.load_url(&url);
                }
                UserEvent::Reload => {
                    let _ = webview.evaluate_script("window.location.reload()");
                }
                UserEvent::ToggleServerModal => {
                    let _ = webview.evaluate_script("window.__bfToggleServerModal && window.__bfToggleServerModal()");
                }
                UserEvent::DownloadNotice {
                    filename,
                    path,
                    success,
                } => {
                    let fname_json = serde_json::to_string(&filename).unwrap_or_else(|_| "\"file\"".to_string());
                    let path_json = serde_json::to_string(&path).unwrap_or_else(|_| "\"\"".to_string());
                    let js = format!(
                        "window.__bfNotifyDownload && window.__bfNotifyDownload({fname_json}, {path_json}, {success});"
                    );
                    let _ = webview.evaluate_script(&js);
                }
            },

            _ => {}
        }
    });
}
