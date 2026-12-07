// Coordination store: host-owned local SQLite WAL ledger for delivery obligations,
// active turns, non-waking work updates, and shared cold-session evidence checks.
//
// Chat bodies and tool transcripts remain in DSH Sessions and `ledger/*.jsonl`.
// This store keeps only the durable coordination truth so terminal settlement and
// pending report/return obligations commit in a single local transaction.
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HISTORY_TIMEOUT_MS, SOURCE_KIND } from './constants.js'
import { isMissingSessionError } from './threads.js'

const SCHEMA_VERSION = 4
// On Windows, an open SQLite WAL handle blocks removing the team directory (EPERM).
// Closing the handle immediately after each operation keeps coordination durable while
// leaving zero lingering OS file locks between operations.
const CLOSE_AFTER_OP = process.platform === 'win32'

const isCorruptSqliteError = error => /malformed|not a database|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(String(error?.message ?? error))

const parseJson = (raw, fallback = undefined) => {
  if (typeof raw !== 'string' || raw === '') return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

const sha256 = text => createHash('sha256').update(String(text)).digest('hex')

export function receiptKeyOf(source) {
  if (!source || typeof source !== 'object') return ''
  return JSON.stringify([
    source.exchangeId ?? '',
    source.role ?? '',
    Boolean(source.deferred),
    Boolean(source.resumed),
    Boolean(source.retried),
  ])
}

export function eventMatchesReceipt(event, args) {
  if (event?.type !== 'user/message') return false
  const source = event.data?.source
  if (!source) return false
  const targetKey = receiptKeyOf(args)
  if (source.kind === SOURCE_KIND && source.exchangeId === args.exchangeId) {
    if (source.role === undefined || args.role === undefined || receiptKeyOf(source) === targetKey) return true
  }
  if (Array.isArray(source.joined)) {
    for (const item of source.joined) {
      const info = item?.info
      if (info?.exchangeId === args.exchangeId) {
        if (info.role === undefined || args.role === undefined || receiptKeyOf(info) === targetKey) return true
      }
    }
  }
  return false
}

export function install(rt) {
  const { ctx, home } = rt
  const dbPath = join(home, 'coordination.sqlite')
  const legacyInflightPath = join(home, 'inflight.json')

  let db = null
  let stmt = null
  let disposed = false
  let openedReadOnly = false
  let schemaReady = false
  let initialReadFailed = false
  let corruptRead = false
  let recoveryBlocked = false
  let observedDatabase = false
  let cachedGen = null
  let lastSyncedMirrorHash = null

  const canWrite = () => !disposed && rt.readOnly?.() === undefined

  const STATEMENT_SQL = {
    getMeta: 'SELECT value FROM meta WHERE key = ?',
    setMeta: 'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',

    upsertDelivery: `
      INSERT INTO deliveries (
        exchange_id, session_id, address_json, role, bot_id, room_id, task_id, work_id,
        args_json, status, reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(exchange_id) DO UPDATE SET
        session_id = excluded.session_id,
        address_json = excluded.address_json,
        role = excluded.role,
        bot_id = excluded.bot_id,
        room_id = excluded.room_id,
        task_id = excluded.task_id,
        work_id = excluded.work_id,
        args_json = excluded.args_json,
        status = CASE WHEN deliveries.status IN ('consumed', 'held') THEN deliveries.status ELSE excluded.status END,
        reason = CASE WHEN deliveries.status IN ('consumed', 'held') THEN deliveries.reason ELSE excluded.reason END,
        updated_at = excluded.updated_at
    `,
    deleteDelivery: 'DELETE FROM deliveries WHERE exchange_id = ?',
    deleteDeliveriesByTaskStart: "DELETE FROM deliveries WHERE task_id = ? AND role = 'task'",
    deleteDeliveriesByWork: 'DELETE FROM deliveries WHERE exchange_id = ? OR work_id = ?',
    clearDeliveries: 'DELETE FROM deliveries',
    clearPendingDeliveries: "DELETE FROM deliveries WHERE status NOT IN ('consumed', 'held')",
    listDeliveries: 'SELECT exchange_id, session_id, address_json, role, bot_id, room_id, task_id, work_id, args_json, status, reason, created_at, updated_at FROM deliveries ORDER BY created_at ASC',
    getDelivery: 'SELECT exchange_id, session_id, status, reason, work_id, created_at FROM deliveries WHERE exchange_id = ?',
    getDeliveryRow: 'SELECT exchange_id, session_id, status, args_json FROM deliveries WHERE exchange_id = ?',
    markDeliveryEnqueued: "UPDATE deliveries SET status = 'enqueued', updated_at = ? WHERE exchange_id = ? AND status = 'queued'",
    markDeliveryConsumed: "UPDATE deliveries SET status = 'consumed', updated_at = ? WHERE exchange_id = ? AND status NOT IN ('cancelled', 'held')",
    markDeliveryHeld: "UPDATE deliveries SET status = 'held', reason = ?, updated_at = ? WHERE exchange_id = ? AND status NOT IN ('consumed', 'cancelled')",
    pruneConsumedDeliveries: "DELETE FROM deliveries WHERE status = 'consumed' AND exchange_id NOT IN (SELECT exchange_id FROM continuous_exchanges WHERE state_saved = 0) AND exchange_id NOT IN (SELECT exchange_id FROM deliveries WHERE status = 'consumed' ORDER BY updated_at DESC LIMIT 500)",

    upsertContinuousExchange: `
      INSERT INTO continuous_exchanges (
        exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user,
        work_ref, request_id, state, charged, state_saved, legacy_included, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(exchange_id) DO UPDATE SET
        bot_id = excluded.bot_id,
        run_id = excluded.run_id,
        stage_id = COALESCE(excluded.stage_id, continuous_exchanges.stage_id),
        reservation_id = COALESCE(excluded.reservation_id, continuous_exchanges.reservation_id),
        to_bot_id = COALESCE(excluded.to_bot_id, continuous_exchanges.to_bot_id),
        to_user = CASE WHEN excluded.to_user != 0 THEN 1 ELSE continuous_exchanges.to_user END,
        work_ref = COALESCE(excluded.work_ref, continuous_exchanges.work_ref),
        request_id = COALESCE(excluded.request_id, continuous_exchanges.request_id),
        state = CASE
          WHEN continuous_exchanges.state = 'consumed' THEN 'consumed'
          WHEN continuous_exchanges.state = 'enqueued' AND excluded.state = 'reserved' THEN 'enqueued'
          ELSE excluded.state
        END,
        charged = MAX(continuous_exchanges.charged, excluded.charged),
        state_saved = CASE
          WHEN excluded.charged > continuous_exchanges.charged THEN excluded.state_saved
          ELSE MAX(continuous_exchanges.state_saved, excluded.state_saved)
        END,
        legacy_included = MAX(continuous_exchanges.legacy_included, excluded.legacy_included),
        updated_at = excluded.updated_at
    `,
    markContinuousExchangeEnqueued: "UPDATE continuous_exchanges SET state = CASE WHEN state = 'consumed' THEN 'consumed' ELSE 'enqueued' END, charged = 1, updated_at = ? WHERE exchange_id = ? AND state NOT IN ('cancelled', 'held')",
    markContinuousExchangeConsumed: `UPDATE continuous_exchanges SET state = 'consumed', charged = 1, updated_at = ?
      WHERE exchange_id = ? AND bot_id = ? AND to_bot_id = ? AND to_user = ?
      AND (? IS NULL OR run_id = ?) AND (? IS NULL OR reservation_id = ?) AND state NOT IN ('cancelled', 'held')`,
    markContinuousExchangeCancelled: "UPDATE continuous_exchanges SET state = 'cancelled', updated_at = ? WHERE exchange_id = ? AND charged = 0 AND state NOT IN ('enqueued', 'consumed')",
    markContinuousExchangeHeld: "UPDATE continuous_exchanges SET state = 'held', updated_at = ? WHERE exchange_id = ?",
    markContinuousExchangeSaved: "UPDATE continuous_exchanges SET state_saved = 1, updated_at = ? WHERE exchange_id = ? AND run_id = ?",
    listContinuousExchanges: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, legacy_included, created_at, updated_at FROM continuous_exchanges ORDER BY created_at ASC',
    listContinuousExchangesByBot: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, legacy_included, created_at, updated_at FROM continuous_exchanges WHERE bot_id = ? ORDER BY created_at ASC',
    getContinuousExchange: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, legacy_included, created_at, updated_at FROM continuous_exchanges WHERE exchange_id = ?',
    listContinuousExchangesV3: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, created_at, updated_at FROM continuous_exchanges ORDER BY created_at ASC',
    listContinuousExchangesByBotV3: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, created_at, updated_at FROM continuous_exchanges WHERE bot_id = ? ORDER BY created_at ASC',
    getContinuousExchangeV3: 'SELECT exchange_id, bot_id, run_id, stage_id, reservation_id, to_bot_id, to_user, work_ref, request_id, state, charged, state_saved, created_at, updated_at FROM continuous_exchanges WHERE exchange_id = ?',

    upsertTurn: `
      INSERT INTO active_turns (
        session_id, bot_id, room_id, task_id, turn_num, since,
        trigger_json, approval_json, resumed, unverified, record_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        bot_id = excluded.bot_id,
        room_id = excluded.room_id,
        task_id = excluded.task_id,
        turn_num = excluded.turn_num,
        since = excluded.since,
        trigger_json = excluded.trigger_json,
        approval_json = excluded.approval_json,
        resumed = excluded.resumed,
        unverified = excluded.unverified,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `,
    deleteTurn: 'DELETE FROM active_turns WHERE session_id = ?',
    clearTurns: 'DELETE FROM active_turns',
    listTurns: 'SELECT session_id, bot_id, room_id, task_id, turn_num, since, trigger_json, approval_json, resumed, unverified, record_json, updated_at FROM active_turns ORDER BY since ASC',

    upsertObligation: `
      INSERT INTO obligations (
        obligation_id, kind, owner_id, bot_id, address_json, payload_json,
        status, delivery_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(obligation_id) DO UPDATE SET
        kind = excluded.kind,
        owner_id = excluded.owner_id,
        bot_id = excluded.bot_id,
        address_json = excluded.address_json,
        payload_json = excluded.payload_json,
        status = excluded.status,
        delivery_id = COALESCE(excluded.delivery_id, obligations.delivery_id),
        updated_at = excluded.updated_at
    `,
    updateObligationStatus: 'UPDATE obligations SET status = ?, delivery_id = COALESCE(?, delivery_id), updated_at = ? WHERE obligation_id = ?',
    deleteObligation: 'DELETE FROM obligations WHERE obligation_id = ?',
    listPendingObligations: "SELECT obligation_id, kind, owner_id, bot_id, address_json, payload_json, status, delivery_id, created_at, updated_at FROM obligations WHERE status IN ('pending', 'dispatched') ORDER BY created_at ASC",
    getObligation: 'SELECT obligation_id, kind, owner_id, bot_id, address_json, payload_json, status, delivery_id, created_at, updated_at FROM obligations WHERE obligation_id = ?',
    listExternalReceipts: "SELECT * FROM obligations WHERE kind = 'external_peer_receipt' ORDER BY created_at ASC",
    listExternalReceiptsForBot: "SELECT * FROM obligations WHERE kind = 'external_peer_receipt' AND bot_id = ? ORDER BY created_at ASC",
    pruneExternalReceipts: "DELETE FROM obligations WHERE kind = 'external_peer_receipt' AND status = 'external_confirmed' AND obligation_id NOT IN (SELECT obligation_id FROM obligations WHERE kind = 'external_peer_receipt' AND status = 'external_confirmed' ORDER BY updated_at DESC, obligation_id DESC LIMIT 500)",

    insertSilentNote: `
      INSERT OR IGNORE INTO silent_notes (scope, target_key, exchange_id, message_json, ledger_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    deleteSilentByScopeTarget: 'DELETE FROM silent_notes WHERE scope = ? AND target_key = ?',
    deleteSilentByScope: 'DELETE FROM silent_notes WHERE scope = ?',
    deleteSilentById: 'DELETE FROM silent_notes WHERE id = ?',
    deleteSilentByExchange: 'DELETE FROM silent_notes WHERE scope = ? AND target_key = ? AND exchange_id = ?',
    listSilentByScope: 'SELECT id, scope, target_key, exchange_id, message_json, ledger_json, created_at FROM silent_notes WHERE scope = ? ORDER BY id ASC',
    listSilentByScopeTarget: 'SELECT id, scope, target_key, exchange_id, message_json, ledger_json, created_at FROM silent_notes WHERE scope = ? AND target_key = ? ORDER BY id ASC',
    countSilentByScopeTarget: 'SELECT COUNT(*) AS count FROM silent_notes WHERE scope = ? AND target_key = ?',

    upsertTerminalMarker: `
      INSERT INTO terminal_markers (kind, owner_id, snapshot_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, owner_id) DO UPDATE SET
        snapshot_json = excluded.snapshot_json,
        updated_at = excluded.updated_at
    `,
    deleteTerminalMarker: 'DELETE FROM terminal_markers WHERE kind = ? AND owner_id = ?',
    listTerminalMarkers: 'SELECT kind, owner_id, snapshot_json, updated_at FROM terminal_markers ORDER BY updated_at ASC',
  }

  function prepareStatements(conn) {
    const cache = Object.create(null)
    return new Proxy(cache, {
      get(target, prop) {
        if (typeof prop !== 'string' || !Object.hasOwn(STATEMENT_SQL, prop)) return undefined
        return (target[prop] ??= conn.prepare(STATEMENT_SQL[prop]))
      },
    })
  }

  function initSchema(conn) {
    conn.exec('PRAGMA busy_timeout = 5000')
    conn.exec('PRAGMA synchronous = NORMAL')
    if (schemaReady) return
    // On Windows we close the handle after each op to avoid EPERM directory locks;
    // rollback DELETE journal avoids per-close WAL checkpoint + SHM unlink overhead on NTFS
    // while keeping every transaction fully atomic and crash-safe. Once set, DELETE is
    // persisted in the database header so subsequent opens skip re-probing journal_mode.
    conn.exec(CLOSE_AFTER_OP ? 'PRAGMA journal_mode = DELETE' : 'PRAGMA journal_mode = WAL')
    const current = conn.prepare('PRAGMA user_version').get()?.user_version ?? 0
    if (current !== SCHEMA_VERSION) {
      conn.exec('BEGIN IMMEDIATE')
      try {
        conn.exec(`
          CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS deliveries (
            exchange_id TEXT PRIMARY KEY,
            session_id TEXT,
            address_json TEXT,
            role TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            room_id TEXT,
            task_id TEXT,
            work_id TEXT,
            args_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued',
            reason TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_deliveries_task ON deliveries (task_id);
          CREATE INDEX IF NOT EXISTS idx_deliveries_work ON deliveries (work_id);
          CREATE TABLE IF NOT EXISTS active_turns (
            session_id TEXT PRIMARY KEY,
            bot_id TEXT NOT NULL,
            room_id TEXT,
            task_id TEXT,
            turn_num INTEGER,
            since INTEGER NOT NULL,
            trigger_json TEXT,
            approval_json TEXT,
            resumed INTEGER NOT NULL DEFAULT 0,
            unverified INTEGER NOT NULL DEFAULT 0,
            record_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS obligations (
            obligation_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            address_json TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            delivery_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_obligations_status ON obligations (status);
          CREATE INDEX IF NOT EXISTS idx_obligations_owner ON obligations (kind, owner_id);
          CREATE TABLE IF NOT EXISTS silent_notes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scope TEXT NOT NULL,
            target_key TEXT NOT NULL,
            exchange_id TEXT,
            message_json TEXT NOT NULL,
            ledger_json TEXT,
            created_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_silent_unique
            ON silent_notes (scope, target_key, exchange_id)
            WHERE exchange_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_silent_scope_target
            ON silent_notes (scope, target_key, id);
          CREATE TABLE IF NOT EXISTS terminal_markers (
            kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            snapshot_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (kind, owner_id)
          );
          CREATE TABLE IF NOT EXISTS continuous_exchanges (
            exchange_id TEXT PRIMARY KEY,
            bot_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            stage_id TEXT,
            reservation_id TEXT,
            to_bot_id TEXT,
            to_user INTEGER NOT NULL DEFAULT 0,
            work_ref TEXT,
            request_id TEXT,
            state TEXT NOT NULL DEFAULT 'reserved',
            charged INTEGER NOT NULL DEFAULT 0,
            state_saved INTEGER NOT NULL DEFAULT 0,
            legacy_included INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_continuous_exchanges_bot_run
            ON continuous_exchanges (bot_id, run_id);
          PRAGMA user_version = ${SCHEMA_VERSION};
        `)
        // v3 -> v4: an existing continuous_exchanges table predates legacy_included.
        const exchangeCols = conn.prepare('PRAGMA table_info(continuous_exchanges)').all()
        if (!exchangeCols.some(col => col?.name === 'legacy_included')) {
          conn.exec('ALTER TABLE continuous_exchanges ADD COLUMN legacy_included INTEGER NOT NULL DEFAULT 0')
        }
        conn.exec('COMMIT')
      } catch (error) {
        try { conn.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    }
    schemaReady = true
  }

  function closeDb() {
    if (db !== null) {
      try { db.close() } catch { /* ignore */ }
      db = null
      stmt = null
      openedReadOnly = false
    }
  }

  // Never reset the fork's v1 ledger until every current file has a separate,
  // verified copy. SQLite can remove its sidecars on close, so capture them first.
  const suffixes = ['', '-wal', '-journal', '-shm']
  function preserveCorruptDb() {
    const root = join(home, 'coordination-backups')
    mkdirSync(root, { mode: 0o700, recursive: true })
    if (!lstatSync(root).isDirectory()) throw new Error('Invalid coordination backup directory')
    const dir = mkdtempSync(join(root, 'corrupt-'))
    const preserved = new Set()
    for (const suffix of suffixes) {
      const source = dbPath + suffix
      const stat = lstatSync(source, { throwIfNoEntry: false })
      if (!stat && suffix !== '') continue
      if (!stat?.isFile()) throw new Error('Invalid coordination backup source')
      const dest = join(dir, 'coordination.sqlite' + suffix)
      copyFileSync(source, dest, constants.COPYFILE_EXCL)
      if (lstatSync(dest).size !== stat.size) throw new Error('Incomplete coordination backup')
      preserved.add(suffix)
    }
    return preserved
  }

  function ensureDb({ write = false } = {}) {
    if (disposed || recoveryBlocked) return null
    if (write && !canWrite()) return null
    const dbExists = existsSync(dbPath)
    if (dbExists || write) observedDatabase = true
    if (!dbExists) {
      schemaReady = false
      cachedGen = null
      lastSyncedMirrorHash = null
    }
    const hasHotJournal = dbExists && existsSync(`${dbPath}-journal`)
    const allowWriteRecovery = !write && !corruptRead && (initialReadFailed || hasHotJournal) && canWrite() && rt.hasLoaded?.() === true
    const readOnlyMode = (!write && !allowWriteRecovery) || !canWrite()
    if (db !== null) {
      if (!readOnlyMode && openedReadOnly) closeDb()
      else return db
    }
    if (readOnlyMode && !dbExists) return null
    if (!readOnlyMode) mkdirSync(home, { recursive: true })
    let preserved
    for (const fresh of [false, true]) {
      try {
        if (fresh) {
          schemaReady = false
          cachedGen = null
          lastSyncedMirrorHash = null
          // Fail before the first unlink if anything appeared since the snapshot.
          for (const suffix of suffixes) {
            if (!preserved.has(suffix) && lstatSync(dbPath + suffix, { throwIfNoEntry: false })) throw new Error('Coordination file changed during recovery')
          }
          for (const suffix of ['-shm', '-wal', '-journal', '']) {
            if (preserved.has(suffix) && existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix)
          }
        }
        const conn = readOnlyMode
          ? new DatabaseSync(dbPath, { readOnly: true })
          : new DatabaseSync(dbPath)
        try {
          if (readOnlyMode) {
            conn.exec('PRAGMA busy_timeout = 5000')
            const version = conn.prepare('PRAGMA user_version').get()?.user_version ?? 0
            const tableCount = conn.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('meta','deliveries','active_turns','obligations','silent_notes','terminal_markers')").get()?.n ?? 0
            if (version < 2 || version > SCHEMA_VERSION || tableCount < 6) {
              throw new Error(`incomplete coordination schema (version=${version}, tables=${tableCount})`)
            }
          } else {
            initSchema(conn)
          }
          const statements = prepareStatements(conn)
          // Touch one lightweight statement inside ensureDb so corrupt files, externally
          // truncated 0-byte files, and read-only opens blocked by a hot rollback journal
          // fail here without compiling all 22 statements per op.
          try {
            void statements.getMeta
          } catch (probeError) {
            if (!readOnlyMode && schemaReady && /no such table/i.test(String(probeError?.message ?? probeError))) {
              schemaReady = false
              initSchema(conn)
              void statements.getMeta
            } else {
              throw probeError
            }
          }
          corruptRead = false
          stmt = statements
          db = conn
          openedReadOnly = readOnlyMode
          return db
        } catch (error) {
          try {
            if (write && !fresh && isCorruptSqliteError(error)) {
              try { preserved = preserveCorruptDb() } catch (backupError) {
                recoveryBlocked = true
                throw new Error('Could not preserve corrupt coordination ledger; automatic recovery stopped.', { cause: backupError })
              }
            }
          } finally { try { conn.close() } catch { /* ignore */ } }
          throw error
        }
      } catch (error) {
        if (fresh) recoveryBlocked = true
        if (readOnlyMode && !fresh) {
          initialReadFailed = true
          if (isCorruptSqliteError(error)) corruptRead = true
        }
        if (fresh || !write || !preserved || !isCorruptSqliteError(error)) {
          rt.warn?.('ds-bot: coordination store unavailable: %s', error)
          return null
        }
      }
    }
    return null
  }

  // Opens an existing coordination DB writable once the host owns `state.lock` so SQLite
  // can roll back any hot rollback journal left by a hard crash. Returns true ONLY when
  // the initial pre-lock read actually failed (never for ordinary live WAL files), so
  // startup only reloads its recovery snapshot when pre-lock state could not be read.
  function recoverAfterLock() {
    if (!canWrite() || !existsSync(dbPath)) return false
    const hadFailure = initialReadFailed
    const hasHotJournal = existsSync(`${dbPath}-journal`)
    if (!hadFailure && !hasHotJournal) return false
    const conn = ensureDb({ write: true })
    if (conn === null) return false
    try {
      stmt?.getMeta?.get('coord_gen')
      initialReadFailed = false
      cachedGen = null
      lastSyncedMirrorHash = null
      return hadFailure
    } finally {
      if (CLOSE_AFTER_OP) closeDb()
    }
  }

  function withRead(fn, fallback) {
    const conn = ensureDb()
    if (conn === null || stmt === null) return fallback
    try {
      return fn(stmt, conn)
    } finally {
      if (CLOSE_AFTER_OP) closeDb()
    }
  }

  function withTx(fn) {
    const conn = ensureDb({ write: true })
    if (conn === null) return undefined
    conn.exec('BEGIN IMMEDIATE')
    try {
      const result = fn(stmt, conn)
      conn.exec('COMMIT')
      return result
    } catch (error) {
      try { conn.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    } finally {
      if (CLOSE_AFTER_OP) closeDb()
    }
  }

  const canCache = () => canWrite() && rt.hasLoaded?.() === true

  function currentGen() {
    if (canCache() && cachedGen !== null) return cachedGen
    const value = withRead((s) => {
      const row = s.getMeta.get('coord_gen')
      const parsed = Number.parseInt(row?.value ?? '0', 10)
      return Number.isFinite(parsed) ? parsed : 0
    }, 0)
    if (canCache() && existsSync(dbPath)) cachedGen = value
    return value
  }

  function bumpGen(s) {
    const row = s.getMeta.get('coord_gen')
    const next = (Number.isFinite(Number.parseInt(row?.value ?? '0', 10)) ? Number.parseInt(row?.value ?? '0', 10) : 0) + 1
    s.setMeta.run('coord_gen', String(next))
    if (canCache()) cachedGen = next
    return next
  }

  function writeDeliveryRow(s, sessionId, args, at = Date.now(), status = 'queued', reason = null) {
    if (!args || typeof args.exchangeId !== 'string' || args.exchangeId === '') return
    const now = Date.now()
    const workId = args.role === 'request' ? args.exchangeId : (args.askWork ?? args.work ?? null)
    s.upsertDelivery.run(
      args.exchangeId,
      sessionId ?? args.sessionId ?? null,
      args.address ? JSON.stringify(args.address) : null,
      String(args.role ?? 'unknown'),
      String(args.toId ?? ''),
      args.roomId ?? null,
      args.taskId ?? null,
      workId,
      JSON.stringify(args),
      status,
      reason,
      Number.isFinite(at) ? at : now,
      now,
    )
  }

  function writeTurnRow(s, sessionId, record) {
    if (typeof sessionId !== 'string' || sessionId === '' || !record || typeof record !== 'object') return
    const now = Date.now()
    s.upsertTurn.run(
      sessionId,
      String(record.botId ?? ''),
      record.roomId ?? null,
      record.taskId ?? null,
      typeof record.turn === 'number' ? record.turn : null,
      Number.isFinite(record.since) ? record.since : now,
      record.trigger !== undefined ? JSON.stringify(record.trigger) : null,
      record.approval !== undefined ? JSON.stringify(record.approval) : null,
      record.resumed === true ? 1 : 0,
      record.unverified === true ? 1 : 0,
      JSON.stringify(record),
      now,
    )
  }

  // Imports a legacy `inflight.json` (from v0.3.10 upgrades or test fixtures) into
  // `coordination.sqlite` when it has no `_coordGen` or a strictly newer generation.
  // A stale mirror written by an earlier generation of this store never resurrects cleared rows.
  // During initial install (before `rt.load()` acquires `state.lock`), `allowWrite` is false
  // so a read-only host never creates or mutates `coordination.sqlite`.
  function importLegacyInflightIfNeeded({ allowWrite = false } = {}) {
    const canCommit = allowWrite && canWrite()
    if (!existsSync(legacyInflightPath)) {
      lastSyncedMirrorHash = null
      // If a previous mirror existed and was externally removed (e.g. reset/test fixture),
      // clear only mirrored inflight tables while preserving committed SQLite obligations.
      const hadMirror = withRead(s => Boolean(s.getMeta.get('legacy_inflight_hash')?.value), false)
      if (hadMirror) {
        if (canCommit) {
          withTx((s) => {
            s.clearTurns.run()
            s.clearDeliveries.run()
            s.deleteSilentByScope.run('session')
            s.setMeta.run('legacy_inflight_hash', '')
            bumpGen(s)
          })
          return { imported: false }
        }
        return { imported: true, fallback: { turns: {}, queued: {}, silent: {} } }
      }
      return { imported: false }
    }
    let raw
    try { raw = readFileSync(legacyInflightPath, 'utf8') } catch { return { imported: false } }
    const fileHash = sha256(raw)
    if (canCache() && lastSyncedMirrorHash !== null && fileHash === lastSyncedMirrorHash) {
      return { imported: false }
    }
    const parsed = parseJson(raw)
    if (!parsed || typeof parsed !== 'object') return { imported: false }
    const obj = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
    const metaCheck = withRead((s) => {
      const lastImportedHash = s.getMeta.get('legacy_inflight_hash')?.value
      const genRow = s.getMeta.get('coord_gen')?.value
      const gen = Number.isFinite(Number.parseInt(genRow ?? '0', 10)) ? Number.parseInt(genRow ?? '0', 10) : 0
      return { lastImportedHash, gen }
    }, null)
    if (metaCheck !== null) {
      const fileGen = typeof parsed._coordGen === 'number' ? parsed._coordGen : undefined
      if (fileHash === metaCheck.lastImportedHash) {
        if (canCache()) lastSyncedMirrorHash = fileHash
        return { imported: false }
      }
      if (fileGen !== undefined && fileGen <= metaCheck.gen) {
        if (canCache()) lastSyncedMirrorHash = fileHash
        return { imported: false }
      }
    }
    if (!canCommit) {
      // When coordination.sqlite exists but failed pre-lock read-only open (e.g. hot
      // rollback journal), a `_coordGen`-stamped inflight.json is only a potentially stale
      // compatibility mirror; defer to post-lock recoverAfterLock() + syncLegacyInflight()
      // so old mirror entries never clobber newer SQLite deliveries or resurrect ended turns.
      if (metaCheck === null && initialReadFailed && typeof parsed._coordGen === 'number') {
        return { imported: false }
      }
      return {
        imported: true,
        fallback: { turns: obj(parsed.turns), queued: obj(parsed.queued), silent: obj(parsed.silent) },
      }
    }
    const fileGen = typeof parsed._coordGen === 'number' ? parsed._coordGen : undefined
    const turns = obj(parsed.turns)
    const queued = obj(parsed.queued)
    const silent = obj(parsed.silent)
    const committed = withTx((s) => {
      // A fresh legacy snapshot (no `_coordGen`) represents the full pre-SQLite inflight state.
      if (fileGen === undefined) {
        s.clearTurns.run()
        s.clearDeliveries.run()
        s.deleteSilentByScope.run('session')
      }
      for (const [sid, record] of Object.entries(turns)) {
        writeTurnRow(s, sid, record)
      }
      for (const [sid, list] of Object.entries(queued)) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          if (item?.args?.exchangeId) writeDeliveryRow(s, sid, item.args, item.at)
        }
      }
      for (const [sid, entries] of Object.entries(silent)) {
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          if (!entry?.message) continue
          const exchangeId = entry.message?.source?.exchangeId ?? null
          s.insertSilentNote.run('session', sid, exchangeId, JSON.stringify(entry.message), entry.ledger ? JSON.stringify(entry.ledger) : null, Date.now())
        }
      }
      s.setMeta.run('legacy_inflight_hash', fileHash)
      bumpGen(s)
      return true
    })
    if (committed === true && canCache()) lastSyncedMirrorHash = fileHash
    return { imported: committed === true }
  }

  function loadInitialState() {
    const legacy = importLegacyInflightIfNeeded({ allowWrite: false })
    if (legacy.fallback !== undefined) {
      return { ...legacy.fallback, obligations: listPendingObligations(), terminalMarkers: listTerminalMarkers() }
    }
    return withRead((s) => {
      const turns = {}
      for (const row of s.listTurns.all()) {
        const record = parseJson(row.record_json)
        if (record && typeof record === 'object') turns[row.session_id] = record
      }
      const queued = {}
      for (const row of s.listDeliveries.all()) {
        if (row.status === 'cancelled' || row.status === 'consumed' || row.status === 'held') continue
        const args = parseJson(row.args_json)
        if (!args || typeof args !== 'object') continue
        const key = row.session_id || args.sessionId || args.toId
        if (!key) continue
        ;(queued[key] ??= []).push({ at: row.created_at, args, status: row.status })
      }
      const silent = {}
      for (const row of s.listSilentByScope.all('session')) {
        const message = parseJson(row.message_json)
        if (!message) continue
        const ledger = parseJson(row.ledger_json)
        ;(silent[row.target_key] ??= []).push({ message, ...(ledger !== undefined ? { ledger } : {}) })
      }
      const obligations = s.listPendingObligations.all().map(row => ({
        id: row.obligation_id,
        kind: row.kind,
        ownerId: row.owner_id,
        botId: row.bot_id,
        address: parseJson(row.address_json, { foreground: true }),
        payload: parseJson(row.payload_json, {}),
        status: row.status,
        deliveryId: row.delivery_id ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }))
      const terminalMarkers = s.listTerminalMarkers.all().map(row => ({
        kind: row.kind,
        ownerId: row.owner_id,
        snapshot: parseJson(row.snapshot_json, {}),
        updatedAt: row.updated_at,
      }))
      return { turns, queued, silent, obligations, terminalMarkers }
    }, { turns: {}, queued: {}, silent: {}, obligations: [], terminalMarkers: [] })
  }

  function upsertDelivery(sessionId, args, at = Date.now(), legacyReply) {
    if (!canWrite() || !args?.exchangeId) return 0
    return withTx((s) => {
      if (legacyReply !== undefined) {
        // Bind only the exact still-unbound row; a separate receipt/return owner
        // may have appeared while the recipient history was being checked.
        const current = s.getDeliveryRow.get(args.exchangeId)
        if (!current || current.status !== 'queued' || JSON.stringify(deliveryRowOf(current)) !== JSON.stringify(legacyReply)
          || legacyReply.sessionId !== sessionId || legacyReply.args?.role !== 'reply' || legacyReply.args.transferId !== undefined
          || args.role !== 'reply' || !args.transferId || s.getObligation.get(externalId(args.exchangeId))
          || s.listPendingObligations.all().some(row => row.kind === 'peer_result'
            && (row.delivery_id === args.exchangeId || row.owner_id === args.replyTo))) return 0
      }
      writeDeliveryRow(s, sessionId, args, at)
      return bumpGen(s)
    }) ?? 0
  }

  function replaceAllDeliveries(queuedBySession) {
    if (!canWrite()) return 0
    return withTx((s) => {
      s.clearPendingDeliveries.run()
      for (const [sid, list] of Object.entries(queuedBySession ?? {})) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          if (item?.args?.exchangeId) writeDeliveryRow(s, sid, item.args, item.at, item.status ?? 'queued')
        }
      }
      return bumpGen(s)
    }) ?? 0
  }

  function hasContinuousTable(conn) {
    try {
      return (conn?.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'continuous_exchanges'")?.get()?.ok ?? 0) === 1
    } catch { return false }
  }

  // A read-only v3 database keeps its original continuous_exchanges shape; only a
  // writable open migrates it to v4.
  function hasLegacyIncludedColumn(conn) {
    try {
      return conn?.prepare('PRAGMA table_info(continuous_exchanges)').all().some(col => col?.name === 'legacy_included') === true
    } catch { return false }
  }

  function mapContinuousExchangeRow(row) {
    if (!row) return undefined
    return {
      exchangeId: row.exchange_id,
      botId: row.bot_id,
      runId: row.run_id,
      stageId: row.stage_id ?? null,
      reservationId: row.reservation_id ?? undefined,
      toBotId: row.to_bot_id ?? undefined,
      toUser: row.to_user === 1,
      workRef: row.work_ref ?? undefined,
      requestId: row.request_id ?? undefined,
      state: row.state,
      charged: row.charged === 1,
      stateSaved: row.state_saved === 1,
      legacyIncluded: row.legacy_included === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function markDeliveryEnqueued(exchangeId) {
    if (!canWrite() || typeof exchangeId !== 'string' || exchangeId === '') return 0
    return withTx((s) => {
      const ts = Date.now()
      const info = s.markDeliveryEnqueued.run(ts, exchangeId)
      const cInfo = s.markContinuousExchangeEnqueued.run(ts, exchangeId)
      if ((info?.changes ?? 0) === 0 && (cInfo?.changes ?? 0) === 0) return 0
      return bumpGen(s)
    }) ?? 0
  }

  const deliveryRowOf = (row) => {
    const args = parseJson(row.args_json)
    return { exchangeId: row.exchange_id, sessionId: row.session_id || args?.sessionId || args?.toId, status: row.status, args }
  }
  // Only a pristine store with no database or sidecar is definitively empty.
  const pristineAbsence = () => {
    if (observedDatabase || initialReadFailed || recoveryBlocked) return false
    if (suffixes.every(suffix => lstatSync(dbPath + suffix, { throwIfNoEntry: false }) === undefined)) return true
    observedDatabase = true
    return false
  }
  // The durable row, told apart from an unreadable store: `{ ok: false }` is never absence.
  function lookupDelivery(exchangeId) {
    if (disposed || typeof exchangeId !== 'string' || exchangeId === '') return { ok: false }
    try {
      if (pristineAbsence()) return { ok: true, row: undefined }
      return withRead((s) => {
        const row = s.getDeliveryRow.get(exchangeId)
        return { ok: true, row: row === undefined || row === null ? undefined : deliveryRowOf(row) }
      }, { ok: false })
    } catch {
      return { ok: false }
    }
  }

  // A read or discard can settle only the row it observed, not another delivery
  // that reused the exchange id (W127-01).
  const matchesExpected = (row, expected) => expected === undefined || (
    (expected.receiptKey === undefined || receiptKeyOf(row.args) === expected.receiptKey)
    && (expected.sessionId === undefined || row.sessionId === expected.sessionId)
    && (expected.transferId === undefined || (row.args?.transferId ?? null) === expected.transferId)
    && (expected.peer === undefined || (row.args?.fromId === expected.peer.fromId && row.args?.toId === expected.peer.toId && row.args?.replyTo === expected.peer.replyTo))
    && (expected.discardArgs === undefined || JSON.stringify(row.args) === JSON.stringify(expected.discardArgs))
  )
  function markDeliveryConsumed(exchangeId, expected) {
    if (!canWrite() || typeof exchangeId !== 'string' || exchangeId === '') return 0
    return withTx((s) => {
      const found = s.getDeliveryRow.get(exchangeId)
      if (found == null) return 0
      const row = deliveryRowOf(found)
      if (!matchesExpected(row, expected)) return 0
      const ts = Date.now()
      if (!s.markDeliveryConsumed.run(ts, exchangeId)?.changes) return 0
      const args = row.args
      if (args?.role === 'request' && args.fromId && args.toId) {
        const run = args.continuousRunId ?? null
        const reservation = args.continuousReservationId ?? null
        s.markContinuousExchangeConsumed.run(ts, exchangeId, args.fromId, args.toId, args.audience === 'user' ? 1 : 0, run, run, reservation, reservation)
      }
      s.pruneConsumedDeliveries.run()
      return bumpGen(s)
    }) ?? 0
  }

  function markDeliveryHeld(exchangeId, reason = 'held') {
    if (!canWrite() || typeof exchangeId !== 'string' || exchangeId === '') return 0
    return withTx((s) => {
      const ts = Date.now()
      const info = s.markDeliveryHeld.run(String(reason ?? 'held'), ts, exchangeId)
      s.markContinuousExchangeHeld.run(ts, exchangeId)
      const external = externalRow(s.getObligation.get(externalId(exchangeId)))
      if (external && !['confirmed', 'held', 'cancelled'].includes(external.status)) {
        writeExternal(s, external, 'held', { ...external.payload, reason: String(reason ?? 'held') })
        return bumpGen(s)
      }
      if ((info?.changes ?? 0) === 0) return 0
      return bumpGen(s)
    }) ?? 0
  }

  function listAllDeliveries({ statuses } = {}) {
    const allow = Array.isArray(statuses) ? new Set(statuses) : undefined
    return withRead((s) => {
      const out = []
      for (const row of s.listDeliveries.all()) {
        if (allow !== undefined && !allow.has(row.status)) continue
        const args = parseJson(row.args_json)
        if (!args || typeof args !== 'object') continue
        out.push({
          exchangeId: row.exchange_id,
          sessionId: row.session_id || args.sessionId || args.toId,
          status: row.status,
          reason: row.reason ?? undefined,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          args,
        })
      }
      return out
    }, [])
  }

  function listHeldDeliveries() {
    return listAllDeliveries({ statuses: ['held'] })
  }

  function upsertContinuousExchange(entry) {
    if (!canWrite() || typeof entry?.exchangeId !== 'string' || entry.exchangeId === '' || typeof entry.botId !== 'string' || typeof entry.runId !== 'string') {
      return 0
    }
    return withTx((s) => {
      const ts = Date.now()
      s.upsertContinuousExchange.run(
        entry.exchangeId,
        entry.botId,
        entry.runId,
        entry.stageId ?? null,
        entry.reservationId ?? null,
        entry.toBotId ?? null,
        entry.toUser ? 1 : 0,
        entry.workRef ?? null,
        entry.requestId ?? null,
        entry.state ?? 'reserved',
        entry.charged ? 1 : 0,
        entry.stateSaved ? 1 : 0,
        entry.legacyIncluded ? 1 : 0,
        Number.isFinite(entry.createdAt) ? entry.createdAt : ts,
        ts,
      )
      return bumpGen(s)
    }) ?? 0
  }

  function markContinuousExchangeCancelled(exchangeId) {
    if (!canWrite() || typeof exchangeId !== 'string' || exchangeId === '') return 0
    return withTx((s) => {
      const info = s.markContinuousExchangeCancelled.run(Date.now(), exchangeId)
      if ((info?.changes ?? 0) === 0) return 0
      return bumpGen(s)
    }) ?? 0
  }

  function markContinuousExchangesSaved(pairs) {
    if (!canWrite() || !Array.isArray(pairs) || pairs.length === 0) return 0
    return withTx((s) => {
      const ts = Date.now()
      let changed = 0
      for (const pair of pairs) {
        if (typeof pair?.exchangeId !== 'string' || typeof pair?.runId !== 'string') continue
        const info = s.markContinuousExchangeSaved.run(ts, pair.exchangeId, pair.runId)
        changed += info?.changes ?? 0
      }
      if (changed > 0) s.pruneConsumedDeliveries.run()
      return changed > 0 ? bumpGen(s) : 0
    }) ?? 0
  }

  function listContinuousExchanges(botId) {
    return withRead((s, conn) => {
      if (!hasContinuousTable(conn)) return []
      const legacy = !hasLegacyIncludedColumn(conn)
      const rows = typeof botId === 'string' && botId !== ''
        ? (legacy ? s.listContinuousExchangesByBotV3 : s.listContinuousExchangesByBot).all(botId)
        : (legacy ? s.listContinuousExchangesV3 : s.listContinuousExchanges).all()
      return rows.map(mapContinuousExchangeRow)
    }, [])
  }

  function getContinuousExchange(exchangeId) {
    if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
    return withRead((s, conn) => {
      if (!hasContinuousTable(conn)) return undefined
      const stmt = hasLegacyIncludedColumn(conn) ? s.getContinuousExchange : s.getContinuousExchangeV3
      return mapContinuousExchangeRow(stmt.get(exchangeId))
    }, undefined)
  }

  function deliveryStatus(exchangeId) {
    if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
    return withRead((s) => s.getDelivery.get(exchangeId)?.status, undefined)
  }

  function deliveryCreatedAt(exchangeId) {
    if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
    return withRead((s) => s.getDelivery.get(exchangeId)?.created_at, undefined)
  }

  function hasDelivery(exchangeId) {
    if (typeof exchangeId !== 'string' || exchangeId === '') return false
    return withRead((s) => {
      const row = s.getDelivery.get(exchangeId)
      return row !== undefined && row.status !== 'cancelled' && row.status !== 'consumed' && row.status !== 'held'
    }, false)
  }

  function removeDelivery(exchangeId, expected) {
    if (!canWrite() || typeof exchangeId !== 'string' || exchangeId === '') return 0
    return withTx((s) => {
      if (expected !== undefined) {
        const found = s.getDeliveryRow.get(exchangeId)
        if (!found || !matchesExpected(deliveryRowOf(found), expected) || !['queued', 'enqueued'].includes(found.status)) return 0
      }
      s.deleteDelivery.run(exchangeId)
      return bumpGen(s)
    }) ?? 0
  }

  function removeWorkDeliveries(workId) {
    if (!canWrite() || typeof workId !== 'string' || workId === '') return 0
    return withTx((s) => {
      s.deleteDeliveriesByWork.run(workId, workId)
      return bumpGen(s)
    }) ?? 0
  }

  function removeTaskStartDeliveries(taskId) {
    if (!canWrite() || typeof taskId !== 'string' || taskId === '') return 0
    return withTx((s) => {
      s.deleteDeliveriesByTaskStart.run(taskId)
      return bumpGen(s)
    }) ?? 0
  }

  function upsertTurn(sessionId, record) {
    if (!canWrite() || typeof sessionId !== 'string' || sessionId === '') return 0
    return withTx((s) => {
      if (record === undefined) s.deleteTurn.run(sessionId)
      else writeTurnRow(s, sessionId, record)
      return bumpGen(s)
    }) ?? 0
  }

  function replaceAllTurns(turnsMap) {
    if (!canWrite()) return 0
    return withTx((s) => {
      s.clearTurns.run()
      for (const [sid, record] of Object.entries(turnsMap ?? {})) {
        writeTurnRow(s, sid, record)
      }
      return bumpGen(s)
    }) ?? 0
  }

  function replaceSessionSilent(sessionId, entries) {
    if (!canWrite() || typeof sessionId !== 'string' || sessionId === '') return 0
    return withTx((s) => {
      s.deleteSilentByScopeTarget.run('session', sessionId)
      if (Array.isArray(entries)) {
        const now = Date.now()
        for (const entry of entries) {
          if (!entry?.message) continue
          const exchangeId = entry.message?.source?.exchangeId ?? null
          s.insertSilentNote.run('session', sessionId, exchangeId, JSON.stringify(entry.message), entry.ledger ? JSON.stringify(entry.ledger) : null, now)
        }
      }
      return bumpGen(s)
    }) ?? 0
  }

  // Atomically commits a background task's terminal coordination changes:
  // 1) cancels any unsent opening `role: 'task'` delivery so a failed start can never
  //    replay into the Bot's foreground chat after restart;
  // 2) records the owed `task_report` obligation in the same transaction
  //    so a crash between saving `state.json` and calling `deliver()` never drops the report;
  // 3) records a durable terminal task snapshot until `state.json` persists the settled status
  //    so a crash between SQLite commit and `state.json` save never lets startup re-mark the task interrupted.
  function commitTaskTerminal({ taskId, obligation, terminalSnapshot } = {}) {
    if (!canWrite()) return false
    return withTx((s) => {
      const now = Date.now()
      if (typeof taskId === 'string' && taskId !== '') {
        s.deleteDeliveriesByTaskStart.run(taskId)
        if (terminalSnapshot && typeof terminalSnapshot === 'object') {
          s.upsertTerminalMarker.run('task', taskId, JSON.stringify(terminalSnapshot), now)
        }
      }
      if (obligation && typeof obligation.id === 'string' && obligation.id !== '') {
        s.upsertObligation.run(
          obligation.id,
          String(obligation.kind ?? 'task_report'),
          String(obligation.ownerId ?? taskId ?? obligation.id),
          String(obligation.botId ?? ''),
          JSON.stringify(obligation.address ?? { foreground: true }),
          JSON.stringify(obligation.payload ?? {}),
          'pending',
          obligation.deliveryId ?? null,
          now,
          now,
        )
      }
      bumpGen(s)
      return true
    }) === true
  }

  function commitObligation({ id, kind, ownerId, botId, address, payload, deliveryId = null, terminalMarker }) {
    if (!canWrite() || typeof id !== 'string' || id === '') return false
    return withTx((s) => {
      const now = Date.now()
      s.upsertObligation.run(
        id,
        String(kind),
        String(ownerId ?? id),
        String(botId ?? ''),
        JSON.stringify(address ?? { foreground: true }),
        JSON.stringify(payload ?? {}),
        'pending',
        deliveryId,
        now,
        now,
      )
      if (terminalMarker?.kind && terminalMarker?.ownerId) {
        s.upsertTerminalMarker.run(
          String(terminalMarker.kind),
          String(terminalMarker.ownerId),
          JSON.stringify(terminalMarker.snapshot ?? {}),
          now,
        )
      }
      bumpGen(s)
      return true
    }) === true
  }

  function listTerminalMarkers() {
    return withRead(s => s.listTerminalMarkers.all().map(row => ({
      kind: row.kind,
      ownerId: row.owner_id,
      snapshot: parseJson(row.snapshot_json, {}),
      updatedAt: row.updated_at,
    })), [])
  }

  function clearTerminalMarker(kind, ownerId) {
    if (!canWrite() || typeof kind !== 'string' || kind === '' || typeof ownerId !== 'string' || ownerId === '') return false
    return withTx((s) => {
      s.deleteTerminalMarker.run(kind, ownerId)
      bumpGen(s)
      return true
    }) === true
  }

  function markObligation(id, status, deliveryId = null) {
    if (!canWrite() || typeof id !== 'string' || id === '') return false
    return withTx((s) => {
      if (s.getObligation.get(id)?.kind === 'external_peer_receipt') return false
      if (status === 'settled' || status === 'cancelled') {
        s.deleteObligation.run(id)
      } else {
        s.updateObligationStatus.run(status, deliveryId, Date.now(), id)
      }
      bumpGen(s)
      return true
    }) === true
  }

  function hasPendingObligation(id) {
    if (typeof id !== 'string' || id === '') return false
    return withRead((s) => {
      const row = s.getObligation.get(id)
      return row !== undefined && (row.status === 'pending' || row.status === 'dispatched')
    }, false)
  }

  function listPendingObligations() {
    return withRead(s => s.listPendingObligations.all().map(row => ({
      id: row.obligation_id,
      kind: row.kind,
      ownerId: row.owner_id,
      botId: row.bot_id,
      address: parseJson(row.address_json, { foreground: true }),
      payload: parseJson(row.payload_json, {}),
      status: row.status,
      deliveryId: row.delivery_id ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })), [])
  }

  // External prompt receipt is a separate obligation, not a host-delivery status.
  // Namespaced statuses are invisible to older generic obligation replay code, too.
  const externalId = deliveryId => `external-peer-receipt:${deliveryId}`
  const externalRow = row => row?.kind === 'external_peer_receipt' ? {
    id: row.obligation_id, kind: row.kind, ownerId: row.owner_id, botId: row.bot_id,
    address: parseJson(row.address_json), payload: parseJson(row.payload_json, {}),
    deliveryId: row.delivery_id, status: row.status.slice('external_'.length),
    createdAt: row.created_at, updatedAt: row.updated_at,
  } : undefined
  const getExternalReceipt = deliveryId => withRead(s => externalRow(s.getObligation.get(externalId(deliveryId))), undefined)
  function lookupExternalReceipt(deliveryId) {
    if (disposed || typeof deliveryId !== 'string' || deliveryId === '') return { ok: false }
    try {
      // The first reply on a new team can precede any SQLite write. Only a
      // pristine store with no database or sidecar is definitively empty;
      // loss of a previously observed database is not absence.
      if (pristineAbsence()) return { ok: true, row: undefined }
      return withRead(s => ({ ok: true, row: externalRow(s.getObligation.get(externalId(deliveryId))) }), { ok: false })
    } catch {
      return { ok: false }
    }
  }
  const listExternalReceipts = (botId) => withRead(s => (botId === undefined
    ? s.listExternalReceipts.all() : s.listExternalReceiptsForBot.all(botId)).map(externalRow), [])
  const writeExternal = (s, receipt, status, payload = receipt.payload) => {
    const now = Date.now()
    s.upsertObligation.run(receipt.id, 'external_peer_receipt', receipt.ownerId, receipt.botId,
      JSON.stringify(receipt.address), JSON.stringify(payload), `external_${status}`, receipt.deliveryId, receipt.createdAt ?? now, now)
  }

  function registerExternalReceipt({ deliveryId, ownerId, botId, address, sessionId, route, message, replay = false }) {
    if (!canWrite() || !deliveryId || !ownerId || !botId || !address || !sessionId || !route || !message?.id
      || message.source?.kind !== SOURCE_KIND || message.source.role !== 'reply' || message.source.exchangeId !== deliveryId
      || message.source.replyTo !== ownerId || !message.source.externalPeerReceipt) return false
    return withTx(s => {
      const id = externalId(deliveryId)
      const previous = externalRow(s.getObligation.get(id))
      if (previous !== undefined) {
        // Only a still-unconsumed host delivery may be rebound on its existing replay path.
        if (!replay || previous.status !== 'awaiting_host' || previous.botId !== botId || previous.ownerId !== ownerId
          || JSON.stringify(previous.address) !== JSON.stringify(address)) return false
      }
      const delivery = s.getDelivery.get(deliveryId)
      if (delivery?.status === 'held' || delivery?.status === 'cancelled' || delivery?.status === 'consumed') return false
      writeExternal(s, previous ?? { id, deliveryId, ownerId, botId, address }, 'awaiting_host', {
        sessionId, route, messageId: message.id, marker: message.source.externalPeerReceipt, transferId: message.source.transferId, message,
      })
      bumpGen(s)
      return true
    }) === true
  }

  function takeExternalHostReceipt(sessionId, source) {
    if (!canWrite() || source?.kind !== SOURCE_KIND || source.role !== 'reply') return false
    // Native intake has an already-persisted transfer identity, but its logged
    // source cannot be rewritten. Only an exact registered marker can match.
    const marker = source.externalPeerReceipt ?? source.transferId
    if (!marker) return false
    return withTx(s => {
      const entry = externalRow(s.getObligation.get(externalId(source.exchangeId)))
      if (!entry || !['awaiting_host', 'held'].includes(entry.status) || entry.payload.hostSessionId !== undefined
        || entry.ownerId !== source.replyTo || entry.payload.marker !== marker) return false
      const delivery = s.getDeliveryRow.get(entry.deliveryId)
      const row = delivery && deliveryRowOf(delivery)
      const args = row?.args
      const registeredSource = entry.payload.message?.source
      if (receiptKeyOf(registeredSource) !== receiptKeyOf(source)
        || registeredSource?.senderSessionId !== source.senderSessionId
        || (entry.payload.transferId ?? registeredSource?.transferId) !== source.transferId
        || (row && (!args || args.toId !== entry.botId || args.replyTo !== entry.ownerId
          || args.transferId !== (entry.payload.transferId ?? registeredSource?.transferId ?? marker)
          || source.transferId !== args.transferId || receiptKeyOf(args) !== receiptKeyOf(source) || args.fromId !== source.senderSessionId))) return false
      // Resume owns physical receipt locations; the transaction checks them with
      // the exact durable row, including an already-consumed historical part.
      const ownsReader = rt.externalReceiptReader
        ? rt.externalReceiptReader(entry, sessionId, row)
        : typeof sessionId === 'string' && sessionId !== '' && (entry.payload.sessionId === sessionId || (rt.externalReceiptConversation ?? rt.externalReceiptTarget)?.(entry) === sessionId)
      if (!ownsReader) return false
      const keepHeld = entry.status === 'held' || ['held', 'cancelled'].includes(delivery?.status)
      writeExternal(s, entry, keepHeld ? 'held' : 'pending', { ...entry.payload, hostSessionId: sessionId })
      bumpGen(s)
      return true
    }) === true
  }

  // One transaction for all the peer results included in one ACP session/prompt.
  // This write-ahead boundary precedes the RPC write; a crash here is ambiguous.
  function beginExternalPrompt(deliveryIds, attempt) {
    if (!canWrite() || !deliveryIds.length || !attempt?.id || !attempt.sessionId || !attempt.cliSessionId || !attempt.route) return false
    return withTx(s => {
      const entries = deliveryIds.map(id => externalRow(s.getObligation.get(externalId(id))))
      if (entries.some(entry => !entry || entry.status !== 'pending' || entry.payload.route !== attempt.route
        || rt.externalReceiptTarget?.(entry, attempt.route) !== attempt.sessionId
        || ['held', 'cancelled'].includes(s.getDelivery.get(entry.deliveryId)?.status))) return false
      for (const entry of entries) writeExternal(s, entry, 'sent', { ...entry.payload, attempt })
      bumpGen(s)
      return true
    }) === true
  }

  function finishExternalPrompt(deliveryIds, attempt, outcome) {
    if (!canWrite() || !['confirmed', 'rejected', 'held'].includes(outcome)) return false
    return withTx(s => {
      const entries = deliveryIds.map(id => externalRow(s.getObligation.get(externalId(id))))
      if (!entries.length || entries.some(entry => !entry || entry.status !== 'sent'
        || entry.payload.attempt?.id !== attempt.id || entry.payload.attempt.sessionId !== attempt.sessionId
        || entry.payload.attempt.cliSessionId !== attempt.cliSessionId || entry.payload.attempt.route !== attempt.route)) return false
      for (const entry of entries) {
        const payload = { ...entry.payload, outcome }
        if (outcome === 'confirmed') delete payload.message
        writeExternal(s, entry, outcome === 'rejected' ? 'pending' : outcome, payload)
      }
      if (outcome === 'confirmed') s.pruneExternalReceipts.run()
      bumpGen(s)
      return true
    }) === true
  }

  function holdExternalReceipt(deliveryId, reason, { cancel = false } = {}) {
    if (!canWrite()) return false
    return withTx(s => {
      const entry = externalRow(s.getObligation.get(externalId(deliveryId)))
      if (!entry || ['confirmed', 'held', 'cancelled'].includes(entry.status)) return false
      const cancelled = cancel && entry.status !== 'sent'
      const payload = { ...entry.payload, reason }
      if (cancelled) delete payload.message
      writeExternal(s, entry, cancelled ? 'cancelled' : 'held', payload)
      bumpGen(s)
      return true
    }) === true
  }

  // The recipient's explicit deletion ends its delivery authority. Keep the
  // identity and disposition for deduplication, not a second copy of its body.
  function closeExternalReceiptsForBot(botId) {
    if (!canWrite() || typeof rt.botOf !== 'function' || rt.botOf(botId) !== undefined) return false
    return withTx(s => {
      let changed = false
      for (const row of s.listExternalReceiptsForBot.all(botId)) {
        const entry = externalRow(row)
        if (!entry || entry.status === 'confirmed' || (entry.status === 'cancelled' && entry.payload.message === undefined)) continue
        const payload = { ...entry.payload, reason: 'recipient-deleted', priorStatus: entry.status }
        delete payload.message
        writeExternal(s, entry, 'cancelled', payload)
        changed = true
      }
      if (changed) bumpGen(s)
      return changed
    }) === true
  }

  // Durable work-scoped mid-step notes (`scope = 'work'`).
  function addWorkNote(workKey, entry) {
    if (!canWrite() || typeof workKey !== 'string' || workKey === '' || !entry?.message) return false
    const exchangeId = entry.message?.source?.exchangeId ?? null
    return withTx((s) => {
      s.insertSilentNote.run(
        'work',
        workKey,
        exchangeId,
        JSON.stringify(entry.message),
        entry.ledger ? JSON.stringify(entry.ledger) : null,
        Date.now(),
      )
      bumpGen(s)
      return true
    }) === true
  }

  function listWorkNotes(workKey) {
    if (typeof workKey !== 'string' || workKey === '') return []
    return withRead(s => s.listSilentByScopeTarget.all('work', workKey).map((row) => {
      const message = parseJson(row.message_json)
      const ledger = parseJson(row.ledger_json)
      return {
        id: row.id,
        exchangeId: row.exchange_id ?? message?.source?.exchangeId,
        message,
        ...(ledger !== undefined ? { ledger } : {}),
      }
    }).filter(item => item.message !== undefined), [])
  }

  function removeWorkNote(workKey, exchangeId) {
    if (!canWrite() || typeof workKey !== 'string' || workKey === '' || typeof exchangeId !== 'string' || exchangeId === '') return false
    return withTx((s) => {
      s.deleteSilentByExchange.run('work', workKey, exchangeId)
      bumpGen(s)
      return true
    }) === true
  }

  function clearWorkNotes(workKey) {
    if (!canWrite() || typeof workKey !== 'string' || workKey === '') return false
    return withTx((s) => {
      s.deleteSilentByScopeTarget.run('work', workKey)
      bumpGen(s)
      return true
    }) === true
  }

  function countWorkNotes(workKey) {
    if (typeof workKey !== 'string' || workKey === '') return 0
    return withRead(s => Number(s.countSilentByScopeTarget.get('work', workKey)?.count ?? 0), 0)
  }

  function noteMirrorWritten(jsonText) {
    if (!canWrite() || typeof jsonText !== 'string') return
    const hash = sha256(jsonText)
    if (canCache() && lastSyncedMirrorHash === hash) return
    try {
      const committed = withTx((s) => {
        s.setMeta.run('legacy_inflight_hash', hash)
        return true
      })
      if (committed === true && canCache()) lastSyncedMirrorHash = hash
    } catch { /* best effort */ }
  }

  // Shared durable session evidence reader.
  // Works on real DSH 0.2.2-rc.5 (`sessionQuery.inspectSession` / `readSession`,
  // `sessionController.page`), live loaded sessions, and unit-test `sessionController.inspect`,
  // distinguishing missing sessions from I/O failures so recovery fails closed on errors.
  async function readSessionEvidence(sessionId, signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)) {
    if (typeof sessionId !== 'string' || sessionId === '') return { status: 'not_found', events: [] }
    const agentsSvc = ctx.get?.('agents') ?? ctx.agents
    const sessionsSvc = ctx.get?.('sessions') ?? ctx.sessions
    const liveSession = (typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined)
      ?? (typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined)
    const liveEvents = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined

    const preferLiveIfNewer = (result) => {
      if (Array.isArray(liveEvents) && liveEvents.length > 0) {
        if (result.status === 'not_found') return { status: 'ok', events: liveEvents }
        if (result.status === 'ok' && liveEvents.length > result.events.length) {
          return { status: 'ok', events: liveEvents }
        }
      }
      return result
    }

    const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
    if (typeof query?.inspectSession === 'function') {
      try {
        const events = await query.inspectSession(sessionId, session => session?.snapshotEvents?.() ?? [], signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(events) ? events : [] })
      } catch (error) {
        if (isMissingSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    if (typeof query?.readSession === 'function') {
      try {
        const seen = await query.readSession(sessionId)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [] })
      } catch (error) {
        if (isMissingSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    const controller = ctx.sessionController
    if (typeof controller?.inspect === 'function') {
      try {
        // Call inspect as a method of the controller so `this` stays bound (#2037).
        const seen = await controller.inspect(sessionId, signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [] })
      } catch (error) {
        if (isMissingSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    if (typeof ctx.sessionController?.page === 'function' && typeof rt.eventsBackwards === 'function') {
      try {
        const collected = []
        const read = {}
        for await (const event of rt.eventsBackwards(sessionId, signal, 50, read)) {
          collected.push(event)
        }
        collected.reverse()
        if (collected.length === 0 && read.complete) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return preferLiveIfNewer({ status: 'ok', events: collected })
      } catch (error) {
        if (isMissingSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    if (Array.isArray(liveEvents)) {
      return { status: 'ok', events: liveEvents }
    }
    return { status: 'unavailable' }
  }

  ctx.effect(() => () => {
    const flush = rt.flushInflight?.()
    if (flush && typeof flush.then === 'function') {
      return Promise.resolve(flush).catch(() => {}).finally(() => {
        disposed = true
        closeDb()
      })
    }
    disposed = true
    closeDb()
  }, 'ds-bot: coordination store')

  const coordination = {
    dbPath,
    currentGen,
    loadInitialState,
    hadInitialReadFailure: () => initialReadFailed,
    recoverAfterLock,
    syncLegacyInflight: () => importLegacyInflightIfNeeded({ allowWrite: true }),
    upsertDelivery,
    replaceAllDeliveries,
    markDeliveryEnqueued,
    markDeliveryConsumed,
    markDeliveryHeld,
    listAllDeliveries,
    lookupDelivery,
    listHeldDeliveries,
    upsertContinuousExchange,
    markContinuousExchangeCancelled,
    markContinuousExchangesSaved,
    listContinuousExchanges,
    getContinuousExchange,
    deliveryStatus,
    deliveryCreatedAt,
    hasDelivery,
    removeDelivery,
    removeWorkDeliveries,
    removeTaskStartDeliveries,
    upsertTurn,
    replaceAllTurns,
    replaceSessionSilent,
    commitTaskTerminal,
    commitObligation,
    markObligation,
    hasPendingObligation,
    listPendingObligations,
    registerExternalReceipt, takeExternalHostReceipt, getExternalReceipt, lookupExternalReceipt, listExternalReceipts,
    beginExternalPrompt, finishExternalPrompt, holdExternalReceipt, closeExternalReceiptsForBot,
    listTerminalMarkers,
    clearTerminalMarker,
    addWorkNote,
    listWorkNotes,
    removeWorkNote,
    clearWorkNotes,
    countWorkNotes,
    noteMirrorWritten,
    close: closeDb,
  }

  Object.assign(rt, {
    coordination,
    readSessionEvidence,
    readColdSessionEvents: readSessionEvidence,
  })
}
