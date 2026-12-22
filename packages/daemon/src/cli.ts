#!/usr/bin/env node
import path from 'node:path';
import { discoverCc2Printers } from '@builderflow/core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BuilderFlowRuntime } from './runtime.js';
import { createBuilderFlowMcpServer } from './mcp.js';
import { startDaemonServer } from './server.js';

function parseArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function main() {
  const cmd = process.argv[2] || 'up';
  const workspaceDir = path.resolve(
    parseArg('--workspace') || process.env.BUILDERFLOW_WORKSPACE || process.cwd(),
  );

  if (cmd === 'discover') {
    process.stdout.write('Scanning LAN UDP port 52700 for Elegoo Centauri 2 / CC2 printers...\n');
    const printers = await discoverCc2Printers(3000);
    if (printers.length === 0) {
      process.stdout.write('No Elegoo CC2 printers responded on local broadcast (ensure LAN-Only Mode is enabled).\n');
    } else {
      process.stdout.write(`${JSON.stringify(printers, null, 2)}\n`);
    }
    return;
  }

  if (cmd === 'mcp') {
    const runtime = new BuilderFlowRuntime(workspaceDir);
    await runtime.start({ seedDemo: true });
    const mcpServer = createBuilderFlowMcpServer(runtime);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    return;
  }

  if (cmd === 'up') {
    const host = parseArg('--host', process.env.BUILDERFLOW_HOST || '127.0.0.1')!;
    const port = Number(parseArg('--port', process.env.BUILDERFLOW_PORT || '4848'));
    const runtime = new BuilderFlowRuntime(workspaceDir);
    await runtime.start({ seedDemo: true });
    const { close } = await startDaemonServer(runtime, { host, port });

    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    process.stdout.write(
      [
        `BuilderFlow Daemon ready (100% LAN/offline mode)`,
        `  Workspace:   ${workspaceDir}`,
        `  Oversight UI: http://${displayHost}:${port}`,
        `  MCP (HTTP):   http://${displayHost}:${port}/mcp`,
        `  Printer Mode: ${runtime.printer.getTelemetry().model}`,
        '',
      ].join('\n'),
    );

    const shutdown = async () => {
      await close();
      await runtime.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  process.stdout.write(
    [
      'Usage:',
      '  builderflow up [--host 127.0.0.1|0.0.0.0] [--port 4848] [--workspace <dir>]',
      '  builderflow mcp [--workspace <dir>]',
      '  builderflow discover',
    ].join('\n') + '\n',
  );
}

main().catch((err) => {
  process.stderr.write(`builderflow error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
