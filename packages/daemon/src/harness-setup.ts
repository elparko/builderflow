import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BuilderFlowRuntime } from './runtime.js';

const execFileAsync = promisify(execFile);

export type HarnessId = 'antigravity' | 'claude' | 'cursor' | 'webhook';

export interface HarnessEntry {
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

export interface HarnessStatusResponse {
  mcpUrl: string;
  harnesses: HarnessEntry[];
  antigravity: { connected: boolean; url?: string; configPath: string };
  claude: {
    connected: boolean;
    url?: string;
    configPath: string;
    cliAvailable: boolean;
    cliPath?: string;
  };
  cursor: { connected: boolean; url?: string; configPath: string };
  webhook: { connected: boolean; url?: string };
}

export interface HarnessActionResult {
  ok: boolean;
  harness: HarnessId;
  message: string;
  status: HarnessStatusResponse;
}

const VALID_HARNESS_IDS = new Set<string>(['antigravity', 'claude', 'cursor', 'webhook']);

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && VALID_HARNESS_IDS.has(value);
}

function getAntigravityConfigPath(): string {
  return path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
}

function getClaudeConfigPath(): string {
  return path.join(os.homedir(), '.claude.json');
}

function getCursorConfigPath(): string {
  return path.join(os.homedir(), '.cursor', 'mcp.json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractBuilderFlowUrl(config: Record<string, unknown> | null): {
  present: boolean;
  url?: string;
} {
  if (!config || !isPlainObject(config.mcpServers)) {
    return { present: false };
  }
  const entry = config.mcpServers.builderflow;
  if (!isPlainObject(entry)) {
    return { present: false };
  }
  const url = typeof entry.url === 'string' ? entry.url : undefined;
  return { present: true, url };
}

async function readJsonFileIfExists(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error(`Expected JSON object in ${filePath}`);
    }
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function readJsonFileSafe(filePath: string): Promise<{
  data: Record<string, unknown> | null;
  error?: string;
}> {
  try {
    const data = await readJsonFileIfExists(filePath);
    return { data };
  } catch (err) {
    return {
      data: null,
      error: err instanceof Error ? err.message : `Failed to read ${filePath}`,
    };
  }
}

async function writeJsonFileAtomic(filePath: string, data: Record<string, unknown>): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function upsertMcpServerConfig(filePath: string, mcpUrl: string): Promise<void> {
  const existing = (await readJsonFileIfExists(filePath)) ?? {};
  const servers = isPlainObject(existing.mcpServers) ? { ...existing.mcpServers } : {};
  servers.builderflow = { url: mcpUrl };
  await writeJsonFileAtomic(filePath, {
    ...existing,
    mcpServers: servers,
  });
}

async function removeMcpServerConfig(filePath: string): Promise<boolean> {
  const existing = await readJsonFileIfExists(filePath);
  if (!existing || !isPlainObject(existing.mcpServers)) {
    return false;
  }
  if (!('builderflow' in existing.mcpServers)) {
    return false;
  }
  const servers = { ...existing.mcpServers };
  delete servers.builderflow;
  await writeJsonFileAtomic(filePath, {
    ...existing,
    mcpServers: servers,
  });
  return true;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveClaudeBinary(): Promise<string | null> {
  const home = os.homedir();
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, 'claude')),
    path.join(home, '.npm-global', 'bin', 'claude'),
    path.join(home, '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

function validateHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must start with http:// or https://.`);
  }
  return trimmed;
}

function getCliErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    if (stderr) return stderr;
    if (stdout) return stdout;
    if (typeof e.message === 'string' && e.message.trim()) return e.message.trim();
  }
  return fallback;
}

export async function getHarnessStatus(
  runtime: BuilderFlowRuntime,
  mcpUrl: string,
): Promise<HarnessStatusResponse> {
  const antigravityPath = getAntigravityConfigPath();
  const claudePath = getClaudeConfigPath();
  const cursorPath = getCursorConfigPath();

  const [agRes, claudeRes, cursorRes, claudeBin] = await Promise.all([
    readJsonFileSafe(antigravityPath),
    readJsonFileSafe(claudePath),
    readJsonFileSafe(cursorPath),
    resolveClaudeBinary(),
  ]);

  const agInfo = extractBuilderFlowUrl(agRes.data);
  const claudeInfo = extractBuilderFlowUrl(claudeRes.data);
  const cursorInfo = extractBuilderFlowUrl(cursorRes.data);

  const webhookRaw = runtime.store.getState().nudgeConfig?.webhookUrl?.trim() || '';
  const webhookConnected = webhookRaw.length > 0;

  const harnesses: HarnessEntry[] = [
    {
      id: 'antigravity',
      name: 'Antigravity / T3 Code',
      description: 'Writes builderflow into ~/.gemini/config/mcp_config.json',
      connected: agInfo.present,
      configPath: antigravityPath,
      url: agInfo.url,
      detail: agRes.error,
    },
    {
      id: 'claude',
      name: 'Claude Code',
      description: 'Uses claude mcp add/remove (--scope user, http transport)',
      connected: claudeInfo.present,
      configPath: claudePath,
      url: claudeInfo.url,
      cliAvailable: Boolean(claudeBin),
      cliPath: claudeBin ?? undefined,
      detail: claudeRes.error ?? (!claudeBin ? 'claude CLI not found on PATH' : undefined),
    },
    {
      id: 'cursor',
      name: 'Cursor',
      description: 'Writes builderflow into ~/.cursor/mcp.json',
      connected: cursorInfo.present,
      configPath: cursorPath,
      url: cursorInfo.url,
      detail: cursorRes.error,
    },
    {
      id: 'webhook',
      name: 'Live Chat Handoff Webhook',
      description: 'Pushes "Send to Agent" pins straight back to your chat',
      connected: webhookConnected,
      url: webhookConnected ? webhookRaw : undefined,
    },
  ];

  return {
    mcpUrl,
    harnesses,
    antigravity: {
      connected: agInfo.present,
      url: agInfo.url,
      configPath: antigravityPath,
    },
    claude: {
      connected: claudeInfo.present,
      url: claudeInfo.url,
      configPath: claudePath,
      cliAvailable: Boolean(claudeBin),
      cliPath: claudeBin ?? undefined,
    },
    cursor: {
      connected: cursorInfo.present,
      url: cursorInfo.url,
      configPath: cursorPath,
    },
    webhook: {
      connected: webhookConnected,
      url: webhookConnected ? webhookRaw : undefined,
    },
  };
}

export async function connectHarness(
  runtime: BuilderFlowRuntime,
  defaultMcpUrl: string,
  input: {
    harness: HarnessId;
    mcpUrl?: string;
    webhookUrl?: string;
  },
): Promise<HarnessActionResult> {
  const { harness } = input;

  if (harness === 'webhook') {
    const webhookUrl = validateHttpUrl(input.webhookUrl ?? '', 'Webhook URL');
    await runtime.store.updateNudgeConfig({ webhookUrl });
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Live chat handoff webhook saved.',
      status,
    };
  }

  const targetMcpUrl = validateHttpUrl(input.mcpUrl ?? defaultMcpUrl, 'MCP URL');

  if (harness === 'antigravity') {
    await upsertMcpServerConfig(getAntigravityConfigPath(), targetMcpUrl);
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Connected Antigravity / T3 Code.',
      status,
    };
  }

  if (harness === 'cursor') {
    await upsertMcpServerConfig(getCursorConfigPath(), targetMcpUrl);
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Connected Cursor.',
      status,
    };
  }

  // Claude Code via CLI
  const claudeBin = await resolveClaudeBinary();
  if (!claudeBin) {
    throw new Error(
      'Claude Code CLI (`claude`) is not installed or not on PATH. Install Claude Code or copy the manual JSON below.',
    );
  }

  const existing = await readJsonFileSafe(getClaudeConfigPath());
  const existingInfo = extractBuilderFlowUrl(existing.data);
  if (existingInfo.present && existingInfo.url !== targetMcpUrl) {
    try {
      await execFileAsync(claudeBin, ['mcp', 'remove', '--scope', 'user', 'builderflow'], {
        timeout: 15000,
      });
    } catch {
      // Proceed to add; add will surface any persistent error clearly.
    }
  }

  if (!existingInfo.present || existingInfo.url !== targetMcpUrl) {
    try {
      await execFileAsync(
        claudeBin,
        ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'builderflow', targetMcpUrl],
        { timeout: 15000 },
      );
    } catch (err) {
      throw new Error(
        getCliErrorMessage(err, 'Failed to register BuilderFlow with Claude Code CLI.'),
      );
    }
  }

  const status = await getHarnessStatus(runtime, defaultMcpUrl);
  return {
    ok: true,
    harness,
    message: 'Connected Claude Code.',
    status,
  };
}

export async function disconnectHarness(
  runtime: BuilderFlowRuntime,
  defaultMcpUrl: string,
  harness: HarnessId,
): Promise<HarnessActionResult> {
  if (harness === 'webhook') {
    await runtime.store.updateNudgeConfig({ webhookUrl: '' });
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Cleared live chat handoff webhook.',
      status,
    };
  }

  if (harness === 'antigravity') {
    await removeMcpServerConfig(getAntigravityConfigPath());
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Disconnected Antigravity / T3 Code.',
      status,
    };
  }

  if (harness === 'cursor') {
    await removeMcpServerConfig(getCursorConfigPath());
    const status = await getHarnessStatus(runtime, defaultMcpUrl);
    return {
      ok: true,
      harness,
      message: 'Disconnected Cursor.',
      status,
    };
  }

  // Claude Code via CLI
  const claudeBin = await resolveClaudeBinary();
  if (!claudeBin) {
    throw new Error(
      'Claude Code CLI (`claude`) is not installed or not on PATH. Remove `builderflow` from ~/.claude.json manually.',
    );
  }

  try {
    await execFileAsync(claudeBin, ['mcp', 'remove', '--scope', 'user', 'builderflow'], {
      timeout: 15000,
    });
  } catch (err) {
    const msg = getCliErrorMessage(err, 'Failed to disconnect BuilderFlow from Claude Code CLI.');
    if (!/not found|no mcp server/i.test(msg)) {
      throw new Error(msg);
    }
  }

  const status = await getHarnessStatus(runtime, defaultMcpUrl);
  return {
    ok: true,
    harness,
    message: 'Disconnected Claude Code.',
    status,
  };
}
