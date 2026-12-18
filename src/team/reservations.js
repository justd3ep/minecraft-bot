'use strict';

const crypto = require('crypto');
const { canonical, digest, fault, validId, PROTOCOL_VERSION, LEASE_MS, STOP_MARGIN_MS } = require('./protocol');

const cellKey = (cell) => `${cell.x},${cell.y},${cell.z}`;
const identifier = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
function cell(value) {
  if (!value || !['x', 'y', 'z'].every((key) => Number.isSafeInteger(value[key]) && Math.abs(value[key]) <= 30000000)) throw fault(400, 'INVALID_CELL', 'Cell coordinates must be bounded integers.');
  return { x: value.x, y: value.y, z: value.z };
}

function normalizeBatch(input) {
  if (!Array.isArray(input.operations) || input.operations.length < 1 || input.operations.length > 128) throw fault(400, 'INVALID_BATCH', 'A safety batch needs 1-128 exact operations.');
  const occupied = new Set();
  const operations = input.operations.map((operation) => {
    const target = cell(operation);
    if (!['clear', 'place', 'interact', 'observe'].includes(operation.op) || occupied.has(cellKey(target))) throw fault(400, 'INVALID_OPERATION', 'Operations must have unique targets and supported action types.');
    occupied.add(cellKey(target));
    const result = { ...target, op: operation.op };
    if (operation.op === 'clear' && operation.expectedBlock != null) {
      if (!/^[a-z][a-z0-9_]{0,80}$/.test(operation.expectedBlock)) throw fault(400, 'INVALID_BLOCK', 'Owned support identity is invalid.');
      result.expectedBlock = operation.expectedBlock;
    }
    if (operation.op !== 'clear' && (operation.op !== 'observe' || operation.block)) {
      if (typeof operation.block !== 'string' || !/^[a-z][a-z0-9_]{0,80}$/.test(operation.block)) throw fault(400, 'INVALID_BLOCK', 'Specify a canonical block name.');
      result.block = operation.block;
      const properties = operation.properties || {};
      if (typeof properties !== 'object' || Array.isArray(properties) || Object.keys(properties).length > 16 || !Object.entries(properties).every(([key, value]) => /^[a-z_]{1,40}$/.test(key) && typeof value === 'string' && /^[a-z0-9_-]{1,40}$/.test(value))) throw fault(400, 'INVALID_PROPERTIES', 'Block properties must be bounded string values.');
      result.properties = properties;
      if (operation.item != null) {
        if (!/^[a-z][a-z0-9_]{0,80}$/.test(operation.item)) throw fault(400, 'INVALID_ITEM', 'Item name is invalid.');
        result.item = operation.item;
      }
      if (operation.skipPlacement === true) result.skipPlacement = true;
      if (operation.allowCorrection === true) result.allowCorrection = true;
    }
    return result;
  });
  if (input.reserveCells != null && (!Array.isArray(input.reserveCells) || input.reserveCells.length > 256)) throw fault(400, 'INVALID_BATCH', 'Reserve at most 256 additional support/access cells.');
  const cells = new Map(operations.map((operation) => [cellKey(operation), cell(operation)]));
  for (const value of input.reserveCells || []) { const target = cell(value); cells.set(cellKey(target), target); }
  const result = { operations, cells: [...cells.values()] };
  if (Buffer.byteLength(canonical(result)) > 12000) throw fault(400, 'INVALID_BATCH', 'Safety batch exceeds its encoded byte limit.');
  return result;
}

class ReservationStore {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_projects (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
        mode TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_batches (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id),
        revision INTEGER NOT NULL, generation INTEGER NOT NULL, plan TEXT NOT NULL, plan_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_reservations (
        id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES team_batches(id),
        worker_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES worker_sessions(id), request_id TEXT NOT NULL,
        epoch TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
        issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, reason TEXT, stopped_at INTEGER,
        UNIQUE(session_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS team_reserved_cells (
        cell TEXT PRIMARY KEY, reservation_id TEXT NOT NULL REFERENCES team_reservations(id)
      );
      CREATE TABLE IF NOT EXISTS team_protected_regions (
        id TEXT PRIMARY KEY, owner_project_id TEXT, bounds TEXT NOT NULL
      );
    `);
    if (!this.db.pragma('table_info(team_reservations)').some((column) => column.name === 'connection_id')) this.db.exec('ALTER TABLE team_reservations ADD COLUMN connection_id TEXT');
    let saved = this.db.prepare("SELECT value FROM metadata WHERE key = 'reservation_signing_key'").get()?.value;
    if (!saved) {
      const { privateKey } = crypto.generateKeyPairSync('ed25519');
      saved = privateKey.export({ type: 'pkcs8', format: 'pem' });
      this.db.prepare("INSERT INTO metadata VALUES ('reservation_signing_key', ?)").run(saved);
    }
    this.privateKey = crypto.createPrivateKey(saved);
    this.publicKey = crypto.createPublicKey(this.privateKey).export({ type: 'spki', format: 'pem' });
  }

  quarantine(where, values, reason) {
    const affected = this.db.prepare(`SELECT * FROM team_reservations WHERE state = 'leased' AND (${where})`).all(...values);
    const result = this.db.prepare(`UPDATE team_reservations SET state = 'quarantined', reason = ? WHERE state = 'leased' AND (${where})`).run(reason, ...values);
    if (result.changes) {
      this.store.recovery?.noteQuarantine(affected, reason);
      this.store.scheduler?.onQuarantine(reason, affected.map((row) => row.batch_id));
    }
  }

  expire() {
    this.quarantine("expires_at <= ? OR session_id IN (SELECT id FROM worker_sessions WHERE state != 'registered')", [this.store.now()], 'lease/session expired');
  }

  project(id) {
    const project = this.db.prepare('SELECT * FROM team_projects WHERE id = ?').get(id);
    if (!project) throw fault(404, 'UNKNOWN_PROJECT', 'Safety project was not authorized by the boss.');
    return project;
  }

  createProject(input) {
    if (!identifier(input?.projectId) || !['creative', 'survival'].includes(input.gameMode)) throw fault(400, 'INVALID_PROJECT', 'Specify a project ID and creative/survival mode.');
    const existing = this.db.prepare('SELECT * FROM team_projects WHERE id = ?').get(input.projectId);
    if (existing) {
      if (existing.mode !== input.gameMode) throw fault(409, 'PROJECT_CONFLICT', 'Project already exists in a different mode.');
      return existing;
    }
    this.db.prepare("INSERT INTO team_projects VALUES (?, 1, 1, ?, 'active')").run(input.projectId, input.gameMode);
    return this.project(input.projectId);
  }

  createBatch(input) {
    if (!identifier(input?.projectId) || !identifier(input.batchId)) throw fault(400, 'INVALID_BATCH', 'Specify project and batch IDs.');
    const project = this.project(input.projectId);
    if (project.state !== 'active' || input.revision !== project.revision || input.generation !== project.generation) throw fault(409, 'STALE_PROJECT', 'Project revision/generation is not current.');
    const plan = normalizeBatch(input);
    const encoded = canonical(plan);
    const existing = this.db.prepare('SELECT * FROM team_batches WHERE id = ?').get(input.batchId);
    if (existing) {
      if (existing.project_id !== project.id || existing.revision !== project.revision || existing.generation !== project.generation || existing.plan !== encoded) throw fault(409, 'BATCH_CONFLICT', 'Batch identity refers to a different immutable plan.');
      return { batchId: existing.id, planHash: existing.plan_hash };
    }
    this.db.prepare('INSERT INTO team_batches VALUES (?, ?, ?, ?, ?, ?)').run(input.batchId, project.id, project.revision, project.generation, encoded, digest(encoded));
    return { batchId: input.batchId, planHash: digest(encoded) };
  }

  assertUnprotected(cells, projectId) {
    const regions = this.db.prepare('SELECT * FROM team_protected_regions').all();
    for (const region of regions) {
      if (region.owner_project_id === projectId) continue;
      const b = JSON.parse(region.bounds);
      if (cells.some((c) => c.x >= b.minX && c.x <= b.maxX && c.y >= b.minY && c.y <= b.maxY && c.z >= b.minZ && c.z <= b.maxZ)) throw fault(409, 'PROTECTED_REGION', 'Assignment overlaps shared or foreign project protection.');
    }
  }

  protect(input) {
    if (!identifier(input?.regionId) || (input.ownerProjectId != null && !identifier(input.ownerProjectId))) throw fault(400, 'INVALID_PROTECTION', 'Protection identity is invalid.');
    const bounds = input.bounds;
    const low = cell({ x: bounds?.minX, y: bounds?.minY, z: bounds?.minZ });
    const high = cell({ x: bounds?.maxX, y: bounds?.maxY, z: bounds?.maxZ });
    if (low.x > high.x || low.y > high.y || low.z > high.z) throw fault(400, 'INVALID_PROTECTION', 'Protection bounds are reversed.');
    if (input.ownerProjectId != null) this.project(input.ownerProjectId);
    return this.db.transaction(() => {
      const encoded = canonical({ minX: low.x, minY: low.y, minZ: low.z, maxX: high.x, maxY: high.y, maxZ: high.z });
      const existing = this.db.prepare('SELECT * FROM team_protected_regions WHERE id = ?').get(input.regionId);
      if (existing && (existing.bounds !== encoded || existing.owner_project_id !== (input.ownerProjectId || null))) throw fault(409, 'PROTECTION_CONFLICT', 'A protection record cannot be silently moved or reassigned.');
      this.db.prepare('INSERT OR IGNORE INTO team_protected_regions VALUES (?, ?, ?)').run(input.regionId, input.ownerProjectId || null, encoded);
      for (const row of this.db.prepare("SELECT r.id, b.project_id, b.plan FROM team_reservations r JOIN team_batches b ON b.id = r.batch_id WHERE r.state = 'leased'").all()) {
        try { this.assertUnprotected(JSON.parse(row.plan).cells, row.project_id); }
        catch { this.quarantine('id = ?', [row.id], 'shared protection changed'); }
      }
      return { regionId: input.regionId };
    })();
  }

  claim(input, secret) {
    const session = this.store.session(input, secret);
    this.store.recovery?.assertWorkerActive(input.workerId);
    if (!identifier(input.batchId) || !validId(input.requestId)) throw fault(400, 'INVALID_CLAIM', 'Specify an authorized batch and unique request ID.');
    return this.db.transaction(() => {
      this.expire();
      const prior = this.db.prepare('SELECT * FROM team_reservations WHERE session_id = ? AND request_id = ?').get(input.sessionId, input.requestId);
      if (prior) {
        if (prior.batch_id !== input.batchId || prior.state !== 'leased') throw fault(409, 'STALE_CLAIM', 'Claim is quarantined or belongs to another batch.');
        return this.snapshot(prior);
      }
      const batch = this.db.prepare('SELECT * FROM team_batches WHERE id = ?').get(input.batchId);
      if (!batch) throw fault(404, 'UNKNOWN_BATCH', 'Worker cannot choose or widen its own targets.');
      const project = this.project(batch.project_id);
      this.store.scheduler?.assertClaimable(batch, input);
      if (project.state !== 'active' || batch.revision !== project.revision || batch.generation !== project.generation) throw fault(409, 'STALE_PROJECT', 'Batch belongs to a cancelled or replaced revision.');
      if (this.db.prepare("SELECT id FROM team_reservations WHERE worker_id = ? AND state IN ('leased', 'quarantined')").get(input.workerId)) throw fault(409, 'WORKER_BUSY', 'Worker already owns active or uncertain work.');
      const active = this.db.prepare("SELECT count(DISTINCT worker_id) n FROM team_reservations WHERE state IN ('leased', 'quarantined')").get().n;
      if (active >= this.store.maxActiveWorkers) throw fault(409, 'TEAM_CAPACITY', 'Active or uncertain assignments occupy team capacity.');
      const plan = JSON.parse(batch.plan);
      this.assertUnprotected(plan.cells, project.id);
      const conflict = this.db.prepare('SELECT reservation_id FROM team_reserved_cells WHERE cell = ?');
      if (plan.cells.some((target) => conflict.get(cellKey(target)))) throw fault(409, 'RESERVATION_CONFLICT', 'Target, support, or access cells are already reserved or quarantined.');
      const id = crypto.randomUUID();
      const now = this.store.now();
      const expiresAt = Math.min(now + LEASE_MS, session.expires_at);
      if (expiresAt - now <= STOP_MARGIN_MS) throw fault(409, 'SESSION_NEEDS_HEARTBEAT', 'Refresh the session heartbeat before claiming work.');
      const live = this.db.prepare('SELECT report FROM team_live_workers WHERE session_id = ?').get(input.sessionId);
      const connectionId = live ? JSON.parse(live.report).connectionId : null;
      this.db.prepare("INSERT INTO team_reservations (id, batch_id, worker_id, session_id, request_id, epoch, version, state, issued_at, expires_at, reason, stopped_at, connection_id) VALUES (?, ?, ?, ?, ?, ?, 1, 'leased', ?, ?, NULL, NULL, ?)").run(id, batch.id, input.workerId, input.sessionId, input.requestId, crypto.randomUUID(), now, expiresAt, connectionId);
      const insert = this.db.prepare('INSERT INTO team_reserved_cells VALUES (?, ?)');
      for (const target of plan.cells) insert.run(cellKey(target), id);
      return this.snapshot(this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(id));
    })();
  }

  owned(input, secret, { allowExpired = false } = {}) {
    if (!allowExpired) this.store.session(input, secret);
    else {
      const session = this.db.prepare('SELECT * FROM worker_sessions WHERE id = ?').get(input?.sessionId);
      if (!session || session.worker_id !== input.workerId || session.credential_hash !== digest(secret || '') || input.bossId !== this.store.bossId || input.teamId !== this.store.teamId) throw fault(403, 'INVALID_SESSION', 'Session credentials do not match.');
    }
    if (!validId(input.assignmentId)) throw fault(400, 'INVALID_ASSIGNMENT', 'Assignment ID is invalid.');
    this.expire();
    const row = this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(input.assignmentId);
    if (!row || row.worker_id !== input.workerId || row.session_id !== input.sessionId || row.epoch !== input.epoch) throw fault(403, 'FOREIGN_ASSIGNMENT', 'Assignment/session/reservation epoch does not match.');
    return row;
  }

  renew(input, secret) {
    const row = this.owned(input, secret);
    if (row.state !== 'leased') throw fault(409, 'LEASE_REVOKED', 'Expired or revoked work remains quarantined.');
    const now = this.store.now();
    const session = this.db.prepare('SELECT expires_at FROM worker_sessions WHERE id = ?').get(input.sessionId);
    const expiresAt = Math.min(now + LEASE_MS, session.expires_at);
    if (expiresAt - now <= STOP_MARGIN_MS) throw fault(409, 'SESSION_NEEDS_HEARTBEAT', 'Refresh the session heartbeat before renewing work.');
    this.db.prepare('UPDATE team_reservations SET expires_at = ?, issued_at = ?, version = version + 1 WHERE id = ?').run(expiresAt, now, row.id);
    return this.snapshot(this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(row.id));
  }

  snapshot(row) {
    const batch = this.db.prepare('SELECT * FROM team_batches WHERE id = ?').get(row.batch_id);
    const project = this.project(batch.project_id);
    const payload = { protocolVersion: PROTOCOL_VERSION, bossId: this.store.bossId, teamId: this.store.teamId, world: this.store.world,
      projectId: project.id, revision: batch.revision, generation: batch.generation, gameMode: project.mode,
      assignmentId: row.id, batchId: batch.id, workerId: row.worker_id, sessionId: row.session_id,
      epoch: row.epoch, version: row.version, issuedAt: row.issued_at, serverNow: this.store.now(), expiresAt: row.expires_at,
      plan: JSON.parse(batch.plan), planHash: batch.plan_hash };
    const job = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_jobs'").get()
      ? this.db.prepare('SELECT kind FROM team_jobs WHERE batch_id = ?').get(batch.id) : null;
    if (job) payload.kind = job.kind;
    if (job) {
      payload.connectionId = row.connection_id;
    }
    this.store.recovery?.decorateSnapshot(payload, row);
    return { payload, signature: crypto.sign(null, Buffer.from(canonical(payload)), this.privateKey).toString('base64') };
  }

  changeProject(input) {
    const project = this.project(input?.projectId);
    if (input.revision !== project.revision || input.generation !== project.generation || !['cancel', 'revise'].includes(input.action)) throw fault(409, 'STALE_PROJECT', 'Specify the current revision/generation and cancel/revise action.');
    if (!['creative', 'survival'].includes(input.gameMode || project.mode)) throw fault(400, 'INVALID_MODE', 'Project mode is invalid.');
    return this.db.transaction(() => {
      this.quarantine('batch_id IN (SELECT id FROM team_batches WHERE project_id = ?)', [project.id], 'project cancelled/revised');
      this.db.prepare('UPDATE team_projects SET revision = revision + ?, generation = generation + 1, state = ?, mode = ? WHERE id = ?').run(input.action === 'revise' ? 1 : 0, input.action === 'cancel' ? 'cancelled' : 'active', input.gameMode || project.mode, project.id);
      this.store.scheduler?.projectChanged(project.id, input.action);
      return this.project(project.id);
    })();
  }

  revoke(input) {
    if (!validId(input?.assignmentId)) throw fault(400, 'INVALID_ASSIGNMENT', 'Assignment ID is invalid.');
    this.quarantine('id = ?', [input.assignmentId], 'boss revoked assignment');
    return { state: this.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(input.assignmentId)?.state || 'unknown' };
  }

  stopped(input, secret) {
    const row = this.owned(input, secret, { allowExpired: true });
    if (row.state === 'complete') return { state: 'complete', releaseReady: true };
    this.quarantine('id = ?', [row.id], 'worker stopped assignment');
    if (input.drained === true) this.db.prepare('UPDATE team_reservations SET stopped_at = COALESCE(stopped_at, ?) WHERE id = ?').run(this.store.now(), row.id);
    // An acknowledgement is not live verification. Never release held cells here.
    return { state: 'quarantined', releaseReady: false, requiresLiveVerification: true };
  }

  notices(sessionId) {
    this.expire();
    return this.db.prepare("SELECT id AS assignmentId, epoch, reason FROM team_reservations WHERE session_id = ? AND state = 'quarantined'").all(sessionId);
  }

  status() {
    this.expire();
    return { projects: this.db.prepare('SELECT * FROM team_projects').all(),
      reservations: this.db.prepare('SELECT id AS assignmentId, batch_id AS batchId, worker_id AS workerId, state, reason, expires_at AS expiresAt, stopped_at AS stoppedAt FROM team_reservations').all(),
      protectedRegions: this.db.prepare('SELECT id AS regionId, owner_project_id AS ownerProjectId, bounds FROM team_protected_regions').all().map((row) => ({ ...row, bounds: JSON.parse(row.bounds) })) };
  }
}

module.exports = { ReservationStore, normalizeBatch, cellKey };
