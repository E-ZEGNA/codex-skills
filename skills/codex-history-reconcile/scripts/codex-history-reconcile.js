#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (error) {
  console.error('node:sqlite is required. Use Node.js 22+ or 24+.');
  process.exit(1);
}

const SCRIPT_NAME = 'codex-history-reconcile';
const DEFAULT_BACKUP_PREFIX = 'history-provider-reconcile';
const TOP_LEVEL_SOURCE = 'vscode';
const VISIBLE_LIMIT = 50;

function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const flags = parseFlags(args.slice(1));

  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const env = detectEnvironment();

  if (command === 'check') {
    const result = buildCheckReport(env);
    printCheckReport(result);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'reconcile') {
    reconcile(env, flags);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

function printHelp() {
  console.log(`${SCRIPT_NAME}

Usage:
  node scripts/${SCRIPT_NAME}.js check
  node scripts/${SCRIPT_NAME}.js reconcile [--dry-run] [--target-provider <provider>] [--include-archived] [--backup-dir <dir>]

Commands:
  check       Inspect environment, login state, visible threads, and local thread counts.
  reconcile   Back up state and retag top-level VS Code threads to the current or specified provider.
`);
}

function parseFlags(args) {
  const flags = {
    dryRun: false,
    includeArchived: false,
    targetProvider: null,
    backupDir: null,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (arg === '--include-archived') {
      flags.includeArchived = true;
      continue;
    }
    if (arg === '--target-provider') {
      flags.targetProvider = args[index + 1] || null;
      index += 1;
      continue;
    }
    if (arg === '--backup-dir') {
      flags.backupDir = args[index + 1] || null;
      index += 1;
      continue;
    }
    throw new Error(`Unknown flag: ${arg}`);
  }

  return flags;
}

function detectEnvironment() {
  const homeDir = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(homeDir, '.codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  const stateDbPath = path.join(codexHome, 'state_5.sqlite');
  const vscodeStateDbPath = path.join(homeDir, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'state.vscdb');
  const codexExecutable = findCodexExecutable(homeDir);
  const sqliteAvailable = typeof DatabaseSync === 'function';

  return {
    nodeVersion: process.version,
    sqliteAvailable,
    homeDir,
    codexHome,
    sessionsRoot,
    stateDbPath,
    vscodeStateDbPath,
    codexExecutable,
  };
}

function buildCheckReport(env) {
  const checks = [];

  checks.push(check('node:sqlite', env.sqliteAvailable, 'Missing node:sqlite support'));
  checks.push(check('.codex/state_5.sqlite', fs.existsSync(env.stateDbPath), env.stateDbPath));
  checks.push(check('.codex/sessions', fs.existsSync(env.sessionsRoot), env.sessionsRoot));
  checks.push(check('VS Code state.vscdb', fs.existsSync(env.vscodeStateDbPath), env.vscodeStateDbPath));
  checks.push(check('Codex executable', env.codexExecutable != null, env.codexExecutable || 'not found'));

  const authStatus = env.codexExecutable ? getLoginStatus(env.codexExecutable) : null;
  const visibleThreads = env.codexExecutable ? getVisibleThreads(env.codexExecutable) : { ok: false, error: 'codex executable unavailable', threads: [] };
  const dbSummary = fs.existsSync(env.stateDbPath) ? readThreadSummary(env.stateDbPath) : null;
  const uiState = fs.existsSync(env.vscodeStateDbPath) ? readUiState(env.vscodeStateDbPath) : null;
  const inferredTargetProvider = inferTargetProvider({ authStatus, visibleThreads, uiState, dbSummary });

  return {
    ok: checks.every((item) => item.ok),
    checks,
    authStatus,
    visibleThreads,
    dbSummary,
    uiState,
    inferredTargetProvider,
  };
}

function printCheckReport(report) {
  console.log(JSON.stringify(report, null, 2));
}

function check(name, ok, detail) {
  return { name, ok, detail };
}

function reconcile(env, flags) {
  const report = buildCheckReport(env);
  if (!report.ok) {
    printCheckReport(report);
    throw new Error('Environment check failed');
  }

  const targetProvider = flags.targetProvider || report.inferredTargetProvider;
  if (!targetProvider) {
    throw new Error('Could not infer target provider. Re-run with --target-provider <provider>.');
  }

  const summary = readThreadSummary(env.stateDbPath);
  const targetRows = summary.topLevelThreads.filter((row) => {
    if (row.model_provider === targetProvider) {
      return false;
    }
    if (!flags.includeArchived && Number(row.archived) === 1) {
      return false;
    }
    return true;
  });

  const result = {
    targetProvider,
    visibleProviderCount: report.visibleThreads.threads.length,
    targetRowCount: targetRows.length,
    targetRows: targetRows.map((row) => ({
      id: row.id,
      title: row.title,
      model_provider: row.model_provider,
      archived: row.archived,
    })),
  };

  if (flags.dryRun) {
    console.log(JSON.stringify({ dryRun: true, ...result }, null, 2));
    return;
  }

  const backupDir = flags.backupDir || createBackupDir(DEFAULT_BACKUP_PREFIX);
  backupStateDatabase(env, backupDir);

  const updatedIds = new Set(targetRows.map((row) => row.id));
  const db = new DatabaseSync(env.stateDbPath);
  const updateStatement = db.prepare("UPDATE threads SET model_provider = ? WHERE id = ?");
  for (const row of targetRows) {
    updateStatement.run(targetProvider, row.id);
  }
  db.close();

  const sessionFilesUpdated = retagSessionFiles({
    sessionsRoot: env.sessionsRoot,
    backupDir,
    updatedIds,
    targetProvider,
    includeArchived: flags.includeArchived,
  });

  const verify = env.codexExecutable ? getVisibleThreads(env.codexExecutable) : null;

  console.log(JSON.stringify({
    dryRun: false,
    targetProvider,
    backupDir,
    updatedThreadCount: updatedIds.size,
    sessionFilesUpdated,
    verifyVisibleCount: verify && verify.ok ? verify.threads.length : null,
    verifyVisibleProviders: verify && verify.ok ? unique(verify.threads.map((thread) => thread.modelProvider)) : [],
  }, null, 2));
}

function createBackupDir(prefix) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(process.cwd(), `${prefix}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupStateDatabase(env, backupDir) {
  const files = [
    env.stateDbPath,
    `${env.stateDbPath}-wal`,
    `${env.stateDbPath}-shm`,
  ];
  for (const file of files) {
    if (!fs.existsSync(file)) {
      continue;
    }
    const destination = path.join(backupDir, path.basename(file));
    fs.copyFileSync(file, destination);
  }
}

function retagSessionFiles(options) {
  const {
    sessionsRoot,
    backupDir,
    updatedIds,
    targetProvider,
  } = options;

  let updatedCount = 0;

  for (const filePath of walkFiles(sessionsRoot)) {
    if (!filePath.endsWith('.jsonl')) {
      continue;
    }

    const original = fs.readFileSync(filePath, 'utf8');
    const newlineIndex = original.indexOf('\n');
    const firstLine = newlineIndex >= 0 ? original.slice(0, newlineIndex) : original;
    const rest = newlineIndex >= 0 ? original.slice(newlineIndex + 1) : '';

    if (!firstLine.trim()) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(firstLine);
    } catch {
      continue;
    }

    if (parsed?.type !== 'session_meta') {
      continue;
    }
    if (!updatedIds.has(parsed?.payload?.id)) {
      continue;
    }
    if (parsed?.payload?.source !== TOP_LEVEL_SOURCE) {
      continue;
    }

    const relativePath = path.relative(sessionsRoot, filePath);
    const backupFile = path.join(backupDir, 'sessions', relativePath);
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.copyFileSync(filePath, backupFile);

    parsed.payload.model_provider = targetProvider;
    const rewritten = JSON.stringify(parsed) + (rest ? `\n${rest}` : '');
    fs.writeFileSync(filePath, rewritten, 'utf8');
    updatedCount += 1;
  }

  return updatedCount;
}

function* walkFiles(root) {
  if (!fs.existsSync(root)) {
    return;
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
    } else {
      yield fullPath;
    }
  }
}

function readThreadSummary(stateDbPath) {
  const db = new DatabaseSync(stateDbPath, { readonly: true });

  const providerCounts = db.prepare('SELECT model_provider, COUNT(*) AS count FROM threads GROUP BY model_provider ORDER BY count DESC').all();
  const topLevelThreads = db.prepare(
    "SELECT id, model_provider, source, title, archived, updated_at FROM threads WHERE source = ? ORDER BY updated_at DESC"
  ).all(TOP_LEVEL_SOURCE);

  db.close();
  return {
    providerCounts,
    topLevelThreads,
  };
}

function readUiState(vscodeStateDbPath) {
  const db = new DatabaseSync(vscodeStateDbPath, { readonly: true });
  const row = db.prepare("SELECT CAST(value AS TEXT) AS valueText FROM ItemTable WHERE key = 'openai.chatgpt'").get();
  db.close();
  if (!row || !row.valueText) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.valueText);
    return {
      useCopilotAuthIfAvailable: parsed['use-copilot-auth-if-available'] === true,
    };
  } catch {
    return null;
  }
}

function getLoginStatus(codexExecutable) {
  const result = spawnSync(codexExecutable, ['login', 'status'], { encoding: 'utf8' });
  return {
    ok: result.status === 0,
    text: (result.stdout || result.stderr || '').trim(),
    status: result.status,
  };
}

function getVisibleThreads(codexExecutable) {
  const script = `
const { spawn } = require('node:child_process');
const exe = process.argv[1];
const child = spawn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
let stdoutBuf = '';
let done = false;
function send(obj) { child.stdin.write(JSON.stringify(obj) + '\\n'); }
child.stdout.on('data', chunk => {
  stdoutBuf += chunk.toString('utf8');
  let idx;
  while ((idx = stdoutBuf.indexOf('\\n')) >= 0) {
    const line = stdoutBuf.slice(0, idx).trim();
    stdoutBuf = stdoutBuf.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id === 'init1') {
        send({ id: 'list1', method: 'thread/list', params: { limit: ${VISIBLE_LIMIT}, cursor: null, sortKey: 'created_at', archived: false, modelProviders: null, sourceKinds: ['vscode','subAgent','subAgentThreadSpawn','subAgentOther','subAgentReview','subAgentCompact','unknown','appServer','cli','exec'] } });
      } else if (msg.id === 'list1') {
        const data = Array.isArray(msg.result?.data) ? msg.result.data : [];
        console.log(JSON.stringify({ ok: true, threads: data.map(item => ({ id: item.id, modelProvider: item.modelProvider, source: item.source, name: item.name, preview: item.preview })) }));
        done = true;
        child.kill();
      }
    } catch {}
  }
});
child.stderr.on('data', () => {});
child.on('spawn', () => {
  send({ id: 'init1', method: 'initialize', params: { clientInfo: { name: 'history-check', version: '1.0.0' }, capabilities: { experimentalApi: true } } });
});
setTimeout(() => {
  if (!done) {
    console.log(JSON.stringify({ ok: false, error: 'timeout', threads: [] }));
    child.kill();
    process.exitCode = 1;
  }
}, 15000);
`;

  const result = spawnSync(process.execPath, ['-e', script, codexExecutable], { encoding: 'utf8' });
  const output = (result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  if (!output) {
    return { ok: false, error: 'no output', threads: [] };
  }
  try {
    return JSON.parse(output);
  } catch {
    return { ok: false, error: output, threads: [] };
  }
}

function inferTargetProvider(context) {
  const visibleProviders = unique((context.visibleThreads?.threads || []).map((thread) => thread.modelProvider).filter(Boolean));
  if (visibleProviders.length === 1) {
    return visibleProviders[0];
  }

  const loginText = (context.authStatus?.text || '').toLowerCase();
  if (loginText.includes('api key')) {
    return 'custom';
  }
  if (loginText.includes('chatgpt') || loginText.includes('openai')) {
    return 'openai';
  }
  if (loginText.includes('copilot')) {
    return 'fluxcode';
  }

  if (context.uiState?.useCopilotAuthIfAvailable === true) {
    return 'fluxcode';
  }

  return null;
}

function unique(values) {
  return [...new Set(values)];
}

function findCodexExecutable(homeDir) {
  const pathCandidates = [];
  if (process.platform === 'win32') {
    pathCandidates.push('codex.exe');
  } else {
    pathCandidates.push('codex');
  }

  for (const candidate of pathCandidates) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0) {
      return candidate;
    }
  }

  const extensionRoots = [
    path.join(homeDir, '.vscode', 'extensions'),
    path.join(homeDir, '.vscode-insiders', 'extensions'),
  ];
  const suffixes = process.platform === 'win32'
    ? [['bin', 'windows-x86_64', 'codex.exe'], ['bin', 'windows-x64', 'codex.exe']]
    : [['bin', 'linux-x86_64', 'codex'], ['bin', 'linux-x64', 'codex'], ['bin', 'darwin-arm64', 'codex'], ['bin', 'darwin-x64', 'codex']];

  const candidates = [];
  for (const root of extensionRoots) {
    if (!fs.existsSync(root)) {
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('openai.chatgpt-')) {
        continue;
      }
      for (const suffix of suffixes) {
        const fullPath = path.join(root, entry.name, ...suffix);
        if (fs.existsSync(fullPath)) {
          candidates.push(fullPath);
        }
      }
    }
  }

  candidates.sort();
  return candidates[candidates.length - 1] || null;
}

main();
