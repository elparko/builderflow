import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  Link2,
  Loader2,
  Plug,
  Sparkles,
  Unplug,
  X,
} from 'lucide-react';

interface McpModalProps {
  onClose: () => void;
  wsConnected: boolean;
  nudgeConfig: { command?: string; webhookUrl?: string };
  onSaveNudge: (cfg: { command?: string; webhookUrl?: string }) => Promise<void>;
}

type HarnessId = 'antigravity' | 'claude' | 'cursor' | 'webhook';

interface HarnessEntry {
  id: HarnessId;
  name: string;
  description: string;
  connected: boolean;
  configPath?: string;
  url?: string;
  cliAvailable?: boolean;
  cliPath?: string;
  detail?: string;
}

interface HarnessStatusResponse {
  mcpUrl: string;
  harnesses: HarnessEntry[];
}

const MCP_HARNESS_ORDER: Array<Exclude<HarnessId, 'webhook'>> = [
  'antigravity',
  'claude',
  'cursor',
];

const HARNESS_FALLBACKS: Record<
  Exclude<HarnessId, 'webhook'>,
  { name: string; description: string }
> = {
  antigravity: {
    name: 'Antigravity / T3 Code',
    description: 'Connects ~/.gemini/config/mcp_config.json automatically.',
  },
  claude: {
    name: 'Claude Code',
    description: 'Registers BuilderFlow via the claude CLI.',
  },
  cursor: {
    name: 'Cursor',
    description: 'Connects ~/.cursor/mcp.json automatically.',
  },
};

export const McpModal: React.FC<McpModalProps> = ({
  onClose,
  wsConnected,
  nudgeConfig,
  onSaveNudge,
}) => {
  const [statusData, setStatusData] = useState<HarnessStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [busyId, setBusyId] = useState<HarnessId | null>(null);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [webhookSaved, setWebhookSaved] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [configData, setConfigData] = useState<{
    streamableHttpUrl: string;
    antigravityAndT3CodeHttp: unknown;
    stdioFallback: unknown;
  } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [webhookUrl, setWebhookUrl] = useState(nudgeConfig.webhookUrl ?? '');

  useEffect(() => {
    setWebhookUrl(nudgeConfig.webhookUrl ?? '');
  }, [nudgeConfig.webhookUrl]);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/harness/status');
      if (!res.ok) throw new Error(`Status check failed (${res.status})`);
      const data = (await res.json()) as HarnessStatusResponse;
      setStatusData(data);
      const webhookEntry = data.harnesses?.find((h) => h.id === 'webhook');
      if (webhookEntry?.url !== undefined && !nudgeConfig.webhookUrl) {
        setWebhookUrl(webhookEntry.url);
      }
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Unable to check agent connections.',
      });
    } finally {
      setLoadingStatus(false);
    }
  }, [nudgeConfig.webhookUrl]);

  useEffect(() => {
    void loadStatus();
    fetch('/api/mcp/config')
      .then((r) => r.json())
      .then(setConfigData)
      .catch(() => {});
  }, [loadStatus]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleToggleHarness = async (id: Exclude<HarnessId, 'webhook'>, connected: boolean) => {
    setBusyId(id);
    setFeedback(null);
    try {
      const endpoint = connected ? '/api/harness/disconnect' : '/api/harness/connect';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ harness: id }),
      });
      const payload = (await res.json()) as {
        ok?: boolean;
        error?: string;
        message?: string;
        status?: HarnessStatusResponse;
      };
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error || `Failed to ${connected ? 'disconnect' : 'connect'}.`);
      }
      if (payload.status) {
        setStatusData(payload.status);
      } else {
        await loadStatus();
      }
      setFeedback({
        kind: 'ok',
        text: payload.message || (connected ? 'Disconnected.' : 'Connected.'),
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Connection update failed.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveWebhook = async () => {
    setSavingWebhook(true);
    setWebhookSaved(false);
    setFeedback(null);
    try {
      const nextUrl = webhookUrl.trim();
      await onSaveNudge({
        webhookUrl: nextUrl,
        ...(nudgeConfig.command !== undefined ? { command: nudgeConfig.command } : {}),
      });
      await loadStatus();
      setWebhookSaved(true);
      setFeedback({
        kind: 'ok',
        text: nextUrl ? 'Handoff webhook saved.' : 'Handoff webhook cleared.',
      });
      setTimeout(() => setWebhookSaved(false), 1800);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save webhook URL.',
      });
    } finally {
      setSavingWebhook(false);
    }
  };

  const copyText = (key: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 1800);
  };

  const mcpHarnesses = MCP_HARNESS_ORDER.map((id) => {
    const found = statusData?.harnesses.find((h) => h.id === id);
    return (
      found ?? {
        id,
        name: HARNESS_FALLBACKS[id].name,
        description: HARNESS_FALLBACKS[id].description,
        connected: false,
      }
    );
  });

  const webhookConnected = Boolean(webhookUrl.trim());

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ width: 'min(540px, 92vw)', gap: 16 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="card-row" style={{ alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={15} color="#4f8ff7" />
              <strong style={{ fontSize: 15, letterSpacing: '-0.01em' }}>Connect an Agent</strong>
              <span className={`chip ${wsConnected ? 'chip-ok' : 'chip-err'}`}>
                {wsConnected ? 'Live' : 'Offline'}
              </span>
            </div>
            <button type="button" className="icon-btn" onClick={onClose} title="Close">
              <X size={15} />
            </button>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
            BuilderFlow works standalone. Connect an AI agent anytime to iterate on 3D parts and
            PCBs.
          </p>
        </div>

        {/* Inline Feedback */}
        {feedback && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '8px 10px',
              borderRadius: 'var(--radius-sm)',
              fontSize: 12,
              background: feedback.kind === 'ok' ? 'var(--status-ok-soft)' : 'var(--status-err-soft)',
              border: `1px solid ${
                feedback.kind === 'ok' ? 'var(--status-ok-border)' : 'var(--status-err-border)'
              }`,
              color: feedback.kind === 'ok' ? '#6ee7b7' : '#fca5a5',
            }}
          >
            {feedback.kind === 'ok' ? <Check size={13} /> : <AlertCircle size={13} />}
            <span style={{ flex: 1 }}>{feedback.text}</span>
          </div>
        )}

        {/* One-Click Harness Cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {mcpHarnesses.map((harness) => {
            const id = harness.id as Exclude<HarnessId, 'webhook'>;
            const isBusy = busyId === id;
            const cliMissing = id === 'claude' && harness.cliAvailable === false;
            return (
              <div
                key={id}
                className="card-item"
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '12px 14px',
                  borderColor: harness.connected
                    ? 'var(--status-ok-border)'
                    : 'var(--border-subtle)',
                  background: harness.connected
                    ? 'rgba(52, 211, 153, 0.045)'
                    : 'rgba(255, 255, 255, 0.025)',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                      {harness.name}
                    </strong>
                    {loadingStatus ? (
                      <span className="chip" style={{ color: 'var(--text-muted)' }}>
                        Checking…
                      </span>
                    ) : harness.connected ? (
                      <span className="chip chip-ok">
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: '50%',
                            background: 'var(--status-ok)',
                            display: 'inline-block',
                          }}
                        />
                        Connected
                      </span>
                    ) : (
                      <span className="chip" style={{ color: 'var(--text-muted)' }}>
                        Not connected
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    {cliMissing
                      ? 'Claude CLI not found on PATH — install it or use manual config below.'
                      : harness.detail
                        ? harness.detail
                        : harness.description}
                  </span>
                </div>

                <button
                  type="button"
                  disabled={loadingStatus || isBusy || (cliMissing && !harness.connected)}
                  className={harness.connected ? '' : 'btn-primary'}
                  onClick={() => void handleToggleHarness(id, harness.connected)}
                  style={{ flexShrink: 0, minWidth: 102 }}
                >
                  {isBusy ? (
                    <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : harness.connected ? (
                    <Unplug size={13} />
                  ) : (
                    <Plug size={13} />
                  )}
                  {isBusy
                    ? harness.connected
                      ? 'Removing…'
                      : 'Connecting…'
                    : harness.connected
                      ? 'Disconnect'
                      : 'Connect'}
                </button>
              </div>
            );
          })}
        </div>

        {/* Live Chat Handoff Webhook Row */}
        <div
          className="card-item"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '12px 14px',
            background: 'rgba(255, 255, 255, 0.02)',
          }}
        >
          <div className="card-row" style={{ alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Link2 size={13} color="#9ca3af" />
              <strong style={{ fontSize: 12.5 }}>Live Chat Handoff</strong>
              <span
                className={`chip ${webhookConnected ? 'chip-ok' : ''}`}
                style={!webhookConnected ? { color: 'var(--text-muted)' } : undefined}
              >
                {webhookConnected ? 'Active' : 'Optional'}
              </span>
            </div>
          </div>
          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            Optional webhook URL so clicking <strong>Send to Agent</strong> pushes straight back to
            your chat.
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="text"
              placeholder="https://… or http://127.0.0.1:8090/hook"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              style={{ flex: 1, fontSize: 12 }}
            />
            <button
              type="button"
              className="btn-primary"
              disabled={savingWebhook}
              onClick={() => void handleSaveWebhook()}
              style={{ flexShrink: 0, minWidth: 74 }}
            >
              {savingWebhook ? (
                <Loader2 size={13} />
              ) : webhookSaved ? (
                <Check size={13} />
              ) : null}
              {webhookSaved ? 'Saved' : 'Save'}
            </button>
          </div>
        </div>

        {/* Collapsed-by-default Advanced / Manual MCP Config */}
        <details
          className="drawer-details"
          onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ChevronRight
                size={13}
                style={{
                  transform: advancedOpen ? 'rotate(90deg)' : 'rotate(0deg)',
                  transition: 'transform 0.14s ease',
                }}
              />
              Advanced / Manual MCP Config
            </span>
            <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              Custom clients / remote Mac
            </span>
          </summary>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="card-row" style={{ alignItems: 'center' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 500 }}>
                  HTTP Endpoint JSON
                </span>
                {configData && (
                  <button
                    type="button"
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                    onClick={() =>
                      copyText('http', JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2))
                    }
                  >
                    {copied === 'http' ? <Check size={12} /> : <Copy size={12} />}{' '}
                    {copied === 'http' ? 'Copied' : 'Copy'}
                  </button>
                )}
              </div>
              <pre className="code-snippet">
                {configData
                  ? JSON.stringify(configData.antigravityAndT3CodeHttp, null, 2)
                  : 'Loading…'}
              </pre>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="card-row" style={{ alignItems: 'center' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 500 }}>
                  Stdio Fallback JSON
                </span>
                {configData && (
                  <button
                    type="button"
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                    onClick={() =>
                      copyText('stdio', JSON.stringify(configData.stdioFallback, null, 2))
                    }
                  >
                    {copied === 'stdio' ? <Check size={12} /> : <Copy size={12} />}{' '}
                    {copied === 'stdio' ? 'Copied' : 'Copy'}
                  </button>
                )}
              </div>
              <pre className="code-snippet">
                {configData ? JSON.stringify(configData.stdioFallback, null, 2) : 'Loading…'}
              </pre>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
};
