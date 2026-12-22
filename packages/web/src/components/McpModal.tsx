import React, { useEffect, useState } from 'react';
import { Check, Copy, Terminal, X } from 'lucide-react';

interface McpModalProps {
  onClose: () => void;
  nudgeConfig: { command?: string; webhookUrl?: string };
  onSaveNudge: (cfg: { command?: string; webhookUrl?: string }) => Promise<void>;
}

export const McpModal: React.FC<McpModalProps> = ({ onClose, nudgeConfig, onSaveNudge }) => {
  const [configData, setConfigData] = useState<{
    streamableHttpUrl: string;
    antigravityAndT3CodeHttp: unknown;
    stdioFallback: unknown;
  } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [command, setCommand] = useState(nudgeConfig.command ?? '');
  const [webhookUrl, setWebhookUrl] = useState(nudgeConfig.webhookUrl ?? '');

  useEffect(() => {
    fetch('/api/mcp/config')
      .then((r) => r.json())
      .then(setConfigData)
      .catch(() => {});
  }, []);

  const copyText = (key: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="card-row">
          <strong style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15 }}>
            <Terminal size={16} color="#f59e0b" /> Connect t3code or Antigravity via MCP
          </strong>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 12 }}>
          BuilderFlow runs 100% locally (or over your private LAN/WireGuard/Tailscale tunnel) with zero external
          cloud connectivity. Connect either via live Streamable HTTP (recommended — updates this 3D UI in real time)
          or stdio:
        </p>

        <div className="card-item">
          <div className="card-row">
            <strong>Option A — Streamable HTTP (t3code & Antigravity Live Sync)</strong>
            {configData && (
              <button
                type="button"
                onClick={() => copyText('http', JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2))}
              >
                {copied === 'http' ? <Check size={13} /> : <Copy size={13} />} Copy JSON
              </button>
            )}
          </div>
          <pre className="code-snippet">
            {configData ? JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2) : 'Loading…'}
          </pre>
        </div>

        <div className="card-item">
          <div className="card-row">
            <strong>Option B — Local Stdio MCP</strong>
            {configData && (
              <button
                type="button"
                onClick={() => copyText('stdio', JSON.stringify(configData.stdioFallback, null, 2))}
              >
                {copied === 'stdio' ? <Check size={13} /> : <Copy size={13} />} Copy JSON
              </button>
            )}
          </div>
          <pre className="code-snippet">
            {configData ? JSON.stringify(configData.stdioFallback, null, 2) : 'Loading…'}
          </pre>
        </div>

        <div className="card-item">
          <strong>Optional Local Nudge & Offline Alert Webhook</strong>
          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            When you click &ldquo;Send to Agent&rdquo; or a critical print alert fires, BuilderFlow queues it in MCP
            and can also POST to a local LAN endpoint (e.g. Home Assistant, ntfy, or a t3code bridge) or run a local CLI command.
          </span>
          <div className="field">
            <label>Local Webhook URL (LAN/Tunnel)</label>
            <input
              type="text"
              placeholder="http://127.0.0.1:8090/builderflow-hook"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
            />
          </div>
          <div className="field">
            <label>Local CLI Nudge Command (receives handoff prompt as argument)</label>
            <input
              type="text"
              placeholder="e.g. notify-send BuilderFlow"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn-primary"
              onClick={async () => {
                await onSaveNudge({
                  webhookUrl: webhookUrl.trim() || undefined,
                  command: command.trim() || undefined,
                });
                onClose();
              }}
            >
              Save Nudge Settings
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
