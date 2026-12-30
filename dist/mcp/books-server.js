import {
  buildCorrectionsTool,
  buildExcerptTool,
  buildLedgerTool,
  runBookDoneMigrations
} from "../chunk-HOGYLQNS.js";
import {
  createPathGuard,
  excerptFilePath
} from "../chunk-5E46OCRP.js";
import {
  correctionsFilePath,
  ledgerFilePath
} from "../chunk-NFRUFSJ3.js";
import "../chunk-BKUJVA3L.js";
import {
  appendAuditLine
} from "../chunk-6YSL6CRZ.js";
import {
  initWorkspace,
  resetWorkspaceForTest,
  workspace
} from "../chunk-CAD57SUD.js";
import "../chunk-66IUDHCY.js";

// src/mcp/books-server.ts
import fs from "fs";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";
var DEFAULT_PROTOCOL_VERSION = "2024-11-05";
var SERVER_NAME = "heartbeat-books";
var SERVER_VERSION = "2.5.3";
var BOOKS_AG_CONFIG_FILE = "heartbeat-antigravity.json";
var RpcError = class extends Error {
  rpcCode;
  data;
  constructor(rpcCode, message, data) {
    super(message);
    this.rpcCode = rpcCode;
    this.data = data;
  }
};
function isPlainRecord(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}
function nonEmpty(v) {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}
function readBooksAgConfig(env = process.env, configHintDir) {
  const explicit = nonEmpty(env.HEARTBEAT_AG_CONFIG);
  const candidates = explicit ? [explicit] : [
    nonEmpty(env.PLUGIN_DATA) ? path.join(env.PLUGIN_DATA.trim(), BOOKS_AG_CONFIG_FILE) : null,
    configHintDir ? path.join(configHintDir, BOOKS_AG_CONFIG_FILE) : null
  ].filter((x) => Boolean(x));
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isPlainRecord(parsed)) {
        return {
          ...nonEmpty(parsed.repoRoot) ? { repoRoot: nonEmpty(parsed.repoRoot) } : {},
          ...nonEmpty(parsed.dataDir) ? { dataDir: nonEmpty(parsed.dataDir) } : {}
        };
      }
    } catch {
      return {};
    }
  }
  return {};
}
function resolveBooksDataDir(opts = {}) {
  const env = opts.env ?? process.env;
  const cfg = readBooksAgConfig(env, opts.configHintDir);
  return nonEmpty(opts.dataDir) ?? nonEmpty(env.HEARTBEAT_DATA_DIR) ?? nonEmpty(cfg.dataDir);
}
function createBooksMcpHandler(opts = {}) {
  const explicitDataDir = resolveBooksDataDir(opts);
  try {
    const current = workspace();
    if (explicitDataDir && path.resolve(current.dataDir) !== path.resolve(explicitDataDir)) {
      resetWorkspaceForTest();
    }
  } catch {
  }
  const paths = initWorkspace(explicitDataDir ? { dataDir: explicitDataDir } : {});
  const guard = createPathGuard(paths.dataDir);
  const auditBookLine = (entry) => {
    try {
      appendAuditLine(guard.assert(path.join(paths.logsDir, "heartbeat.jsonl")), entry);
    } catch {
    }
  };
  try {
    runBookDoneMigrations(guard, paths.dataDir, paths.settingsDir, auditBookLine);
  } catch (e) {
    auditBookLine({
      event: "book_done_migration_failed",
      error: String(e).slice(0, 160)
    });
  }
  const rawTools = [
    buildLedgerTool(guard, ledgerFilePath(paths.dataDir), auditBookLine),
    buildCorrectionsTool(guard, correctionsFilePath(paths.dataDir), auditBookLine),
    buildExcerptTool(guard, excerptFilePath(paths.dataDir))
  ];
  const toolMap = new Map(rawTools.map((t) => [t.name, t]));
  const serverInfo = opts.serverInfo ?? { name: SERVER_NAME, version: SERVER_VERSION };
  async function handleMethod(method, params) {
    const p = params === void 0 || params === null ? {} : params;
    if (!isPlainRecord(p)) {
      throw new RpcError(-32602, "params must be a JSON object");
    }
    if (method === "initialize") {
      const protocolVersion = typeof p.protocolVersion === "string" && p.protocolVersion.length > 0 ? p.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      return {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo
      };
    }
    if (method === "ping") {
      return {};
    }
    if (method === "resources/list") {
      return { resources: [] };
    }
    if (method === "resources/templates/list") {
      return { resourceTemplates: [] };
    }
    if (method === "tools/list") {
      return {
        tools: rawTools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters
        }))
      };
    }
    if (method === "tools/call") {
      if (typeof p.name !== "string" || p.name.length === 0) {
        throw new RpcError(-32602, "tools/call requires non-empty string `name`");
      }
      const tool = toolMap.get(p.name);
      if (!tool) {
        throw new RpcError(-32602, `Unknown tool: ${p.name}`, { code: "NOT_FOUND" });
      }
      const args = p.arguments === void 0 ? {} : p.arguments;
      if (!isPlainRecord(args)) {
        throw new RpcError(-32602, "tools/call `arguments` must be an object");
      }
      try {
        const res = await tool.execute(args);
        const ok = res?.ok !== false;
        const message = typeof res?.message === "string" ? res.message : JSON.stringify(res ?? {});
        const payload = { ok, message };
        return {
          content: [{ type: "text", text: message }],
          structuredContent: payload,
          ...ok ? {} : { isError: true }
        };
      } catch (e) {
        const msg = `\u5DE5\u5177\u6267\u884C\u5931\u8D25\uFF1A${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`;
        const payload = { ok: false, message: msg };
        return {
          content: [{ type: "text", text: msg }],
          structuredContent: payload,
          isError: true
        };
      }
    }
    throw new RpcError(-32601, `Method not found: ${String(method)}`);
  }
  async function processMessage(request) {
    if (!isPlainRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: isPlainRecord(request) && Object.hasOwn(request, "id") ? request.id : null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }
    const hasId = Object.hasOwn(request, "id") && request.id !== void 0;
    if (!hasId) {
      return null;
    }
    try {
      const result = await handleMethod(request.method, request.params);
      return { jsonrpc: "2.0", id: request.id, result };
    } catch (error) {
      if (error instanceof RpcError) {
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: error.rpcCode,
            message: error.message,
            ...error.data !== void 0 ? { data: error.data } : {}
          }
        };
      }
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error)
        }
      };
    }
  }
  return {
    dataDir: paths.dataDir,
    handleMethod,
    processMessage
  };
}
async function startBooksMcpServer(opts = {}) {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const handler = createBooksMcpHandler(opts);
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}
`
      );
      continue;
    }
    try {
      const response = await handler.processMessage(parsed);
      if (response !== null) {
        stdout.write(`${JSON.stringify(response)}
`);
      }
    } catch (error) {
      stderr.write(
        `[${SERVER_NAME}] unexpected error: ${error instanceof Error ? error.message : String(error)}
`
      );
    }
  }
}
var isEntrypoint = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await startBooksMcpServer();
}
export {
  BOOKS_AG_CONFIG_FILE,
  createBooksMcpHandler,
  readBooksAgConfig,
  resolveBooksDataDir,
  startBooksMcpServer
};
//# sourceMappingURL=books-server.js.map