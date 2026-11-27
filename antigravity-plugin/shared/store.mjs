import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])
export const GLOBAL_PREF_SCOPE = '__global__'

export function resolveDataDir(overrideDir) {
  return (
    overrideDir ||
    process.env.DSH_SUBAGENTS_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'dsh-subagents')
  )
}

export function resolveSocketPath(overrideSocket) {
  return (
    overrideSocket ||
    process.env.DSH_TASK_SOCKET ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'task-mcp', 'mcp.sock')
  )
}

export function payloadHash(role, prompt) {
  return createHash('sha256')
    .update(String(role ?? ''))
    .update('\0')
    .update(String(prompt ?? ''))
    .digest('hex')
}

export function promptHash(prompt) {
  return createHash('sha256').update(String(prompt ?? '')).digest('hex')
}

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status)
}

function mapTaskSummary(row) {
  return {
    taskId: row.task_id,
    conversationId: row.conversation_id || '',
    workspacePath: row.workspace_path || '',
    resumedFromTaskId: row.resumed_from_task_id || '',
    rootTaskId: row.root_task_id || row.task_id,
    turnNumber: Number(row.turn_number) || 1,
    role: row.role || '',
    model: row.model || '',
    prompt: row.prompt ?? '',
    status: row.status,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    result: row.result ?? null,
    error: row.error ?? null,
    lastCursor: Number(row.last_cursor) || 0,
    eventsComplete: Boolean(row.events_complete),
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    eventCount: Number(row.event_count) || 0,
    toolCount: Number(row.tool_count) || 0,
  }
}

export class PluginTaskStore {
  constructor(dataDir = resolveDataDir()) {
    this.dataDir = dataDir
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dataDir, 'tasks.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        conversation_id TEXT,
        tool_call_id TEXT,
        workspace_path TEXT,
        resumed_from_task_id TEXT,
        root_task_id TEXT,
        turn_number INTEGER NOT NULL DEFAULT 1,
        role TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '',
        payload_hash TEXT NOT NULL DEFAULT '',
        prompt_hash TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        result TEXT,
        error TEXT,
        last_cursor INTEGER NOT NULL DEFAULT 0,
        events_complete INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_events (
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at TEXT,
        type TEXT NOT NULL,
        body_json TEXT NOT NULL,
        PRIMARY KEY (task_id, seq)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS model_preferences (
        scope TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prompt_hash TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        tool_call_id TEXT,
        workspace_path TEXT,
        created_at_ms INTEGER NOT NULL
      );
    `)
    this.tx(() => {
      const cols = new Set(
        this.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name),
      )
      if (!cols.has('model')) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN model TEXT NOT NULL DEFAULT ''")
      }
      if (!cols.has('prompt_hash')) {
        this.db.exec(
          "ALTER TABLE tasks ADD COLUMN prompt_hash TEXT NOT NULL DEFAULT ''",
        )
      }
      if (!cols.has('resumed_from_task_id')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN resumed_from_task_id TEXT')
      }
      if (!cols.has('root_task_id')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN root_task_id TEXT')
      }
      if (!cols.has('turn_number')) {
        this.db.exec(
          'ALTER TABLE tasks ADD COLUMN turn_number INTEGER NOT NULL DEFAULT 1',
        )
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_conv_created ON tasks(conversation_id, created_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_tasks_hash_unbound ON tasks(payload_hash, created_at_ms ASC);
        CREATE INDEX IF NOT EXISTS idx_tasks_prompt_unbound ON tasks(prompt_hash, created_at_ms ASC);
        CREATE INDEX IF NOT EXISTS idx_pending_runs_hash ON pending_runs(prompt_hash, created_at_ms ASC);
      `)
    })
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback errors after failed commit/statement.
      }
      throw err
    }
  }

  getModelPreference(scope) {
    if (!scope) return null
    const row = this.db
      .prepare(
        'SELECT scope, model, role, updated_at_ms FROM model_preferences WHERE scope = ?',
      )
      .get(scope)
    if (!row || !row.model) return null
    return {
      scope: row.scope,
      model: row.model,
      role: row.role || '',
      updatedAtMs: Number(row.updated_at_ms) || 0,
    }
  }

  setModelPreference(scope, { model = '', role = '' } = {}) {
    if (!scope) return null
    const cleanModel = String(model || '').trim()
    const cleanRole = String(role || '').trim()
    const nowMs = Date.now()
    return this.tx(() => {
      if (!cleanModel) {
        this.db.prepare('DELETE FROM model_preferences WHERE scope = ?').run(scope)
        return null
      }
      this.db
        .prepare(
          `INSERT INTO model_preferences(scope, model, role, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(scope) DO UPDATE SET
             model = excluded.model,
             role = excluded.role,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(scope, cleanModel, cleanRole, nowMs)
      return {
        scope,
        model: cleanModel,
        role: cleanRole,
        updatedAtMs: nowMs,
      }
    })
  }

  recordPendingRun({
    prompt,
    conversationId,
    toolCallId = null,
    workspacePath = null,
  }) {
    if (!prompt || !conversationId) return
    const nowMs = Date.now()
    const pHash = promptHash(prompt)
    const staleBefore = nowMs - 300000
    this.tx(() => {
      this.db
        .prepare('DELETE FROM pending_runs WHERE created_at_ms < ?')
        .run(staleBefore)
      this.db
        .prepare(
          `INSERT INTO pending_runs(prompt_hash, conversation_id, tool_call_id, workspace_path, created_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(pHash, conversationId, toolCallId || null, workspacePath || null, nowMs)
    })
  }

  consumePendingRun(prompt, windowMs = 30000) {
    if (!prompt) return null
    const nowMs = Date.now()
    const minCreatedMs = nowMs - windowMs
    const pHash = promptHash(prompt)
    return this.tx(() => {
      const row = this.db
        .prepare(
          `SELECT id, conversation_id, tool_call_id, workspace_path
           FROM pending_runs
           WHERE prompt_hash = ? AND created_at_ms >= ?
           ORDER BY created_at_ms ASC, id ASC
           LIMIT 1`,
        )
        .get(pHash, minCreatedMs)
      if (!row) return null
      this.db.prepare('DELETE FROM pending_runs WHERE id = ?').run(row.id)
      return {
        conversationId: row.conversation_id,
        toolCallId: row.tool_call_id || null,
        workspacePath: row.workspace_path || null,
      }
    })
  }

  recordSubmitted({
    taskId,
    role = '',
    model = '',
    prompt,
    status = 'queued',
    createdAt = new Date().toISOString(),
    conversationId = null,
    toolCallId = null,
    workspacePath = null,
    resumedFromTaskId = null,
    rootTaskId = null,
    turnNumber = 1,
  }) {
    const nowMs = Date.now()
    const cleanRole = role ?? ''
    const cleanModel = model ?? ''
    const cleanTurn =
      Number.isInteger(Number(turnNumber)) && Number(turnNumber) > 0
        ? Number(turnNumber)
        : 1
    const hash = payloadHash(cleanRole, prompt)
    const pHash = promptHash(prompt)
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO tasks(
            task_id, conversation_id, tool_call_id, workspace_path,
            resumed_from_task_id, root_task_id, turn_number,
            role, model, prompt, payload_hash, prompt_hash, status, created_at,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            role = CASE WHEN tasks.role = '' THEN excluded.role ELSE tasks.role END,
            model = CASE WHEN tasks.model = '' THEN excluded.model ELSE tasks.model END,
            prompt = CASE WHEN tasks.prompt = '' THEN excluded.prompt ELSE tasks.prompt END,
            payload_hash = CASE WHEN tasks.payload_hash = '' THEN excluded.payload_hash ELSE tasks.payload_hash END,
            prompt_hash = CASE WHEN tasks.prompt_hash = '' THEN excluded.prompt_hash ELSE tasks.prompt_hash END,
            conversation_id = COALESCE(NULLIF(tasks.conversation_id, ''), excluded.conversation_id),
            tool_call_id = COALESCE(NULLIF(tasks.tool_call_id, ''), excluded.tool_call_id),
            workspace_path = COALESCE(NULLIF(tasks.workspace_path, ''), excluded.workspace_path),
            resumed_from_task_id = COALESCE(NULLIF(tasks.resumed_from_task_id, ''), excluded.resumed_from_task_id),
            root_task_id = COALESCE(NULLIF(tasks.root_task_id, ''), excluded.root_task_id),
            turn_number = MAX(tasks.turn_number, excluded.turn_number),
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          taskId,
          conversationId || null,
          toolCallId || null,
          workspacePath || null,
          resumedFromTaskId || null,
          rootTaskId || taskId,
          cleanTurn,
          cleanRole,
          cleanModel,
          prompt ?? '',
          hash,
          pHash,
          status,
          createdAt,
          nowMs,
          nowMs,
        )
    })
  }

  bindConversationByTaskId(
    taskId,
    conversationId,
    toolCallId = null,
    workspacePath = null,
  ) {
    if (!taskId || !conversationId) return false
    const nowMs = Date.now()
    return this.tx(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE tasks SET
            conversation_id = CASE WHEN conversation_id IS NULL OR conversation_id = '' THEN ? ELSE conversation_id END,
            tool_call_id = CASE WHEN tool_call_id IS NULL OR tool_call_id = '' THEN ? ELSE tool_call_id END,
            workspace_path = CASE WHEN workspace_path IS NULL OR workspace_path = '' THEN ? ELSE workspace_path END,
            updated_at_ms = ?
          WHERE task_id = ?`,
        )
        .run(conversationId, toolCallId || null, workspacePath || null, nowMs, taskId)
      return changes > 0
    })
  }

  bindConversationByPayload(
    role,
    prompt,
    conversationId,
    toolCallId = null,
    workspacePath = null,
    windowMs = 300000,
  ) {
    if (!role || !prompt || !conversationId) return null
    const hash = payloadHash(role, prompt)
    const nowMs = Date.now()
    const minCreatedMs = nowMs - windowMs
    return this.tx(() => {
      const row = this.db
        .prepare(
          `SELECT task_id FROM tasks
           WHERE (conversation_id IS NULL OR conversation_id = '')
             AND payload_hash = ?
             AND created_at_ms >= ?
           ORDER BY created_at_ms ASC
           LIMIT 1`,
        )
        .get(hash, minCreatedMs)
      if (!row) return null
      this.db
        .prepare(
          `UPDATE tasks SET
            conversation_id = ?,
            tool_call_id = COALESCE(NULLIF(tool_call_id, ''), ?),
            workspace_path = COALESCE(NULLIF(workspace_path, ''), ?),
            updated_at_ms = ?
          WHERE task_id = ?`,
        )
        .run(
          conversationId,
          toolCallId || null,
          workspacePath || null,
          nowMs,
          row.task_id,
        )
      return row.task_id
    })
  }

  bindConversationByPrompt(
    prompt,
    conversationId,
    toolCallId = null,
    workspacePath = null,
    windowMs = 300000,
  ) {
    if (!prompt || !conversationId) return null
    const pHash = promptHash(prompt)
    const nowMs = Date.now()
    const minCreatedMs = nowMs - windowMs
    return this.tx(() => {
      const row = this.db
        .prepare(
          `SELECT task_id FROM tasks
           WHERE (conversation_id IS NULL OR conversation_id = '')
             AND prompt_hash = ?
             AND created_at_ms >= ?
           ORDER BY created_at_ms ASC
           LIMIT 1`,
        )
        .get(pHash, minCreatedMs)
      if (!row) return null
      this.db
        .prepare(
          `UPDATE tasks SET
            conversation_id = ?,
            tool_call_id = COALESCE(NULLIF(tool_call_id, ''), ?),
            workspace_path = COALESCE(NULLIF(workspace_path, ''), ?),
            updated_at_ms = ?
          WHERE task_id = ?`,
        )
        .run(
          conversationId,
          toolCallId || null,
          workspacePath || null,
          nowMs,
          row.task_id,
        )
      return row.task_id
    })
  }

  upsertTaskState(task) {
    if (!task?.taskId) return
    const nowMs = Date.now()
    const createdAtMs = Date.parse(task.createdAt) || nowMs
    const roleVal = task.role ?? ''
    const modelVal = task.model ?? ''
    const cwdVal = typeof task.cwd === 'string' ? task.cwd : null
    const turnVal =
      Number.isInteger(Number(task.turn)) && Number(task.turn) > 0
        ? Number(task.turn)
        : 1
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO tasks(
            task_id, role, model, workspace_path, turn_number, status, created_at, started_at, ended_at,
            result, error, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            role = CASE WHEN excluded.role != '' THEN excluded.role ELSE tasks.role END,
            model = CASE WHEN excluded.model != '' THEN excluded.model ELSE tasks.model END,
            workspace_path = COALESCE(NULLIF(excluded.workspace_path, ''), tasks.workspace_path),
            turn_number = MAX(tasks.turn_number, excluded.turn_number),
            status = excluded.status,
            created_at = excluded.created_at,
            started_at = excluded.started_at,
            ended_at = excluded.ended_at,
            result = excluded.result,
            error = excluded.error,
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          task.taskId,
          roleVal,
          modelVal,
          cwdVal,
          turnVal,
          task.status ?? 'queued',
          task.createdAt ?? new Date().toISOString(),
          task.startedAt ?? null,
          task.endedAt ?? null,
          task.result ?? null,
          task.error ?? null,
          createdAtMs,
          nowMs,
        )
    })
  }

  appendEvents(taskId, events, nextCursor) {
    if (!taskId) return
    const list = Array.isArray(events) ? events : []
    const cursorVal = Number.isFinite(Number(nextCursor)) ? Number(nextCursor) : 0
    const nowMs = Date.now()
    this.tx(() => {
      const insertStmt = this.db.prepare(
        `INSERT OR IGNORE INTO task_events(task_id, seq, at, type, body_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      let maxSeq = cursorVal
      for (const evt of list) {
        const seq = Number(evt?.seq)
        if (!Number.isInteger(seq) || seq < 1) continue
        if (seq > maxSeq) maxSeq = seq
        insertStmt.run(
          taskId,
          seq,
          evt.at ?? null,
          String(evt.type ?? 'event'),
          JSON.stringify(evt),
        )
      }
      this.db
        .prepare(
          `UPDATE tasks
           SET last_cursor = MAX(last_cursor, ?), updated_at_ms = ?
           WHERE task_id = ?`,
        )
        .run(maxSeq, nowMs, taskId)
    })
  }

  markEventsComplete(taskId) {
    if (!taskId) return
    this.tx(() => {
      this.db
        .prepare(
          `UPDATE tasks SET events_complete = 1, updated_at_ms = ? WHERE task_id = ?`,
        )
        .run(Date.now(), taskId)
    })
  }

  getTask(taskId) {
    if (!taskId) return null
    const row = this.db
      .prepare(
        `SELECT t.*,
          (SELECT COUNT(*) FROM task_events e WHERE e.task_id = t.task_id) AS event_count,
          (SELECT COUNT(*) FROM task_events e
           WHERE e.task_id = t.task_id
             AND e.type = 'tool'
             AND json_extract(e.body_json, '$.phase') = 'started') AS tool_count
         FROM tasks t
         WHERE t.task_id = ?`,
      )
      .get(taskId)
    if (!row) return null
    const events = this.db
      .prepare(
        `SELECT body_json FROM task_events WHERE task_id = ? ORDER BY seq ASC`,
      )
      .all(taskId)
      .map((r) => JSON.parse(r.body_json))
    return {
      ...mapTaskSummary(row),
      events,
    }
  }

  listTasks({
    conversationId = '',
    scope = 'session',
    status = '',
    limit = 100,
  } = {}) {
    const safeScope = scope === 'all' ? 'all' : 'session'
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100))
    if (safeScope === 'session' && !conversationId) {
      return []
    }
    const where = []
    const params = []
    if (safeScope === 'session') {
      where.push('t.conversation_id = ?')
      params.push(conversationId)
    }
    if (status) {
      where.push('t.status = ?')
      params.push(status)
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(safeLimit)
    const rows = this.db
      .prepare(
        `SELECT t.*,
          (SELECT COUNT(*) FROM task_events e WHERE e.task_id = t.task_id) AS event_count,
          (SELECT COUNT(*) FROM task_events e
           WHERE e.task_id = t.task_id
             AND e.type = 'tool'
             AND json_extract(e.body_json, '$.phase') = 'started') AS tool_count
         FROM tasks t
         ${whereClause}
         ORDER BY t.created_at_ms DESC
         LIMIT ?`,
      )
      .all(...params)
    return rows.map(mapTaskSummary)
  }

  getCounts(conversationId = '') {
    const allRow = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active
         FROM tasks`,
      )
      .get()
    let session = 0
    let sessionActive = 0
    if (conversationId) {
      const sRow = this.db
        .prepare(
          `SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active
           FROM tasks
           WHERE conversation_id = ?`,
        )
        .get(conversationId)
      session = Number(sRow?.total) || 0
      sessionActive = Number(sRow?.active) || 0
    }
    return {
      session,
      sessionActive,
      all: Number(allRow?.total) || 0,
      active: Number(allRow?.active) || 0,
    }
  }

  getTasksNeedingSync({
    conversationId = '',
    scope = 'session',
    limit = 20,
  } = {}) {
    const safeScope = scope === 'all' ? 'all' : 'session'
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20))
    if (safeScope === 'session' && !conversationId) {
      return []
    }
    const where = ["(status IN ('queued', 'running') OR events_complete = 0)"]
    const params = []
    if (safeScope === 'session') {
      where.push('conversation_id = ?')
      params.push(conversationId)
    }
    params.push(safeLimit)
    return this.db
      .prepare(
        `SELECT task_id, status, last_cursor, events_complete
         FROM tasks
         WHERE ${where.join(' AND ')}
         ORDER BY created_at_ms DESC
         LIMIT ?`,
      )
      .all(...params)
      .map((r) => ({
        taskId: r.task_id,
        status: r.status,
        lastCursor: Number(r.last_cursor) || 0,
        eventsComplete: Boolean(r.events_complete),
      }))
  }

  close() {
    this.db.close()
  }
}
