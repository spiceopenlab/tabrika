#!/usr/bin/env node
// tabrika-mcp: Tabrika's MCP server on stdio, for an MCP agent tool on this Mac (never hosted). It is one agent: every
// tool runs the `tabrika` CLI with this process's agent name, and its tabs close when the tool that started it goes.
// stdout carries the protocol alone: logs go to stderr.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readTokenFile } from '../cli/pair.ts';
import { spawnOptions } from '../platform/command.ts';
import { cliEnvironment, createServer, type Result } from './server.ts';

/** Fixed for the process's life: every call lands in the same session and tabs. A paired agent is the one its token
 * file names (TABRIKA_TOKEN_FILE). */
const AGENT = pairedAgent() ?? (process.env.TABRIKA_AGENT || `mcp-${randomBytes(3).toString('hex')}`);

function pairedAgent(): string | undefined {
  const file = process.env.TABRIKA_TOKEN_FILE;
  if (!file) return undefined;
  try {
    return readTokenFile(file).agent;
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
}
const CLI = fileURLToPath(new URL('../cli/main.ts', import.meta.url));
/** How long closing the tabs may take before the server exits anyway. */
const DONE_MS = 20_000;

function run(args: string[], client?: string): Promise<Result> {
  const env = cliEnvironment(process.env, AGENT, client);
  return new Promise((resolve) => {
    // Never a console window on Windows for a tool's call, and never a shell.
    const child = spawn(
      process.execPath,
      [CLI, ...args],
      spawnOptions({ env, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] }),
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) =>
      resolve({ status: 5, stdout: '', stderr: `tabrika: cannot run the CLI: ${error.message}` }),
    );
    child.on('close', (status) =>
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }),
    );
  });
}

let closing = false;

/** Closes this agent's tabs once, then exits: the tool that started the server is gone or asked it to stop. */
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), DONE_MS).unref();
  const { stdout, stderr } = await run(['done']);
  process.stderr.write(stdout + stderr);
  process.exit(0);
}

const server = createServer({
  run,
  readFile: (path) => readFile(path),
  removeFile: (path) => rm(path, { force: true }),
});
process.stdin.on('end', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
await server.connect(new StdioServerTransport());
console.error(`tabrika-mcp: serving as agent ${AGENT}`);
