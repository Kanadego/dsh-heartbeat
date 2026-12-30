// Antigravity stdio MCP bootstrapper for @kanadego/dsh-heartbeat companion books.
// Resolves `dist/mcp/books-server.js` either from the enclosing package root
// (`../dist/mcp/books-server.js`) or from `repoRoot` in `heartbeat-antigravity.json`
// when installed as a thin copy under `~/.gemini/config/plugins/heartbeat-books/`.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE_NAME = 'heartbeat-antigravity.json';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readLocalConfig(env = process.env) {
  const explicit = nonEmpty(env.HEARTBEAT_AG_CONFIG);
  const candidates = explicit
    ? [explicit]
    : [
        nonEmpty(env.PLUGIN_DATA) ? path.join(env.PLUGIN_DATA.trim(), CONFIG_FILE_NAME) : null,
        path.join(HERE, CONFIG_FILE_NAME),
      ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function resolveBooksServerEntry(env = process.env, cfg = {}) {
  const rel = path.join('dist', 'mcp', 'books-server.js');
  const localCandidate = path.resolve(HERE, '..', rel);
  if (existsSync(localCandidate)) return localCandidate;
  const repoRoot = nonEmpty(env.HEARTBEAT_REPO_ROOT) ?? nonEmpty(cfg.repoRoot);
  if (repoRoot) {
    const repoCandidate = path.resolve(repoRoot, rel);
    if (existsSync(repoCandidate)) return repoCandidate;
  }
  throw new Error(
    `heartbeat-books: cannot locate ${rel} (checked ${localCandidate}` +
      (repoRoot ? ` and ${path.resolve(repoRoot, rel)}` : '; set repoRoot in heartbeat-antigravity.json') +
      ')',
  );
}

const cfg = readLocalConfig(process.env);
const entry = resolveBooksServerEntry(process.env, cfg);
const mod = await import(pathToFileURL(entry).href);
await mod.startBooksMcpServer({
  env: process.env,
  configHintDir: HERE,
  ...(nonEmpty(cfg.dataDir) ? { dataDir: nonEmpty(cfg.dataDir) } : {}),
});
