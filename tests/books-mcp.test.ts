import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resetWorkspaceForTest } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import {
  correctionsDoneFilePath,
  ledgerDoneFilePath,
  ledgerFilePath,
  markDone,
  readLedger,
  scanPending,
} from '../src/ledger/ledger.js';
import { excerptFilePath, readExcerpts } from '../src/excerpt/excerpt.js';
import {
  BOOKS_AG_CONFIG_FILE,
  createBooksMcpHandler,
  readBooksAgConfig,
  resolveBooksDataDir,
} from '../src/mcp/books-server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let sandbox = '';
let dataDir = '';

beforeEach(() => {
  sandbox = sandboxDir('hb-books-mcp-');
  dataDir = path.join(sandbox, 'heartbeat-data');
  delete process.env.HEARTBEAT_DATA_DIR;
  delete process.env.HEARTBEAT_AG_CONFIG;
  resetWorkspaceForTest();
});

after(() => {
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  delete process.env.HEARTBEAT_AG_CONFIG;
  resetWorkspaceForTest();
});

test('MCP protocol handshake and exact three-book tool surface', async () => {
  const handler = createBooksMcpHandler({ dataDir });
  assert.equal(handler.dataDir, path.resolve(dataDir));

  const initRes = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26' },
  })) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: Record<string, unknown> } };
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.result.serverInfo.name, 'heartbeat-books');
  assert.deepEqual(initRes.result.capabilities, { tools: { listChanged: false } });

  // JSON-RPC notifications must return null (no stdout line).
  const notif = await handler.processMessage({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notif, null);

  const ping = (await handler.processMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })) as {
    result: Record<string, unknown>;
  };
  assert.deepEqual(ping.result, {});

  const listRes = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/list',
  })) as { result: { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] } };
  const names = listRes.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['ledger', 'corrections', 'excerpt']);
  for (const tool of listRes.result.tools) {
    assert.ok(tool.description.length > 10);
    assert.equal(tool.inputSchema.type, 'object');
  }
});

test('bidirectional live sync: MCP writes and DSH core reads/writes share disk state immediately', async () => {
  const handler = createBooksMcpHandler({ dataDir });
  const guard = createPathGuard(handler.dataDir);
  const ledgerFile = ledgerFilePath(handler.dataDir);

  // 1. Add via MCP -> immediately visible to DSH scanPending without restart or cache flush.
  const addRes = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'ledger', arguments: { action: 'add', text: '把三本册子接到反重力' } },
  })) as { result: { isError?: boolean; structuredContent: { ok: boolean; message: string } } };
  assert.equal(addRes.result.isError, undefined);
  assert.equal(addRes.result.structuredContent.ok, true);

  const pendingOnDisk = scanPending(guard, ledgerFile);
  assert.equal(pendingOnDisk.length, 1);
  assert.equal(pendingOnDisk[0]!.text, '把三本册子接到反重力');

  // 2. Complete from DSH side -> MCP list immediately sees empty open list & archive holds done row.
  const completed = markDone(guard, ledgerFile, pendingOnDisk[0]!.id);
  assert.ok(completed);

  const listAfterDone = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'ledger', arguments: { action: 'list' } },
  })) as { result: { structuredContent: { ok: boolean; message: string } } };
  assert.equal(listAfterDone.result.structuredContent.message, '账本里没有未完成事项');
  const archived = readLedger(guard, ledgerDoneFilePath(handler.dataDir)).entries;
  assert.equal(archived.length, 1);
  assert.equal(archived[0]!.status, 'done');

  // 3. Corrections add -> done via MCP archives to corrections-done.md.
  const corrAdd = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'corrections', arguments: { action: 'add', text: '摘抄本写路径也要持文件锁' } },
  })) as { result: { structuredContent: { ok: boolean; message: string } } };
  assert.equal(corrAdd.result.structuredContent.ok, true);
  const corrDone = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'corrections', arguments: { action: 'done', key: '文件锁' } },
  })) as { result: { structuredContent: { ok: boolean; message: string } } };
  assert.equal(corrDone.result.structuredContent.ok, true);
  assert.equal(readLedger(guard, correctionsDoneFilePath(handler.dataDir)).entries.length, 1);

  // 4. Excerpt add -> list -> remove via MCP updates excerpts.md.
  const exAdd = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'excerpt', arguments: { action: 'add', text: '两本本子随我怎么记' } },
  })) as { result: { structuredContent: { ok: boolean; message: string } } };
  assert.equal(exAdd.result.structuredContent.ok, true);
  assert.equal(readExcerpts(guard, excerptFilePath(handler.dataDir)).entries.length, 1);

  const exRm = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'excerpt', arguments: { action: 'remove', key: '随我怎么记' } },
  })) as { result: { structuredContent: { ok: boolean; message: string } } };
  assert.equal(exRm.result.structuredContent.ok, true);
  assert.equal(readExcerpts(guard, excerptFilePath(handler.dataDir)).entries.length, 0);
});

test('error paths: invalid JSON-RPC, unknown method, unknown tool, and soft validation errors', async () => {
  const handler = createBooksMcpHandler({ dataDir });

  const invalidReq = (await handler.processMessage({ id: 1, method: 123 })) as {
    error: { code: number };
  };
  assert.equal(invalidReq.error.code, -32600);

  const unknownMethod = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'prompts/list',
  })) as { error: { code: number } };
  assert.equal(unknownMethod.error.code, -32601);

  const badParams = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: ['not-an-object'],
  })) as { error: { code: number } };
  assert.equal(badParams.error.code, -32602);

  const unknownTool = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'notepad', arguments: { action: 'read' } },
  })) as { error: { code: number; data?: { code: string } } };
  assert.equal(unknownTool.error.code, -32602);
  assert.equal(unknownTool.error.data?.code, 'NOT_FOUND');

  const emptyAdd = (await handler.processMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'ledger', arguments: { action: 'add', text: '   ' } },
  })) as { result: { isError?: boolean; structuredContent: { ok: boolean } } };
  assert.equal(emptyAdd.result.isError, true);
  assert.equal(emptyAdd.result.structuredContent.ok, false);
});

test('config resolution honors explicit option > env > PLUGIN_DATA config > hint dir config', () => {
  const pluginData = path.join(sandbox, 'plugin-data');
  const hintDir = path.join(sandbox, 'plugin-dir');
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(hintDir, { recursive: true });

  fs.writeFileSync(
    path.join(hintDir, BOOKS_AG_CONFIG_FILE),
    JSON.stringify({ repoRoot: 'D:/hint-repo', dataDir: 'D:/hint-data' }),
    'utf8',
  );
  assert.deepEqual(readBooksAgConfig({}, hintDir), { repoRoot: 'D:/hint-repo', dataDir: 'D:/hint-data' });
  assert.equal(resolveBooksDataDir({ env: {}, configHintDir: hintDir }), 'D:/hint-data');

  fs.writeFileSync(
    path.join(pluginData, BOOKS_AG_CONFIG_FILE),
    JSON.stringify({ dataDir: 'D:/pdata-data' }),
    'utf8',
  );
  assert.equal(
    resolveBooksDataDir({ env: { PLUGIN_DATA: pluginData }, configHintDir: hintDir }),
    'D:/pdata-data',
  );
  assert.equal(
    resolveBooksDataDir({
      env: { PLUGIN_DATA: pluginData, HEARTBEAT_DATA_DIR: 'D:/env-data' },
      configHintDir: hintDir,
    }),
    'D:/env-data',
  );
  assert.equal(
    resolveBooksDataDir({
      dataDir: 'D:/opt-data',
      env: { PLUGIN_DATA: pluginData, HEARTBEAT_DATA_DIR: 'D:/env-data' },
      configHintDir: hintDir,
    }),
    'D:/opt-data',
  );
});

test('thin Antigravity plugin copy boots stdio MCP server via repoRoot and survives concurrent subprocess writes', async () => {
  const distServer = path.join(REPO_ROOT, 'dist', 'mcp', 'books-server.js');
  if (!fs.existsSync(distServer)) {
    // When running tests before build, verify via tsx subprocess directly against src/mcp/books-server.ts;
    // when dist/ exists (normal release/build pipeline), exercise the exact installed antigravity/server.mjs copy!
  }
  const pluginCopyDir = path.join(sandbox, 'installed-plugin');
  fs.mkdirSync(pluginCopyDir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'antigravity', 'server.mjs'), path.join(pluginCopyDir, 'server.mjs'));
  fs.writeFileSync(
    path.join(pluginCopyDir, BOOKS_AG_CONFIG_FILE),
    JSON.stringify({ repoRoot: REPO_ROOT, dataDir }),
    'utf8',
  );

  const spawnArgs = fs.existsSync(distServer)
    ? [path.join(pluginCopyDir, 'server.mjs')]
    : ['--import', 'tsx', path.join(REPO_ROOT, 'src', 'mcp', 'books-server.ts')];

  async function runSubprocessBatch(workerId: string, count: number): Promise<void> {
    const child = spawn(process.execPath, spawnArgs, {
      cwd: pluginCopyDir,
      env: { ...process.env, HEARTBEAT_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    const pending = new Map<number, (msg: Record<string, any>) => void>();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Record<string, any>;
      if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
    });

    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout on ${method}`)), 8000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(msg);
        });
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
      assert.equal(init.result.serverInfo.name, 'heartbeat-books');
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      for (let i = 0; i < count; i += 1) {
        const lRes = await rpc(100 + i, 'tools/call', {
          name: 'ledger',
          arguments: { action: 'add', text: `worker-${workerId}-ledger-${i}` },
        });
        assert.equal(lRes.result.structuredContent.ok, true);

        const eRes = await rpc(200 + i, 'tools/call', {
          name: 'excerpt',
          arguments: { action: 'add', text: `worker-${workerId}-excerpt-${i}` },
        });
        assert.equal(eRes.result.structuredContent.ok, true);
      }
    } finally {
      child.stdin!.end();
      rl.close();
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
    }
  }

  // Run two independent OS processes concurrently against the same dataDir!
  await Promise.all([runSubprocessBatch('A', 5), runSubprocessBatch('B', 5)]);

  const guard = createPathGuard(path.resolve(dataDir));
  assert.equal(scanPending(guard, ledgerFilePath(path.resolve(dataDir))).length, 10);
  assert.equal(readExcerpts(guard, excerptFilePath(path.resolve(dataDir))).entries.length, 10);
});
