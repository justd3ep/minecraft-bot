'use strict';

const crypto = require('crypto');
const { PROTOCOL_VERSION, TEAM_STAGE, SESSION_TTL_MS, digest, fault, validId, validSecret } = require('./protocol');
const { ReservationStore } = require('./reservations');
const { TeamScheduler } = require('./scheduler');
const { TeamRecovery } = require('./recovery');

class TeamStore {
  constructor(file, { teamId, world, fingerprint, now = Date.now, maxActiveWorkers = 4, executionEnabled = false }) {
    const Database = require('better-sqlite3');
    this.db = new Database(file);
    this.teamId = teamId;
    this.world = world;
    this.fingerprint = fingerprint;
    this.now = now;
    this.maxActiveWorkers = maxActiveWorkers;
    this.executionEnabled = executionEnabled;
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workers (
          id TEXT PRIMARY KEY, credential_hash TEXT NOT NULL,
          username TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS worker_sessions (
          id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES workers(id),
          credential_hash TEXT NOT NULL, state TEXT NOT NULL,
          started_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL
        );
      `);
      const metadata = (key) => this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key)?.value;
      const savedScope = metadata('scope');
      const scope = JSON.stringify({ teamId, world });
      if (savedScope && savedScope !== scope) throw new Error('Boss store belongs to a different team/server/world. Do not reuse it for a replacement world.');
      const insert = this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?, ?)');
      insert.run('scope', scope);
      insert.run('bossId', crypto.randomUUID());
      this.bossId = metadata('bossId');
      const savedCapacity = Number(metadata('team_capacity'));
      if (Number.isInteger(savedCapacity) && savedCapacity >= 1 && savedCapacity <= 256) this.maxActiveWorkers = savedCapacity;
      this.reservations = new ReservationStore(this);
      this.scheduler = new TeamScheduler(this);
      this.recovery = new TeamRecovery(this);
      // No old session is authoritative after a boss restart.
      this.db.prepare("UPDATE worker_sessions SET state = 'invalidated' WHERE state = 'registered'").run();
      this.reservations.expire();
    } catch (error) { this.db.close(); throw error; }
  }

  expire() {
    this.db.prepare("UPDATE worker_sessions SET state = 'offline' WHERE state = 'registered' AND expires_at <= ?").run(this.now());
    this.reservations.expire();
  }

  register(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fault(400, 'INVALID_REQUEST', 'Registration must be an object.');
    if (input.protocolVersion !== PROTOCOL_VERSION || input.fingerprint !== this.fingerprint) throw fault(409, 'INCOMPATIBLE_BUILD', 'Worker software/protocol differs from the boss. Update the worker code.');
    if (input.teamId !== this.teamId) throw fault(409, 'WRONG_TEAM', 'Worker belongs to another team.');
    if (input.bossId && input.bossId !== this.bossId) throw fault(409, 'BOSS_CHANGED', 'Boss identity differs from the enrolled authority.');
    if (!validId(input.workerId) || !validId(input.sessionId) || !validSecret(input.workerSecret) || !validSecret(input.sessionSecret)) throw fault(400, 'INVALID_IDENTITY', 'Worker/session identity or credentials are invalid.');
    const expected = input.expectedWorld;
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw fault(400, 'INVALID_WORLD', 'Expected world scope is required.');
    for (const key of ['host', 'port', 'dimension', 'epoch', 'version']) {
      if (expected[key] !== undefined && expected[key] !== false && expected[key] !== this.world[key]) throw fault(409, 'WRONG_WORLD', `Worker ${key} differs from the team world.`);
    }
    if (expected.dimension !== this.world.dimension || expected.epoch !== this.world.epoch) throw fault(409, 'WRONG_WORLD', 'Dimension and world epoch must match.');
    const requested = input.requestedUsername;
    if (requested != null && (typeof requested !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(requested))) throw fault(400, 'INVALID_USERNAME', 'Minecraft username must contain 1-16 letters, numbers, or underscores.');
    return this.db.transaction(() => {
      this.expire();
      let worker = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(input.workerId);
      if (worker && worker.credential_hash !== digest(input.workerSecret)) throw fault(403, 'WORKER_CREDENTIAL', 'Worker identity credential does not match.');
      if (worker && requested && worker.username.toLowerCase() !== requested.toLowerCase()) throw fault(409, 'USERNAME_CHANGED', 'An enrolled worker cannot silently change its reserved name.');
      const existing = this.db.prepare('SELECT * FROM worker_sessions WHERE id = ?').get(input.sessionId);
      if (existing && (existing.worker_id !== input.workerId || existing.credential_hash !== digest(input.sessionSecret))) throw fault(409, 'SESSION_CONFLICT', 'Session identity is already in use.');
      if (existing && existing.state === 'stopped') throw fault(409, 'SESSION_STOPPED', 'A stopped process must start a new session.');
      if (existing && ['invalidated', 'retired'].includes(existing.state)) throw fault(409, 'SESSION_ROTATION_REQUIRED', 'A retired connection or boss restart requires a fresh worker session identity.');
      const active = this.db.prepare("SELECT id FROM worker_sessions WHERE worker_id = ? AND state = 'registered'").get(input.workerId);
      if (active && active.id !== input.sessionId) throw fault(409, 'DUPLICATE_WORKER', 'This worker already has a live session.');
      if (!worker) {
        let username = requested;
        if (!username) {
          let next = this.db.prepare('SELECT count(*) n FROM workers').get().n + 1;
          do { username = `build_w${String(next++).padStart(5, '0')}`; }
          while (this.db.prepare('SELECT id FROM workers WHERE username = ? COLLATE NOCASE').get(username));
        }
        if (this.db.prepare('SELECT id FROM workers WHERE username = ? COLLATE NOCASE').get(username)) throw fault(409, 'USERNAME_TAKEN', 'That Minecraft username is already reserved.');
        this.db.prepare('INSERT INTO workers VALUES (?, ?, ?, ?)').run(input.workerId, digest(input.workerSecret), username, this.now());
        worker = { username };
      }
      const now = this.now();
      this.db.prepare(`INSERT INTO worker_sessions VALUES (?, ?, ?, 'registered', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state = 'registered', last_seen = excluded.last_seen, expires_at = excluded.expires_at`)
        .run(input.sessionId, input.workerId, digest(input.sessionSecret), now, now, now + SESSION_TTL_MS);
      return { protocolVersion: PROTOCOL_VERSION, bossId: this.bossId, teamId: this.teamId, world: this.world,
        workerId: input.workerId, sessionId: input.sessionId, username: worker.username,
        authorityKey: this.reservations.publicKey,
        controlMode: this.recovery.workerMode(input.workerId),
        state: 'registered', minecraftConnected: false, executionEnabled: this.executionEnabled, stage: TEAM_STAGE };
    })();
  }

  session(input, secret) {
    if (!input || !validId(input.sessionId) || !validId(input.workerId) || input.bossId !== this.bossId || input.teamId !== this.teamId || !validSecret(secret)) throw fault(403, 'INVALID_SESSION', 'Session identity is invalid.');
    this.expire();
    const session = this.db.prepare('SELECT * FROM worker_sessions WHERE id = ?').get(input.sessionId);
    if (!session || session.worker_id !== input.workerId || session.credential_hash !== digest(secret)) throw fault(403, 'INVALID_SESSION', 'Session credential does not match.');
    if (session.state !== 'registered') throw fault(409, 'SESSION_EXPIRED', 'Session expired or was invalidated; register again before continuing.');
    return session;
  }

  heartbeat(input, secret) {
    this.session(input, secret);
    const now = this.now();
    this.db.prepare('UPDATE worker_sessions SET last_seen = ?, expires_at = ? WHERE id = ?').run(now, now + SESSION_TTL_MS, input.sessionId);
    return { state: 'registered', executionEnabled: this.executionEnabled, minecraftConnected: false, stage: TEAM_STAGE,
      controlMode: this.recovery.workerMode(input.workerId),
      revocations: this.reservations.notices(input.sessionId) };
  }

  stop(input, secret) {
    // Stop is idempotent, including after expiration.
    const session = this.db.prepare('SELECT * FROM worker_sessions WHERE id = ?').get(input?.sessionId);
    if (!session || session.worker_id !== input.workerId || input.bossId !== this.bossId || input.teamId !== this.teamId || !validSecret(secret) || session.credential_hash !== digest(secret)) throw fault(403, 'INVALID_SESSION', 'Session credential does not match.');
    this.db.prepare("UPDATE worker_sessions SET state = 'stopped' WHERE id = ?").run(input.sessionId);
    this.reservations.expire();
    return { state: 'stopped' };
  }

  status() {
    this.expire();
    return { stage: TEAM_STAGE, bossId: this.bossId, teamId: this.teamId, world: this.world, executionEnabled: this.executionEnabled,
      designs: this.scheduler.status(),
      objectives: this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_objective_events'").get()
        ? this.db.prepare('SELECT * FROM team_objective_events ORDER BY created_at DESC LIMIT 10').all().map((entry) => ({ ...entry, result: entry.result ? JSON.parse(entry.result) : null })) : [],
      maxActiveWorkers: this.maxActiveWorkers, safety: this.reservations.status(),
      recovery: this.recovery.status(),
      workers: this.db.prepare(`SELECT w.id AS workerId, w.username, s.id AS sessionId, s.state, s.last_seen AS lastSeen
        FROM workers w LEFT JOIN worker_sessions s ON s.id = (
          SELECT id FROM worker_sessions WHERE worker_id = w.id ORDER BY started_at DESC, rowid DESC LIMIT 1
        ) ORDER BY w.created_at, w.id`).all() };
  }

  close() { this.db.close(); }
}

module.exports = { TeamStore };
