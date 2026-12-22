#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BuilderFlowRuntime } from './runtime.js';
import { createBuilderFlowMcpServer } from './mcp.js';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return undefined;
}

async function main() {
  const workspaceDir = parseArg('--workspace') || process.env.BUILDERFLOW_WORKSPACE || process.cwd();
  const runtime = new BuilderFlowRuntime(workspaceDir);
  await runtime.start({ seedDemo: true });

  const mcpServer = createBuilderFlowMcpServer(runtime);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('close', () => {
    void runtime.stop();
  });
}

main().catch((err) => {
  process.stderr.write(`builderflow-mcp fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
