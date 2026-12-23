import React, { useEffect, useState } from 'react';
import { Check, Copy, Terminal, X } from 'lucide-react';

interface McpModalProps {
  onClose: () => void;
  wsConnected: boolean;
  nudgeConfig: { command?: string; webhookUrl?: string };
  onSaveNudge: (cfg: { command?: string; webhookUrl?: string }) => Promise<void>;
}

export const McpModal: React.FC<McpModalProps> = ({
  onClose,
  wsConnected,
  nudgeConfig,
  onSaveNudge,
}) => {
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const copyText = (key: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="card-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Terminal size={15} color="#f59e0b" />
            <strong style={{ fontSize: 14 }}>MCP & Live Agent Sync</strong>
            <span className={`chip ${wsConnected ? 'chip-ok' : 'chip-err'}`}>
              {wsConnected ? 'WS Live' : 'Offline'}
            </span>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="Close (Esc)">
            <X size={15} />
          </button>
        </div>

        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 12 }}>
          100% local / private LAN MCP server. Connected agents drive camera views, part focus, callout
          layout, project switching, slicing, and print telemetry live over WebSocket with zero clicks.
        </p>

        <div className="card-item">
          <div className="card-row">
            <strong style={{ fontSize: 12 }}>Streamable HTTP (Recommended — Live UI Sync)</strong>
            {configData && (
              <button
                type="button"
                onClick={() => copyText('http', JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2))}
              >
                {copied === 'http' ? <Check size={12} /> : <Copy size={12} />} Copy
              </button>
            )}
          </div>
          <pre className="code-snippet">
            {configData ? JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2) : 'Loading…'}
          </pre>
        </div>

        <details className="drawer-details">
          <summary>
            <span>Local Stdio Fallback</span>
            <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>JSON</span>
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              {configData && (
                <button
                  type="button"
                  onClick={() => copyText('stdio', JSON.stringify(configData.stdioFallback, null, 2))}
                >
                  {copied === 'stdio' ? <Check size={12} /> : <Copy size={12} />} Copy
                </button>
              )}
            </div>
            <pre className="code-snippet">
              {configData ? JSON.stringify(configData.stdioFallback, null, 2) : 'Loading…'}
            </pre>
          </div>
        </details>

        <div className="card-item">
          <strong style={{ fontSize: 12 }}>Local Nudge & Offline Alert Webhook</strong>
          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            Optional LAN webhook or local CLI command invoked when feedback is submitted or a critical alert fires.
          </span>
          <div className="field-grid">
            <div className="field">
              <label>Local Webhook URL</label>
              <input
                type="text"
                placeholder="http://127.0.0.1:8090/hook"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
              />
            </div>
            <div className="field">
              <label>CLI Nudge Command</label>
              <input
                type="text"
                placeholder="e.g. notify-send BuilderFlow"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
              />
            </div>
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
              Save Settings
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
