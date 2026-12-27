import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const outcomes = [
  'pending',
  'match',
  'close',
  'luna',
  'mismatch',
  'review',
  'skipped',
  'failed',
  'unsupported',
  'cancelled',
  'interrupted',
];

export const STATUS_LABELS = {
  all: '全部',
  match: '一致',
  close: '相近',
  luna: 'Luna 降智',
  mismatch: '型号不符',
  review: '待复核',
  skipped: '已跳过',
  failed: '失败',
  unsupported: '未收录',
  running: '检测中',
  pending: '排队中',
  cancelled: '已停止',
  interrupted: '已中断',
};

export function isValidDisplayStatus(status) {
  return typeof status === 'string' && Object.hasOwn(STATUS_LABELS, status);
}

const isPosixUid = () => typeof process.getuid === 'function';

export function chmodPrivate(filePath, mode = 0o600) {
  if (!isPosixUid() || !filePath || filePath === ':memory:') return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

export function writePrivateFile(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    chmodPrivate(temp, 0o600);
    renameSync(temp, filePath);
    chmodPrivate(filePath, 0o600);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

export function readPrivateFile(filePath, maxBytes = 64 * 1024) {
  let fd;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Expected a valid private file');
    }
    if (isPosixUid() && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error('Private file permissions are too broad');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function maskSecret(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}••••`;
  const prefix = trimmed.startsWith('sk-ant-') ? 'sk-ant-' : trimmed.startsWith('sk-') ? 'sk-' : trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${prefix}••••${tail}`;
}

function plain(row) {
  return row ? { ...row } : null;
}

function parseJsonSafe(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function createKeyVault(vaultPath) {
  const memoryMap = new Map();
  const isMemory = !vaultPath;

  function loadAll() {
    if (isMemory) return Object.fromEntries(memoryMap.entries());
    try {
      const raw = readPrivateFile(vaultPath, 512 * 1024);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveAll(obj) {
    if (isMemory) {
      memoryMap.clear();
      for (const [k, v] of Object.entries(obj)) memoryMap.set(k, v);
      return;
    }
    if (!Object.keys(obj).length) {
      try { rmSync(vaultPath, { force: true }); } catch {}
      return;
    }
    writePrivateFile(vaultPath, JSON.stringify(obj, null, 2));
  }

  return {
    get(id) {
      const all = loadAll();
      return typeof all[id] === 'string' && all[id] ? all[id] : null;
    },
    set(id, secret) {
      const all = loadAll();
      if (typeof secret === 'string' && secret.trim()) {
        all[id] = secret.trim();
      } else {
        delete all[id];
      }
      saveAll(all);
    },
    delete(id) {
      const all = loadAll();
      if (Object.hasOwn(all, id)) {
        delete all[id];
        saveAll(all);
      }
    },
  };
}

export function createStore(dbPath, { keyVaultPath } = {}) {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) chmodPrivate(dbPath, 0o600);

  const resolvedVaultPath = keyVaultPath !== undefined
    ? keyVaultPath
    : (isMemory ? null : join(dirname(dbPath), 'external-keys.json'));
  const keyVault = createKeyVault(resolvedVaultPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'magpie',
      origin TEXT NOT NULL,
      slot TEXT UNIQUE,
      mode TEXT,
      engineMode TEXT NOT NULL DEFAULT 'ensemble',
      protocol TEXT NOT NULL DEFAULT 'adaptive128',
      tokenizerProbe INTEGER NOT NULL DEFAULT 0,
      bank TEXT NOT NULL,
      startedAt INTEGER NOT NULL,
      finishedAt INTEGER,
      status TEXT NOT NULL,
      reason TEXT
    );
    CREATE TABLE IF NOT EXISTS rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'magpie',
      accountId TEXT NOT NULL,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'account',
      label TEXT NOT NULL,
      model TEXT NOT NULL,
      expected TEXT,
      responseModel TEXT,
      modelNameMismatch INTEGER NOT NULL DEFAULT 0,
      detectedProtocol TEXT,
      httpStatus INTEGER,
      status TEXT NOT NULL,
      reason TEXT,
      routeVerified INTEGER,
      latencyMs INTEGER,
      ttftMs INTEGER,
      promptTokens INTEGER,
      completionTokens INTEGER,
      totalTokens INTEGER,
      tokensPerSec REAL,
      summaryZh TEXT,
      evidence TEXT,
      recovery TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rows_run ON rows(runId, id);
    CREATE INDEX IF NOT EXISTS idx_rows_account ON rows(accountId, model, id DESC);
    CREATE TABLE IF NOT EXISTS blocked (
      accountId TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      at INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS external_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      baseUrl TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'auto',
      headers TEXT NOT NULL DEFAULT '{}',
      defaultModels TEXT NOT NULL DEFAULT '[]',
      keyMask TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quick_groups (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      provider TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_notes (
      accountId TEXT PRIMARY KEY,
      manualNote TEXT NOT NULL DEFAULT '',
      autoNote TEXT NOT NULL DEFAULT '',
      autoTag TEXT NOT NULL DEFAULT '',
      lastVerdict TEXT,
      lastModel TEXT,
      magpieBaseAlias TEXT NOT NULL DEFAULT '',
      magpieSyncedAlias TEXT NOT NULL DEFAULT '',
      magpieSyncedAt INTEGER,
      updatedAt INTEGER NOT NULL
    );
  `);

  function ensureColumn(table, name, definition) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some(col => col.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }

  ensureColumn('runs', 'source', "TEXT NOT NULL DEFAULT 'magpie'");
  ensureColumn('runs', 'engineMode', "TEXT NOT NULL DEFAULT 'ensemble'");
  ensureColumn('runs', 'protocol', "TEXT NOT NULL DEFAULT 'adaptive128'");
  ensureColumn('runs', 'tokenizerProbe', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('rows', 'source', "TEXT NOT NULL DEFAULT 'magpie'");
  ensureColumn('rows', 'kind', "TEXT NOT NULL DEFAULT 'account'");
  ensureColumn('rows', 'responseModel', 'TEXT');
  ensureColumn('rows', 'modelNameMismatch', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('rows', 'detectedProtocol', 'TEXT');
  ensureColumn('rows', 'httpStatus', 'INTEGER');
  ensureColumn('rows', 'routeVerified', 'INTEGER');
  ensureColumn('rows', 'latencyMs', 'INTEGER');
  ensureColumn('rows', 'ttftMs', 'INTEGER');
  ensureColumn('rows', 'promptTokens', 'INTEGER');
  ensureColumn('rows', 'completionTokens', 'INTEGER');
  ensureColumn('rows', 'totalTokens', 'INTEGER');
  ensureColumn('rows', 'tokensPerSec', 'REAL');
  ensureColumn('rows', 'summaryZh', 'TEXT');
  ensureColumn('rows', 'recovery', 'TEXT');
  ensureColumn('account_notes', 'magpieBaseAlias', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('account_notes', 'magpieSyncedAlias', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('account_notes', 'magpieSyncedAt', 'INTEGER');

  const get = (sql, ...args) => plain(db.prepare(sql).get(...args));
  const all = (sql, ...args) => db.prepare(sql).all(...args).map(plain);
  const runSql = (sql, ...args) => db.prepare(sql).run(...args);

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  function hydrateRow(raw) {
    if (!raw) return null;
    return {
      ...raw,
      blocked: Boolean(raw.blocked),
      modelNameMismatch: Boolean(raw.modelNameMismatch),
      routeVerified: raw.routeVerified === null || raw.routeVerified === undefined ? null : Boolean(raw.routeVerified),
      evidence: parseJsonSafe(raw.evidence, undefined),
    };
  }

  function computeRunMetrics(runId, provider) {
    const restriction = provider ? ' AND provider = ?' : '';
    const args = provider ? [runId, provider] : [runId];
    const agg = get(`
      SELECT
        AVG(CASE WHEN latencyMs IS NOT NULL AND latencyMs > 0 THEN latencyMs END) AS avgLatencyMs,
        AVG(CASE WHEN ttftMs IS NOT NULL AND ttftMs > 0 THEN ttftMs END) AS avgTtftMs,
        AVG(CASE WHEN tokensPerSec IS NOT NULL AND tokensPerSec > 0 THEN tokensPerSec END) AS avgTokensPerSec,
        COALESCE(SUM(COALESCE(promptTokens, 0)), 0) AS promptTokens,
        COALESCE(SUM(COALESCE(completionTokens, 0)), 0) AS completionTokens,
        COALESCE(SUM(COALESCE(totalTokens, 0)), 0) AS totalTokens,
        SUM(CASE WHEN routeVerified = 1 THEN 1 ELSE 0 END) AS routeVerifiedCount,
        SUM(CASE WHEN routeVerified IS NOT NULL THEN 1 ELSE 0 END) AS routeCheckedCount
      FROM rows WHERE runId = ?${restriction}
    `, ...args);

    const evidenceRows = all(
      `SELECT evidence FROM rows WHERE runId = ?${restriction} AND evidence IS NOT NULL`,
      ...args,
    );
    let agreementSum = 0;
    let agreementCount = 0;
    for (const item of evidenceRows) {
      const ev = parseJsonSafe(item.evidence, null);
      const score = ev?.ensemble?.agreementRate ?? ev?.ensemble?.agreementScore;
      if (typeof score === 'number' && Number.isFinite(score)) {
        agreementSum += score;
        agreementCount += 1;
      }
    }

    return {
      avgLatencyMs: agg?.avgLatencyMs ? Math.round(agg.avgLatencyMs) : 0,
      avgTtftMs: agg?.avgTtftMs ? Math.round(agg.avgTtftMs) : 0,
      avgTokensPerSec: agg?.avgTokensPerSec ? Math.round(agg.avgTokensPerSec * 10) / 10 : 0,
      promptTokens: Number(agg?.promptTokens ?? 0),
      completionTokens: Number(agg?.completionTokens ?? 0),
      totalTokens: Number(agg?.totalTokens ?? 0),
      routeVerifiedCount: Number(agg?.routeVerifiedCount ?? 0),
      routeCheckedCount: Number(agg?.routeCheckedCount ?? 0),
      engineAgreementRate: agreementCount > 0 ? Math.round((agreementSum / agreementCount) * 1000) / 1000 : null,
    };
  }

  function summarizeRun(value, provider) {
    if (!value) return null;
    const restriction = provider ? ' AND provider = ?' : '';
    const args = provider ? [value.id, provider] : [value.id];
    const counts = Object.fromEntries(outcomes.map(s => [s, 0]));
    for (const { status, count } of all(`SELECT status, COUNT(*) AS count FROM rows WHERE runId = ?${restriction} GROUP BY status`, ...args)) {
      if (Object.hasOwn(counts, status)) counts[status] = Number(count);
    }
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    return {
      ...value,
      tokenizerProbe: Boolean(value.tokenizerProbe),
      counts,
      total,
      metrics: computeRunMetrics(value.id, provider),
    };
  }

  function buildStatusOptions(counts, total) {
    const order = ['all', 'match', 'close', 'luna', 'mismatch', 'review', 'skipped', 'failed', 'unsupported', 'running', 'pending', 'cancelled', 'interrupted'];
    return order.map(status => ({
      status,
      label: STATUS_LABELS[status],
      count: status === 'all' ? total : Number(counts[status] ?? 0),
    }));
  }

  return {
    close() {
      db.close();
    },

    get(key) {
      const row = get('SELECT value FROM settings WHERE key = ?', key);
      return row ? parseJsonSafe(row.value, null) : null;
    },

    set(key, value) {
      runSql(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key,
        JSON.stringify(value),
      );
    },

    repair(nowMs) {
      tx(() => {
        runSql(
          "UPDATE rows SET status = 'interrupted', reason = 'host_restarted' WHERE status = 'pending' AND runId IN (SELECT id FROM runs WHERE status = 'running')",
        );
        runSql(
          "UPDATE runs SET status = 'interrupted', reason = 'host_restarted', finishedAt = ? WHERE status = 'running'",
          nowMs,
        );
      });
    },

    lastSlot() {
      const saved = get("SELECT value FROM settings WHERE key = 'lastScheduledSlot'");
      if (saved) return parseJsonSafe(saved.value, null);
      return get('SELECT MAX(slot) AS value FROM runs')?.value ?? null;
    },

    createRun(value) {
      tx(() => {
        runSql(
          `INSERT INTO runs (id, source, origin, slot, mode, engineMode, protocol, tokenizerProbe, bank, startedAt, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
          value.id,
          value.source ?? 'magpie',
          value.origin ?? 'manual',
          value.slot ?? null,
          value.mode ?? null,
          value.engineMode ?? 'ensemble',
          value.protocol ?? 'adaptive128',
          value.tokenizerProbe ? 1 : 0,
          value.bank ?? 'unknown',
          value.startedAt,
        );
        if (value.slot) {
          runSql(
            "INSERT INTO settings (key, value) VALUES ('lastScheduledSlot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            JSON.stringify(value.slot),
          );
        }
      });
    },

    addRows(runId, targets) {
      const insert = db.prepare(`
        INSERT INTO rows (runId, source, accountId, provider, kind, label, model, expected, status, reason, summaryZh)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id
      `);
      return tx(() =>
        targets.map(t => {
          const initialStatus = t.initialStatus ?? (t.supported === false ? 'unsupported' : 'pending');
          const initialReason = t.initialReason ?? (initialStatus === 'unsupported' ? 'not_in_bank' : null);
          const initialSummary = typeof t.initialSummaryZh === 'string' ? t.initialSummaryZh : null;
          const inserted = insert.get(
            runId,
            t.source ?? 'magpie',
            t.accountId,
            t.provider,
            t.kind ?? 'account',
            t.label,
            t.model,
            t.expected ?? null,
            initialStatus,
            initialReason,
            initialSummary,
          );
          return Number(inserted.id);
        }),
      );
    },

    recordRow(rowId, result) {
      runSql(
        `UPDATE rows SET
          status = ?,
          reason = ?,
          responseModel = ?,
          modelNameMismatch = ?,
          detectedProtocol = ?,
          httpStatus = ?,
          routeVerified = ?,
          latencyMs = ?,
          ttftMs = ?,
          promptTokens = ?,
          completionTokens = ?,
          totalTokens = ?,
          tokensPerSec = ?,
          summaryZh = ?,
          evidence = ?,
          recovery = ?
        WHERE id = ?`,
        result.status,
        result.reason ?? null,
        result.responseModel ?? null,
        result.modelNameMismatch ? 1 : 0,
        result.detectedProtocol ?? null,
        Number.isInteger(result.httpStatus) ? result.httpStatus : null,
        result.routeVerified === null || result.routeVerified === undefined ? null : (result.routeVerified ? 1 : 0),
        Number.isFinite(result.latencyMs) ? Math.round(result.latencyMs) : null,
        Number.isFinite(result.ttftMs) ? Math.round(result.ttftMs) : null,
        Number.isFinite(result.promptTokens) ? Math.round(result.promptTokens) : null,
        Number.isFinite(result.completionTokens) ? Math.round(result.completionTokens) : null,
        Number.isFinite(result.totalTokens) ? Math.round(result.totalTokens) : null,
        Number.isFinite(result.tokensPerSec) ? Math.round(result.tokensPerSec * 10) / 10 : null,
        typeof result.summaryZh === 'string' ? result.summaryZh : null,
        result.evidence ? JSON.stringify(result.evidence) : null,
        result.recovery ?? null,
        rowId,
      );
    },

    finishRun(runId, status, reason, nowMs) {
      tx(() => {
        runSql(
          "UPDATE rows SET status = ?, reason = ? WHERE runId = ? AND status = 'pending'",
          status === 'cancelled' ? 'cancelled' : 'failed',
          reason ?? null,
          runId,
        );
        runSql(
          "UPDATE runs SET status = ?, reason = ?, finishedAt = ? WHERE id = ? AND status = 'running'",
          status,
          reason ?? null,
          nowMs,
          runId,
        );
        runSql('DELETE FROM runs WHERE finishedAt IS NOT NULL AND finishedAt < ?', nowMs - 45 * 86_400_000);
      });
    },

    getRun(runId, provider) {
      return summarizeRun(get('SELECT * FROM runs WHERE id = ?', runId), provider);
    },

    history(limit = 20, provider) {
      const cap = Math.max(1, Math.min(50, limit));
      const list = provider
        ? all('SELECT * FROM runs WHERE id IN (SELECT runId FROM rows WHERE provider = ?) ORDER BY startedAt DESC, rowid DESC LIMIT ?', provider, cap)
        : all('SELECT * FROM runs ORDER BY startedAt DESC, rowid DESC LIMIT ?', cap);
      return list.map(value => summarizeRun(value, provider));
    },

    previousCompletedRun(runId, source) {
      const current = get('SELECT rowid, startedAt, source FROM runs WHERE id = ?', runId);
      if (!current) return null;
      const targetSource = source ?? current.source;
      const prev = get(
        `SELECT * FROM runs
         WHERE id != ? AND source = ? AND status = 'completed'
           AND (startedAt < ? OR (startedAt = ? AND rowid < ?))
         ORDER BY startedAt DESC, rowid DESC LIMIT 1`,
        runId,
        targetSource,
        current.startedAt,
        current.startedAt,
        current.rowid,
      );
      return summarizeRun(prev);
    },

    allRowsForRun(runId, provider) {
      const restriction = provider ? ' AND rows.provider = ?' : '';
      const args = provider ? [runId, provider] : [runId];
      return all(
        `SELECT rows.*, COALESCE(blocked.confirmed, 0) AS blocked
         FROM rows LEFT JOIN blocked USING (accountId)
         WHERE rows.runId = ?${restriction}
         ORDER BY rows.id ASC`,
        ...args,
      ).map(hydrateRow);
    },

    progress(runId) {
      return all(
        "SELECT provider, COUNT(*) AS total, SUM(CASE WHEN status != 'pending' THEN 1 ELSE 0 END) AS completed FROM rows WHERE runId = ? GROUP BY provider ORDER BY provider",
        runId,
      ).map(lane => ({
        provider: lane.provider,
        total: Number(lane.total),
        completed: Number(lane.completed),
      }));
    },

    details(runId, { after = 0, limit = 60, status = 'all', provider, runningRowIds = [] } = {}) {
      const runSummary = summarizeRun(get('SELECT * FROM runs WHERE id = ?', runId), provider);
      if (!runSummary) {
        return { run: null, rows: [], runningRowIds: [], nextAfter: null, statusOptions: buildStatusOptions({}, 0) };
      }
      const runningSet = new Set(runningRowIds);
      const allRunRows = this.allRowsForRun(runId, provider);
      const displayCounts = {};
      const filtered = [];
      for (const row of allRunRows) {
        const displayStatus = runningSet.has(row.id) ? 'running' : row.status;
        displayCounts[displayStatus] = (displayCounts[displayStatus] ?? 0) + 1;
        if (row.id <= after) continue;
        if (status !== 'all' && displayStatus !== status) continue;
        filtered.push({ ...row, displayStatus });
      }
      const cap = Math.max(1, Math.min(200, limit));
      const pageRows = filtered.slice(0, cap);
      const nextAfter = filtered.length > cap ? pageRows[pageRows.length - 1].id : null;
      return {
        run: runSummary,
        rows: pageRows,
        runningRowIds: [...runningSet],
        nextAfter,
        statusOptions: buildStatusOptions(displayCounts, allRunRows.length),
      };
    },

    getRow(runId, rowId) {
      return hydrateRow(get(
        `SELECT rows.*, runs.status AS runStatus, runs.source AS runSource
         FROM rows JOIN runs ON runs.id = rows.runId
         WHERE rows.id = ? AND rows.runId = ?`,
        rowId,
        runId,
      ));
    },

    blocks(provider) {
      const restriction = provider ? ' AND provider = ?' : '';
      const args = provider ? [provider] : [];
      return all(`SELECT accountId, provider, label, at FROM blocked WHERE confirmed = 1${restriction} ORDER BY at DESC`, ...args);
    },

    blockPending() {
      return all('SELECT accountId, provider, label, at FROM blocked WHERE confirmed = 0');
    },

    block(account, atMs) {
      runSql(
        'INSERT INTO blocked (accountId, provider, label, at, confirmed) VALUES (?, ?, ?, ?, 0) ON CONFLICT(accountId) DO UPDATE SET confirmed = 0, label = excluded.label, at = excluded.at',
        account.accountId,
        account.provider,
        account.label,
        atMs,
      );
    },

    confirmBlock(accountId) {
      runSql('UPDATE blocked SET confirmed = 1 WHERE accountId = ?', accountId);
    },

    unblock(accountId) {
      runSql('DELETE FROM blocked WHERE accountId = ?', accountId);
    },

    listExternalProfiles() {
      return all('SELECT * FROM external_profiles ORDER BY updatedAt DESC, name ASC').map(row => ({
        id: row.id,
        name: row.name,
        baseUrl: row.baseUrl,
        protocol: row.protocol,
        headers: parseJsonSafe(row.headers, {}),
        defaultModels: parseJsonSafe(row.defaultModels, []),
        hasSavedKey: Boolean(row.keyMask && keyVault.get(row.id)),
        keyMask: row.keyMask && keyVault.get(row.id) ? row.keyMask : null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
    },

    getExternalProfile(id) {
      const row = get('SELECT * FROM external_profiles WHERE id = ?', id);
      if (!row) return null;
      const saved = keyVault.get(row.id);
      return {
        id: row.id,
        name: row.name,
        baseUrl: row.baseUrl,
        protocol: row.protocol,
        headers: parseJsonSafe(row.headers, {}),
        defaultModels: parseJsonSafe(row.defaultModels, []),
        hasSavedKey: Boolean(saved),
        keyMask: saved ? (row.keyMask || maskSecret(saved)) : null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    },

    getExternalKey(id) {
      return keyVault.get(id);
    },

    saveExternalProfile({ id, name, baseUrl, protocol = 'auto', headers = {}, defaultModels = [], saveKey = false, apiKey, clearSavedKey = false, nowMs = Date.now() }) {
      const existing = id ? get('SELECT * FROM external_profiles WHERE id = ?', id) : null;
      const profileId = existing ? existing.id : (id || randomUUID());
      const createdAt = existing ? existing.createdAt : nowMs;
      let keyMask = existing?.keyMask ?? null;
      if (clearSavedKey) {
        keyVault.delete(profileId);
        keyMask = null;
      } else if (saveKey && typeof apiKey === 'string' && apiKey.trim()) {
        keyVault.set(profileId, apiKey.trim());
        keyMask = maskSecret(apiKey.trim());
      } else if (!keyVault.get(profileId)) {
        keyMask = null;
      }
      runSql(
        `INSERT INTO external_profiles (id, name, baseUrl, protocol, headers, defaultModels, keyMask, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           baseUrl = excluded.baseUrl,
           protocol = excluded.protocol,
           headers = excluded.headers,
           defaultModels = excluded.defaultModels,
           keyMask = excluded.keyMask,
           updatedAt = excluded.updatedAt`,
        profileId,
        name,
        baseUrl,
        protocol,
        JSON.stringify(headers ?? {}),
        JSON.stringify(defaultModels ?? []),
        keyMask,
        createdAt,
        nowMs,
      );
      return this.getExternalProfile(profileId);
    },

    deleteExternalProfile(id) {
      keyVault.delete(id);
      const res = runSql('DELETE FROM external_profiles WHERE id = ?', id);
      return Number(res.changes ?? 0) > 0;
    },

    listQuickGroups() {
      const rows = all('SELECT * FROM quick_groups ORDER BY updatedAt DESC, name ASC').map(row => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        items: parseJsonSafe(row.items, []),
        provider: row.provider ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
      return {
        accountGroups: rows.filter(r => r.kind === 'account'),
        modelGroups: rows.filter(r => r.kind === 'model'),
      };
    },

    saveQuickGroup({ id, kind, name, items = [], provider = null, nowMs = Date.now() }) {
      const existing = id ? get('SELECT * FROM quick_groups WHERE id = ?', id) : null;
      const groupId = existing ? existing.id : (id || randomUUID());
      const createdAt = existing ? existing.createdAt : nowMs;
      runSql(
        `INSERT INTO quick_groups (id, kind, name, items, provider, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           items = excluded.items,
           provider = excluded.provider,
           updatedAt = excluded.updatedAt`,
        groupId,
        kind,
        name,
        JSON.stringify([...new Set(items)]),
        provider ?? null,
        createdAt,
        nowMs,
      );
      const saved = get('SELECT * FROM quick_groups WHERE id = ?', groupId);
      return saved
        ? {
            id: saved.id,
            kind: saved.kind,
            name: saved.name,
            items: parseJsonSafe(saved.items, []),
            provider: saved.provider ?? null,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
          }
        : null;
    },

    deleteQuickGroup(id) {
      const res = runSql('DELETE FROM quick_groups WHERE id = ?', id);
      return Number(res.changes ?? 0) > 0;
    },

    getAccountNote(accountId) {
      return get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
    },

    listAccountNotes() {
      const map = new Map();
      for (const row of all('SELECT * FROM account_notes')) {
        map.set(row.accountId, row);
      }
      return map;
    },

    saveManualNote({ accountId, manualNote, clearAutoNote = false, nowMs = Date.now() }) {
      const existing = get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
      const nextManual = manualNote !== undefined ? String(manualNote).trim().slice(0, 200) : (existing?.manualNote ?? '');
      const nextAuto = clearAutoNote ? '' : (existing?.autoNote ?? '');
      const nextTag = clearAutoNote ? '' : (existing?.autoTag ?? '');
      const nextVerdict = clearAutoNote ? null : (existing?.lastVerdict ?? null);
      const nextModel = clearAutoNote ? null : (existing?.lastModel ?? null);
      runSql(
        `INSERT INTO account_notes (accountId, manualNote, autoNote, autoTag, lastVerdict, lastModel, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(accountId) DO UPDATE SET
           manualNote = excluded.manualNote,
           autoNote = excluded.autoNote,
           autoTag = excluded.autoTag,
           lastVerdict = excluded.lastVerdict,
           lastModel = excluded.lastModel,
           updatedAt = excluded.updatedAt`,
        accountId,
        nextManual,
        nextAuto,
        nextTag,
        nextVerdict,
        nextModel,
        nowMs,
      );
      return get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
    },

    saveAccountNote(params) {
      return this.saveManualNote(params);
    },

    updateAutoNote({ accountId, autoNote, autoTag = '', lastVerdict = null, lastModel = null, nowMs = Date.now() }) {
      runSql(
        `INSERT INTO account_notes (accountId, manualNote, autoNote, autoTag, lastVerdict, lastModel, updatedAt)
         VALUES (?, '', ?, ?, ?, ?, ?)
         ON CONFLICT(accountId) DO UPDATE SET
           autoNote = excluded.autoNote,
           autoTag = excluded.autoTag,
           lastVerdict = excluded.lastVerdict,
           lastModel = excluded.lastModel,
           updatedAt = excluded.updatedAt`,
        accountId,
        String(autoNote ?? '').trim().slice(0, 200),
        String(autoTag ?? '').trim().slice(0, 32),
        lastVerdict ?? null,
        lastModel ?? null,
        nowMs,
      );
      return get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
    },

    upsertAutoNote(params) {
      return this.updateAutoNote(params);
    },

    setMagpieAliasState({ accountId, magpieBaseAlias, magpieSyncedAlias, magpieSyncedAt, nowMs = Date.now() }) {
      const existing = get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
      const nextBase =
        magpieBaseAlias !== undefined
          ? String(magpieBaseAlias ?? '').trim().slice(0, 120)
          : (existing?.magpieBaseAlias ?? '');
      const nextSynced =
        magpieSyncedAlias !== undefined
          ? String(magpieSyncedAlias ?? '').trim().slice(0, 120)
          : (existing?.magpieSyncedAlias ?? '');
      const nextSyncedAt =
        magpieSyncedAt !== undefined
          ? (Number.isFinite(magpieSyncedAt) ? Math.round(magpieSyncedAt) : null)
          : (existing?.magpieSyncedAt ?? null);
      runSql(
        `INSERT INTO account_notes (accountId, manualNote, autoNote, autoTag, lastVerdict, lastModel, magpieBaseAlias, magpieSyncedAlias, magpieSyncedAt, updatedAt)
         VALUES (?, '', '', '', NULL, NULL, ?, ?, ?, ?)
         ON CONFLICT(accountId) DO UPDATE SET
           magpieBaseAlias = excluded.magpieBaseAlias,
           magpieSyncedAlias = excluded.magpieSyncedAlias,
           magpieSyncedAt = excluded.magpieSyncedAt,
           updatedAt = excluded.updatedAt`,
        accountId,
        nextBase,
        nextSynced,
        nextSyncedAt,
        nowMs,
      );
      return get('SELECT * FROM account_notes WHERE accountId = ?', accountId);
    },

    listSyncedMagpieNotes() {
      return all(
        "SELECT * FROM account_notes WHERE magpieSyncedAlias != '' ORDER BY magpieSyncedAt DESC, updatedAt DESC",
      );
    },

    countSyncedMagpieNotes() {
      const row = get("SELECT COUNT(*) AS count FROM account_notes WHERE magpieSyncedAlias != ''");
      return Number(row?.count ?? 0);
    },

    latestCompletedMagpieRun() {
      return summarizeRun(
        get("SELECT * FROM runs WHERE source = 'magpie' AND status = 'completed' ORDER BY startedAt DESC, rowid DESC LIMIT 1"),
      );
    },
  };
}
