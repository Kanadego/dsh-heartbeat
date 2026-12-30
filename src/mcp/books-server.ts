// Stdio MCP server exposing the three plaintext companion books (`ledger`,
// `corrections`, `excerpt`) so external MCP hosts (such as Antigravity) can
// share the exact same `$DSH_HOME/heartbeat-data` files live with DSH.
//
// Scope boundary:
//   - Included: `ledger`, `corrections`, `excerpt` (all plaintext UTF-8
//     Markdown, zero in-memory cache, cross-process `.lock` + fsync-before-rename).
//   - Excluded by design: `notepad` (coupled to beat/delivery ordinals),
//     `seed_report` (requires DSH in-process live delivery_id), `projects`
//     (cross-process commitOps avoided while #243819 stays single-process),
//     `person_read` / `person_write` (engine-room only).
//
// Transport contract (stdio JSON-RPC 2.0):
//   - stdout carries strictly newline-delimited JSON-RPC responses;
//   - JSON-RPC notifications (no `id`) yield no stdout line;
//   - diagnostics go to stderr only.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appendAuditLine } from '../core/audit-log.js';
import { createPathGuard } from '../core/path-guard.js';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../core/paths.js';
import { excerptFilePath } from '../excerpt/excerpt.js';
import { buildExcerptTool } from '../excerpt/tool.js';
import { runBookDoneMigrations } from '../ledger/archive.js';
import { correctionsFilePath, ledgerFilePath } from '../ledger/ledger.js';
import { buildCorrectionsTool, buildLedgerTool } from '../ledger/tool.js';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'heartbeat-books';
const SERVER_VERSION = '2.5.3';
export const BOOKS_AG_CONFIG_FILE = 'heartbeat-antigravity.json';

interface InternalBookTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: unknown): Promise<{ ok?: boolean; message?: string }>;
}

export interface BooksAgConfig {
  repoRoot?: string;
  dataDir?: string;
}

export interface BooksMcpOptions {
  dataDir?: string;
  configHintDir?: string;
  env?: NodeJS.ProcessEnv;
  serverInfo?: { name: string; version: string };
}

class RpcError extends Error {
  readonly rpcCode: number;
  readonly data?: Record<string, unknown>;
  constructor(rpcCode: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

/** Read optional local Antigravity config JSON (env always overrides file). */
export function readBooksAgConfig(
  env: NodeJS.ProcessEnv = process.env,
  configHintDir?: string,
): BooksAgConfig {
  const explicit = nonEmpty(env.HEARTBEAT_AG_CONFIG);
  const candidates = explicit
    ? [explicit]
    : [
        nonEmpty(env.PLUGIN_DATA) ? path.join(env.PLUGIN_DATA!.trim(), BOOKS_AG_CONFIG_FILE) : null,
        configHintDir ? path.join(configHintDir, BOOKS_AG_CONFIG_FILE) : null,
      ].filter((x): x is string => Boolean(x));

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isPlainRecord(parsed)) {
        return {
          ...(nonEmpty(parsed.repoRoot) ? { repoRoot: nonEmpty(parsed.repoRoot)! } : {}),
          ...(nonEmpty(parsed.dataDir) ? { dataDir: nonEmpty(parsed.dataDir)! } : {}),
        };
      }
    } catch {
      return {};
    }
  }
  return {};
}

/** Resolve explicit dataDir override (null = fall back to initWorkspace default `$DSH_HOME/heartbeat-data`). */
export function resolveBooksDataDir(opts: BooksMcpOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const cfg = readBooksAgConfig(env, opts.configHintDir);
  return nonEmpty(opts.dataDir) ?? nonEmpty(env.HEARTBEAT_DATA_DIR) ?? nonEmpty(cfg.dataDir);
}

export interface BooksMcpHandler {
  readonly dataDir: string;
  handleMethod(method: string, params?: unknown): Promise<unknown>;
  processMessage(request: unknown): Promise<Record<string, unknown> | null>;
}

export function createBooksMcpHandler(opts: BooksMcpOptions = {}): BooksMcpHandler {
  const explicitDataDir = resolveBooksDataDir(opts);
  try {
    const current = workspace();
    if (explicitDataDir && path.resolve(current.dataDir) !== path.resolve(explicitDataDir)) {
      resetWorkspaceForTest();
    }
  } catch {
    // workspace not initialized yet — normal startup path
  }
  const paths = initWorkspace(explicitDataDir ? { dataDir: explicitDataDir } : {});
  const guard = createPathGuard(paths.dataDir);

  const auditBookLine = (entry: Record<string, unknown>): void => {
    try {
      appendAuditLine(guard.assert(path.join(paths.logsDir, 'heartbeat.jsonl')), entry);
    } catch {
      /* audit must never break a book operation */
    }
  };

  try {
    runBookDoneMigrations(guard, paths.dataDir, paths.settingsDir, auditBookLine);
  } catch (e) {
    auditBookLine({
      event: 'book_done_migration_failed',
      error: String(e).slice(0, 160),
    });
  }

  const rawTools = [
    buildLedgerTool(guard, ledgerFilePath(paths.dataDir), auditBookLine),
    buildCorrectionsTool(guard, correctionsFilePath(paths.dataDir), auditBookLine),
    buildExcerptTool(guard, excerptFilePath(paths.dataDir)),
  ] as InternalBookTool[];

  const toolMap = new Map<string, InternalBookTool>(rawTools.map((t) => [t.name, t]));
  const serverInfo = opts.serverInfo ?? { name: SERVER_NAME, version: SERVER_VERSION };

  async function handleMethod(method: string, params?: unknown): Promise<unknown> {
    const p = params === undefined || params === null ? {} : params;
    if (!isPlainRecord(p)) {
      throw new RpcError(-32602, 'params must be a JSON object');
    }

    if (method === 'initialize') {
      const protocolVersion =
        typeof p.protocolVersion === 'string' && p.protocolVersion.length > 0
          ? p.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      return {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo,
      };
    }

    if (method === 'ping') {
      return {};
    }

    if (method === 'resources/list') {
      return { resources: [] };
    }

    if (method === 'resources/templates/list') {
      return { resourceTemplates: [] };
    }

    if (method === 'tools/list') {
      return {
        tools: rawTools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters,
        })),
      };
    }

    if (method === 'tools/call') {
      if (typeof p.name !== 'string' || p.name.length === 0) {
        throw new RpcError(-32602, 'tools/call requires non-empty string `name`');
      }
      const tool = toolMap.get(p.name);
      if (!tool) {
        throw new RpcError(-32602, `Unknown tool: ${p.name}`, { code: 'NOT_FOUND' });
      }
      const args = p.arguments === undefined ? {} : p.arguments;
      if (!isPlainRecord(args)) {
        throw new RpcError(-32602, 'tools/call `arguments` must be an object');
      }
      try {
        const res = await tool.execute(args);
        const ok = res?.ok !== false;
        const message = typeof res?.message === 'string' ? res.message : JSON.stringify(res ?? {});
        const payload = { ok, message };
        return {
          content: [{ type: 'text', text: message }],
          structuredContent: payload,
          ...(ok ? {} : { isError: true }),
        };
      } catch (e) {
        const msg = `工具执行失败：${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`;
        const payload = { ok: false, message: msg };
        return {
          content: [{ type: 'text', text: msg }],
          structuredContent: payload,
          isError: true,
        };
      }
    }

    throw new RpcError(-32601, `Method not found: ${String(method)}`);
  }

  async function processMessage(request: unknown): Promise<Record<string, unknown> | null> {
    if (!isPlainRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: isPlainRecord(request) && Object.hasOwn(request, 'id') ? request.id : null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.hasOwn(request, 'id') && request.id !== undefined;
    if (!hasId) {
      // Notifications (e.g. notifications/initialized) produce no response.
      return null;
    }

    try {
      const result = await handleMethod(request.method, request.params);
      return { jsonrpc: '2.0', id: request.id, result };
    } catch (error) {
      if (error instanceof RpcError) {
        return {
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: error.rpcCode,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  return {
    dataDir: paths.dataDir,
    handleMethod,
    processMessage,
  };
}

export interface StartBooksMcpServerOptions extends BooksMcpOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export async function startBooksMcpServer(opts: StartBooksMcpServerOptions = {}): Promise<void> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const handler = createBooksMcpHandler(opts);

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      continue;
    }
    try {
      const response = await handler.processMessage(parsed);
      if (response !== null) {
        stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      stderr.write(
        `[${SERVER_NAME}] unexpected error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await startBooksMcpServer();
}
