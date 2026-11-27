import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

export class PublicError extends Error {}
export const digest = (id) => createHash('sha256').update(id).digest('hex')
const now = () => new Date().toISOString()

// One connection owns the entire service lifetime. The OS releases its exclusive
// SQLite lock on process death; a second host must never recover a live host's rows.
export class TaskStore {
  constructor(file) {
    this.db = new DatabaseSync(file)
    try {
      this.db.exec(`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS tasks (
          key TEXT PRIMARY KEY, role TEXT NOT NULL, status TEXT NOT NULL,
          createdAt TEXT NOT NULL, startedAt TEXT, endedAt TEXT, result TEXT, error TEXT);
        CREATE TABLE IF NOT EXISTS events (
          key TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(key,seq)) WITHOUT ROWID;
        COMMIT;`)
      this.tx(() => {
        // Records from 1.0 predate route snapshots; keep their model NULL.
        const cols = new Set(
          this.db
            .prepare('PRAGMA table_info(tasks)')
            .all()
            .map((c) => c.name),
        )
        if (!cols.has('model')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN model TEXT')
        }
        if (!cols.has('cwd')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN cwd TEXT')
        }
        if (!cols.has('session_id')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN session_id TEXT')
        }
        if (!cols.has('session_ready')) {
          this.db.exec(
            'ALTER TABLE tasks ADD COLUMN session_ready INTEGER NOT NULL DEFAULT 0',
          )
        }
        if (!cols.has('turn')) {
          this.db.exec(
            'ALTER TABLE tasks ADD COLUMN turn INTEGER NOT NULL DEFAULT 1',
          )
        }
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id)',
        )
        const error = 'DSH service interrupted before task completion'
        for (const { key } of this.db
          .prepare("SELECT key FROM tasks WHERE status IN ('queued','running')")
          .all()) {
          this.endRow(key, 'failed', null, error)
        }
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  tx(fn) {
    this.db.exec('BEGIN')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  add(key, role, model, cwd = null, sessionId = null) {
    let turn = 1
    this.tx(() => {
      if (sessionId) {
        const row = this.db
          .prepare(
            'SELECT COALESCE(MAX(turn), 0) + 1 AS nextTurn FROM tasks WHERE session_id=?',
          )
          .get(sessionId)
        turn = Number(row?.nextTurn) || 1
      }
      this.db
        .prepare(
          "INSERT INTO tasks(key,role,model,cwd,session_id,session_ready,turn,status,createdAt) VALUES(?,?,?,?,?,0,?,'queued',?)",
        )
        .run(key, role ?? '', model, cwd, sessionId, turn, now())
      this.event(key, { type: 'status', status: 'queued' })
    })
    return turn
  }
  isSessionReady(sessionId) {
    if (!sessionId) return false
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM tasks WHERE session_id=? AND session_ready=1 LIMIT 1',
        )
        .get(sessionId),
    )
  }
  markSessionReady(key) {
    this.tx(() => {
      this.db.prepare('UPDATE tasks SET session_ready=1 WHERE key=?').run(key)
    })
  }
  getForResume(taskId) {
    const row = this.db
      .prepare(
        "SELECT key, NULLIF(role,'') AS role, model, cwd, session_id AS sessionId, status, turn FROM tasks WHERE key=?",
      )
      .get(digest(taskId))
    if (!row) throw new PublicError('Task not found')
    if (!row.sessionId) {
      throw new PublicError('Task does not have a resumable session')
    }
    return row
  }
  start(key) {
    this.tx(() => {
      this.db
        .prepare(
          "UPDATE tasks SET status='running', startedAt=? WHERE key=? AND status='queued'",
        )
        .run(now(), key)
      this.event(key, { type: 'status', status: 'running' })
    })
  }
  endRow(key, status, result, error) {
    const { changes } = this.db
      .prepare(
        "UPDATE tasks SET status=?, endedAt=?, result=?, error=? WHERE key=? AND status IN ('queued','running')",
      )
      .run(status, now(), result, error, key)
    if (changes)
      this.event(
        key,
        error
          ? { type: 'error', status, message: error }
          : { type: 'status', status },
      )
  }
  end(key, status, result = null, error = null) {
    this.tx(() => this.endRow(key, status, result, error))
  }
  event(key, body) {
    this.db
      .prepare(
        'INSERT INTO events(key,seq,body) SELECT ?,COALESCE(MAX(seq),0)+1,? FROM events WHERE key=?',
      )
      .run(key, JSON.stringify({ at: now(), ...body }), key)
  }
  get(taskId) {
    const row = this.db
      .prepare(
        "SELECT NULLIF(role,'') AS role,model,cwd,turn,status,createdAt,startedAt,endedAt,result,error FROM tasks WHERE key=?",
      )
      .get(digest(taskId))
    if (!row) throw new PublicError('Task not found')
    const { result, error, cwd, ...fields } = row
    return {
      taskId,
      ...fields,
      ...(cwd === null ? {} : { cwd }),
      ...(result === null ? {} : { result }),
      ...(error === null ? {} : { error }),
    }
  }
  page(taskId, cursor, limit) {
    const key = digest(taskId)
    if (!this.db.prepare('SELECT 1 FROM tasks WHERE key=?').get(key))
      throw new PublicError('Task not found')
    const rows = this.db
      .prepare(
        'SELECT seq,body FROM events WHERE key=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .all(key, cursor, limit)
    return {
      events: rows.map(({ seq, body }) => ({ seq, ...JSON.parse(body) })),
      nextCursor: rows.at(-1)?.seq ?? cursor,
    }
  }
  lastEvent(taskId) {
    const key = digest(taskId)
    const row = this.db
      .prepare(
        'SELECT seq,body FROM events WHERE key=? ORDER BY seq DESC LIMIT 1',
      )
      .get(key)
    return row ? { seq: row.seq, ...JSON.parse(row.body) } : null
  }
  close() {
    this.db.close()
  }
}
