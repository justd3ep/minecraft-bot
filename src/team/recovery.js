'use strict';

const crypto = require('crypto');
const { canonical, digest, fault, validId, validSecret, LEASE_MS, RECOVERY_SETTLE_MS } = require('./protocol');
const { cellKey } = require('./reservations');
const { AIR, matches, pairPosition } = require('./placement-policy');

class TeamRecovery {
  constructor(store) {
    this.store = store; this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_connections (
        id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, session_id TEXT NOT NULL,
        state TEXT NOT NULL, ended_at INTEGER, proof TEXT
      );
      CREATE TABLE IF NOT EXISTS team_retirement_events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content_hash TEXT NOT NULL, response TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_recovery_cases (
        id TEXT PRIMARY KEY, source_id TEXT NOT NULL UNIQUE REFERENCES team_reservations(id),
        project_id TEXT NOT NULL, phase TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, retries INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS team_recovery_audits (
        batch_id TEXT PRIMARY KEY REFERENCES team_jobs(batch_id), case_id TEXT NOT NULL REFERENCES team_recovery_cases(id)
      );
      CREATE TABLE IF NOT EXISTS team_worker_controls (worker_id TEXT PRIMARY KEY REFERENCES workers(id), mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_recovery_resumes (project_id TEXT PRIMARY KEY, phase TEXT NOT NULL, pending INTEGER NOT NULL);
    `);
    for (const row of this.db.prepare('SELECT session_id, report FROM team_live_workers').all()) {
      const report = JSON.parse(row.report);
      const session = this.db.prepare('SELECT worker_id FROM worker_sessions WHERE id = ?').get(row.session_id);
      if (!session || !validId(report.connectionId)) continue;
      this.db.prepare("INSERT OR IGNORE INTO team_connections VALUES (?, ?, ?, 'live', NULL, NULL)").run(report.connectionId, session.worker_id, row.session_id);
      this.db.prepare('UPDATE team_reservations SET connection_id = ? WHERE session_id = ? AND connection_id IS NULL').run(report.connectionId, row.session_id);
    }
    this.noteQuarantine(this.db.prepare("SELECT * FROM team_reservations WHERE state = 'quarantined'").all(), 'Recovered persisted quarantine');
  }

  workerMode(workerId) { return this.db.prepare('SELECT mode FROM team_worker_controls WHERE worker_id = ?').get(workerId)?.mode || 'active'; }
  assertWorkerActive(workerId) { if (this.workerMode(workerId) !== 'active') throw fault(409, 'WORKER_DRAINING', 'Worker is draining or stopped.'); }

  control(input) {
    const worker = this.db.prepare('SELECT id FROM workers WHERE id = ? OR username = ? COLLATE NOCASE').get(input?.worker || '', input?.worker || '');
    if (!worker || !['active', 'draining', 'stopped'].includes(input.mode)) throw fault(400, 'INVALID_WORKER_CONTROL', 'Choose an enrolled worker and active/draining/stopped mode.');
    return this.db.transaction(() => {
      this.db.prepare('INSERT OR REPLACE INTO team_worker_controls VALUES (?, ?)').run(worker.id, input.mode);
      if (input.mode === 'stopped') this.store.reservations.quarantine('worker_id = ?', [worker.id], 'Operator requested worker stop');
      return { workerId: worker.id, mode: input.mode, stopConfirmed: false };
    })();
  }

  capacity(input) {
    if (!Number.isInteger(input?.capacity) || input.capacity < 1 || input.capacity > 256) throw fault(400, 'INVALID_CAPACITY', 'Capacity must be an integer from 1 to 256.');
    this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('team_capacity', ?)").run(String(input.capacity));
    this.store.maxActiveWorkers = input.capacity;
    return { capacity: input.capacity, activeAssignmentsAreNotRevoked: true };
  }

  permit(input, secret) {
    this.store.session(input, secret);
    const open = this.db.prepare("SELECT id FROM team_connections WHERE worker_id = ? AND state != 'ended' LIMIT 1").get(input.workerId);
    const unknown = this.db.prepare("SELECT id FROM team_reservations WHERE worker_id = ? AND state = 'quarantined' AND connection_id IS NULL LIMIT 1").get(input.workerId);
    return { ready: !open && !unknown && this.workerMode(input.workerId) !== 'stopped', reason: open || unknown ? 'Previous controlled connection has no termination evidence' : null };
  }

  recordConnection(identity, report) {
    if (!validId(report?.connectionId)) throw fault(400, 'INVALID_CONNECTION', 'Connection ID is required.');
    const known = this.db.prepare('SELECT * FROM team_connections WHERE id = ?').get(report.connectionId);
    if (known && (known.session_id !== identity.sessionId || known.worker_id !== identity.workerId || known.state === 'ended')) throw fault(409, 'CONNECTION_RETIRED', 'Connection identity was retired or belongs to another session.');
    if (!known) {
      const open = this.db.prepare("SELECT id FROM team_connections WHERE worker_id = ? AND state != 'ended'").get(identity.workerId);
      if (open) throw fault(409, 'UNRETIRED_CONNECTION', 'End the old connection before reporting another login.');
      this.db.prepare("INSERT INTO team_connections VALUES (?, ?, ?, 'live', NULL, NULL)").run(report.connectionId, identity.workerId, identity.sessionId);
    }
  }

  opened(input, secret) {
    this.store.session(input, secret);
    this.recordConnection(input, { connectionId: input.connectionId });
    return { tracked: true };
  }

  authenticateOld(input, secret) {
    const session = this.db.prepare('SELECT * FROM worker_sessions WHERE id = ?').get(input?.sessionId);
    if (!session || session.worker_id !== input.workerId || !validSecret(secret) || session.credential_hash !== digest(secret) || input.bossId !== this.store.bossId || input.teamId !== this.store.teamId) throw fault(403, 'INVALID_SESSION', 'Retirement credentials do not match the original session.');
  }

  terminated(input, secret) {
    this.authenticateOld(input, secret);
    if (!validId(input.eventId) || !validId(input.connectionId) || input.ended !== true) throw fault(400, 'END_EVIDENCE_REQUIRED', 'Report an observed connection end, not a disconnect request.');
    const hash = digest(canonical(input));
    const old = this.db.prepare('SELECT * FROM team_retirement_events WHERE id = ?').get(input.eventId);
    if (old) {
      if (old.session_id !== input.sessionId || old.content_hash !== hash) throw fault(409, 'RETIREMENT_CONFLICT', 'Event ID refers to different retirement evidence.');
      return JSON.parse(old.response);
    }
    return this.db.transaction(() => {
      const connection = this.db.prepare('SELECT * FROM team_connections WHERE id = ?').get(input.connectionId);
      if (connection && (connection.worker_id !== input.workerId || connection.session_id !== input.sessionId)) throw fault(403, 'FOREIGN_CONNECTION', 'Cannot retire another worker connection.');
      if (connection) this.endConnection(connection.id, { source: 'worker_socket_end', sessionId: input.sessionId, drained: input.drained === true });
      else if (!this.db.prepare("SELECT id FROM team_connections WHERE session_id = ? AND state != 'ended'").get(input.sessionId)
        && !this.db.prepare("SELECT id FROM team_reservations WHERE session_id = ? AND state IN ('leased','quarantined')").get(input.sessionId)) this.db.prepare("UPDATE worker_sessions SET state = 'retired' WHERE id = ? AND state = 'registered'").run(input.sessionId);
      const result = { accepted: true, connectionId: input.connectionId, tracked: Boolean(connection), cellsReleased: false };
      this.db.prepare('INSERT INTO team_retirement_events VALUES (?, ?, ?, ?)').run(input.eventId, input.sessionId, hash, canonical(result));
      return result;
    })();
  }

  confirmTermination(input) {
    const connection = this.db.prepare('SELECT * FROM team_connections WHERE id = ?').get(input?.connectionId || '');
    if (!connection || input.sessionId !== connection.session_id || input.workerId !== connection.worker_id || input.confirmedDisconnected !== true || typeof input.evidence !== 'string' || input.evidence.trim().length < 15 || input.evidence.length > 1000) throw fault(400, 'TERMINATION_EVIDENCE_REQUIRED', 'Confirm the exact worker/session/connection and describe how its termination was established.');
    this.endConnection(connection.id, { source: 'operator_confirmation', evidence: input.evidence.trim() });
    return { connectionId: connection.id, terminationRecorded: true, cellsReleased: false, liveAuditRequired: true };
  }

  endConnection(id, proof) {
    return this.db.transaction(() => {
    const connection = this.db.prepare('SELECT session_id FROM team_connections WHERE id = ?').get(id);
    this.db.prepare("UPDATE team_connections SET state = 'ended', ended_at = COALESCE(ended_at, ?), proof = COALESCE(proof, ?) WHERE id = ?").run(this.store.now(), canonical(proof), id);
    this.store.reservations.quarantine('connection_id = ?', [id], 'Controlled Minecraft connection ended');
    if (connection && !this.db.prepare("SELECT id FROM team_connections WHERE session_id = ? AND state != 'ended'").get(connection.session_id)) this.db.prepare("UPDATE worker_sessions SET state = 'retired' WHERE id = ? AND state = 'registered'").run(connection.session_id);
    })();
  }

  noteQuarantine(rows, reason) {
    for (const row of rows) {
      const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(row.batch_id);
      if (!job || job.kind === 'recover') continue;
      this.db.prepare("INSERT OR IGNORE INTO team_recovery_cases (id, source_id, project_id, phase, state, reason) VALUES (?, ?, ?, ?, 'awaiting_stop', ?)").run(crypto.randomUUID(), row.id, job.project_id, job.kind, reason);
      const design = this.db.prepare('SELECT state, reason FROM team_designs WHERE project_id = ?').get(job.project_id);
      if (['inspecting', 'building', 'cleaning', 'verifying'].includes(design.state) || design.reason?.startsWith('Boss restarted with unfinished work')) {
        const phase = job.kind === 'inspect' ? 'inspecting' : job.kind === 'verify' ? 'verifying' : job.kind === 'cleanup' ? 'cleaning' : 'building';
        this.db.prepare('INSERT OR REPLACE INTO team_recovery_resumes VALUES (?, ?, 1)').run(job.project_id, phase);
      }
    }
  }

  prepare() {
    // Failed read-only audits have no mutation authority and own no cells. A
    // fresh audit lease may replace them; old results are fenced by its epoch.
    for (const row of this.db.prepare("SELECT r.id, r.batch_id, a.case_id FROM team_reservations r JOIN team_recovery_audits a ON a.batch_id = r.batch_id WHERE r.state = 'quarantined'").all()) {
      this.db.prepare("UPDATE team_reservations SET state = 'recovered' WHERE id = ?").run(row.id);
      const item = this.db.prepare('SELECT retries FROM team_recovery_cases WHERE id = ?').get(row.case_id);
      this.db.prepare('UPDATE team_recovery_cases SET retries = retries + 1 WHERE id = ?').run(row.case_id);
      this.db.prepare('UPDATE team_jobs SET state = ?, evidence = NULL WHERE batch_id = ?').run(item.retries < 2 ? 'waiting' : 'blocked', row.batch_id);
      if (item.retries >= 2) this.db.prepare("UPDATE team_recovery_cases SET state = 'blocked', reason = 'Read-only recovery audit retry limit reached' WHERE id = ?").run(row.case_id);
    }
    for (const item of this.db.prepare("SELECT * FROM team_recovery_cases WHERE state IN ('awaiting_stop','settling')").all()) {
      const source = this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(item.source_id);
      const connection = source.connection_id && this.db.prepare('SELECT * FROM team_connections WHERE id = ?').get(source.connection_id);
      if (!connection || connection.state !== 'ended') continue;
      if (this.store.now() < Math.max(source.expires_at, connection.ended_at) + RECOVERY_SETTLE_MS) {
        this.db.prepare("UPDATE team_recovery_cases SET state = 'settling' WHERE id = ?").run(item.id); continue;
      }
      const batch = this.db.prepare('SELECT * FROM team_batches WHERE id = ?').get(source.batch_id);
      const cells = JSON.parse(batch.plan).cells;
      this.db.transaction(() => {
        for (let start = 0; start < cells.length; start += 24) {
          const id = `recover_${crypto.randomUUID().replace(/-/g, '')}`;
          const plan = require('./reservations').normalizeBatch({ operations: cells.slice(start, start + 24).map((cell) => ({ ...cell, op: 'observe' })) });
          const encoded = canonical(plan);
          this.db.prepare('INSERT INTO team_batches VALUES (?, ?, ?, ?, ?, ?)').run(id, batch.project_id, batch.revision, batch.generation, encoded, digest(encoded));
          this.db.prepare("INSERT INTO team_jobs VALUES (?, ?, 'recover', 'waiting', '[]', NULL)").run(id, batch.project_id);
          this.db.prepare('INSERT INTO team_recovery_audits VALUES (?, ?)').run(id, item.id);
        }
        this.db.prepare("UPDATE team_recovery_cases SET state = 'auditing' WHERE id = ?").run(item.id);
      })();
    }
  }

  next(input, secret) {
    this.prepare();
    if (this.workerMode(input.workerId) !== 'active') return null;
    const prior = this.db.prepare("SELECT r.* FROM team_reservations r JOIN team_recovery_audits a ON a.batch_id = r.batch_id WHERE r.session_id = ? AND r.request_id = ?").get(input.sessionId, input.requestId);
    if (prior) {
      if (prior.state !== 'leased') throw fault(409, 'STALE_CLAIM', 'Recovery claim is no longer current.');
      return this.store.reservations.snapshot(prior);
    }
    if (this.db.prepare("SELECT id FROM team_reservations WHERE worker_id = ? AND state = 'leased'").get(input.workerId)) return null;
    const raw = this.db.prepare('SELECT report FROM team_live_workers WHERE session_id = ?').get(input.sessionId);
    const live = raw && JSON.parse(raw.report);
    if (!live || live.reportedAt + 15000 < this.store.now()) return null;
    if (this.db.prepare('SELECT state FROM team_connections WHERE id = ?').get(live.connectionId)?.state !== 'live') return null;
    const active = this.db.prepare("SELECT count(*) n FROM team_reservations r JOIN team_recovery_audits a ON a.batch_id = r.batch_id WHERE r.state = 'leased'").get().n;
    if (active >= this.store.maxActiveWorkers) return null;
    for (const job of this.db.prepare("SELECT j.*, c.source_id FROM team_jobs j JOIN team_recovery_audits a ON a.batch_id = j.batch_id JOIN team_recovery_cases c ON c.id = a.case_id WHERE j.state = 'waiting' AND c.state = 'auditing' ORDER BY j.rowid").all()) {
      const source = this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(job.source_id);
      if (source.state !== 'quarantined' || source.connection_id === live.connectionId) continue;
      return this.db.transaction(() => {
        const session = this.store.session(input, secret); const now = this.store.now();
        const id = crypto.randomUUID();
        this.db.prepare("INSERT INTO team_reservations (id,batch_id,worker_id,session_id,request_id,epoch,version,state,issued_at,expires_at,connection_id) VALUES (?, ?, ?, ?, ?, ?, 1, 'leased', ?, ?, ?)").run(id, job.batch_id, input.workerId, input.sessionId, input.requestId, crypto.randomUUID(), now, Math.min(now + LEASE_MS, session.expires_at), live.connectionId);
        this.db.prepare("UPDATE team_jobs SET state = 'leased' WHERE batch_id = ?").run(job.batch_id);
        return this.store.reservations.snapshot(this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(id));
      })();
    }
    return null;
  }

  decorateSnapshot(payload, row) {
    const audit = this.db.prepare('SELECT a.case_id, c.source_id FROM team_recovery_audits a JOIN team_recovery_cases c ON c.id = a.case_id WHERE a.batch_id = ?').get(row.batch_id);
    if (audit) {
      const source = this.db.prepare('SELECT epoch, connection_id FROM team_reservations WHERE id = ?').get(audit.source_id);
      payload.recoveryId = audit.case_id; payload.sourceAssignmentId = audit.source_id; payload.sourceEpoch = source.epoch; payload.sourceConnectionId = source.connection_id; payload.gameMode = 'creative';
    }
  }

  results(input, secret, hash) {
    return this.db.transaction(() => {
      const row = this.store.reservations.owned(input, secret);
      const audit = this.db.prepare('SELECT a.*, c.source_id, c.state AS case_state FROM team_recovery_audits a JOIN team_recovery_cases c ON c.id = a.case_id WHERE a.batch_id = ?').get(row.batch_id);
      const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(row.batch_id);
      const raw = this.db.prepare('SELECT report FROM team_live_workers WHERE session_id = ?').get(input.sessionId);
      const live = raw && JSON.parse(raw.report);
      if (!audit || audit.case_state !== 'auditing' || job.state !== 'leased' || row.state !== 'leased' || input.connectionId !== row.connection_id || live?.connectionId !== row.connection_id) throw fault(409, 'STALE_RESULT', 'Recovery audit/session/connection is no longer current.');
      if (input.failure || input.drained !== true || input.barrier !== true) throw fault(409, 'UNSETTLED_RESULT', 'Recovery requires fresh settled read-only evidence.');
      const operations = JSON.parse(this.db.prepare('SELECT plan FROM team_batches WHERE id = ?').get(row.batch_id).plan).operations;
      this.store.scheduler.validateEvidence(operations, input.observations);
      this.db.prepare("UPDATE team_jobs SET state = 'done', evidence = ? WHERE batch_id = ?").run(canonical(input.observations), row.batch_id);
      this.db.prepare("UPDATE team_reservations SET state = 'complete', stopped_at = ? WHERE id = ?").run(this.store.now(), row.id);
      if (!this.db.prepare("SELECT j.batch_id FROM team_jobs j JOIN team_recovery_audits a ON a.batch_id = j.batch_id WHERE a.case_id = ? AND j.state != 'done'").get(audit.case_id)) this.reconcile(audit.case_id);
      const response = { accepted: true, project: this.store.scheduler.projectStatus(job.project_id) };
      this.db.prepare('INSERT INTO team_result_events VALUES (?, ?, ?, ?, ?)').run(input.eventId, input.sessionId, row.id, hash, canonical(response));
      return response;
    })();
  }

  reconcile(caseId) {
    const item = this.db.prepare('SELECT * FROM team_recovery_cases WHERE id = ?').get(caseId);
    const source = this.db.prepare('SELECT * FROM team_reservations WHERE id = ?').get(item.source_id);
    const connection = this.db.prepare('SELECT * FROM team_connections WHERE id = ?').get(source.connection_id);
    if (source.state !== 'quarantined' || connection?.state !== 'ended' || this.store.now() < Math.max(source.expires_at, connection.ended_at) + RECOVERY_SETTLE_MS) throw fault(409, 'RECOVERY_FENCE_CHANGED', 'Retirement/settling preconditions changed.');
    const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(source.batch_id);
    const batch = this.db.prepare('SELECT * FROM team_batches WHERE id = ?').get(source.batch_id);
    const project = this.store.reservations.project(job.project_id);
    const plan = JSON.parse(batch.plan);
    const observed = new Map();
    for (const audit of this.db.prepare('SELECT j.evidence FROM team_jobs j JOIN team_recovery_audits a ON a.batch_id = j.batch_id WHERE a.case_id = ?').all(caseId)) for (const cell of JSON.parse(audit.evidence)) observed.set(cellKey(cell), cell);
    let state = 'waiting'; let reason = null; const repairs = [];
    const cancelled = project.state !== 'active' || project.revision !== batch.revision || project.generation !== batch.generation;
    if (cancelled) state = 'cancelled';
    else if (job.kind === 'inspect') state = 'done';
    else {
      const allMatch = plan.operations.every((op) => matches(observed.get(cellKey(op)), op.op === 'clear' ? { block: 'air' } : op, { placement: job.kind === 'build' }));
      if (allMatch) state = 'done';
      else for (const operation of plan.operations) {
        const actual = observed.get(cellKey(operation));
        if (job.kind === 'verify') continue; // retry full strict verification, never mutate from it
        if (operation.op === 'place' && !AIR.has(actual.block) && !matches(actual, operation, { placement: true })) {
          if (actual.block === operation.block && /_(?:stairs|slab|door|bed|trapdoor|fence_gate|log|wood|stem|hyphae|pillar)$/.test(actual.block)) repairs.push({ x: operation.x, y: operation.y, z: operation.z, op: 'clear', expectedBlock: actual.block });
          else reason = `Recovery found an unapproved obstruction/state at ${cellKey(operation)}; review it before retrying.`;
        }
        const pair = operation.op === 'place' && pairPosition(operation);
        const counterpart = pair && plan.operations.find((other) => cellKey(other) === cellKey(pair));
        if (counterpart && (!matches(actual, operation) || !matches(observed.get(cellKey(counterpart)), counterpart))) {
          if (AIR.has(actual.block) || actual.block === operation.block) repairs.push({ x: operation.x, y: operation.y, z: operation.z, op: 'clear', expectedBlock: operation.block });
        }
        if (operation.op === 'clear' && !AIR.has(actual.block) && (operation.expectedBlock ? actual.block !== operation.expectedBlock : !/^(stone|dirt|grass_block|andesite|diorite|granite|deepslate|netherrack|.*_ore)$/.test(actual.block))) reason = 'A clear/cleanup target changed; recovery will not remove its replacement.';
      }
    }
    if (reason) { this.db.prepare("UPDATE team_recovery_cases SET state = 'blocked', reason = ? WHERE id = ?").run(reason, caseId); return; }
    if (repairs.length) {
      const unique = [...new Map(repairs.map((entry) => [cellKey(entry), entry])).values()];
      const repair = this.store.scheduler.addJob(job.project_id, 'repair_clear', unique, JSON.parse(job.dependencies), plan.cells);
      this.db.prepare('UPDATE team_jobs SET dependencies = ? WHERE batch_id = ?').run(canonical([...JSON.parse(job.dependencies), repair]), job.batch_id);
    }
    this.db.prepare('UPDATE team_jobs SET state = ?, evidence = ? WHERE batch_id = ?').run(state, state === 'done' ? canonical(plan.operations.map((op) => observed.get(cellKey(op)))) : null, job.batch_id);
    this.db.prepare("UPDATE team_reservations SET state = 'recovered' WHERE id = ?").run(source.id);
    this.db.prepare('DELETE FROM team_reserved_cells WHERE reservation_id = ?').run(source.id);
    this.db.prepare("UPDATE team_recovery_cases SET state = 'done', reason = NULL WHERE id = ?").run(caseId);
    if (!cancelled) this.resumeIfReady(job.project_id, item.phase);
  }

  resumeIfReady(projectId) {
    const pending = this.db.prepare('SELECT * FROM team_recovery_resumes WHERE project_id = ?').get(projectId);
    if (!pending?.pending) return;
    if (this.db.prepare("SELECT id FROM team_recovery_cases WHERE project_id = ? AND state != 'done'").get(projectId) || this.db.prepare("SELECT batch_id FROM team_jobs WHERE project_id = ? AND state = 'blocked' AND kind != 'recover'").get(projectId)) return;
    if (this.db.prepare("SELECT r.id FROM team_reservations r JOIN team_jobs j ON j.batch_id = r.batch_id WHERE j.project_id = ? AND j.kind != 'recover' AND r.state = 'leased'").get(projectId)) return;
    const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
    const project = this.store.reservations.project(projectId);
    if (project.state !== 'active' || project.revision !== design.revision || project.generation !== design.generation) {
      this.db.prepare('UPDATE team_recovery_resumes SET pending = 0 WHERE project_id = ?').run(projectId); return;
    }
    const state = pending.phase;
    // A recovery always invalidates previous final scans. They must reflect the
    // world after recovery, rather than let old evidence complete the design.
    this.db.prepare("UPDATE team_jobs SET state = 'waiting', evidence = NULL WHERE project_id = ? AND kind = 'verify'").run(projectId);
    this.db.prepare('UPDATE team_designs SET state = ?, reason = NULL WHERE project_id = ?').run(state, projectId);
    this.db.prepare('UPDATE team_recovery_resumes SET pending = 0 WHERE project_id = ?').run(projectId);
    this.store.scheduler.advance(projectId);
  }

  retry(input) {
    if (!this.db.prepare('SELECT project_id FROM team_designs WHERE project_id = ?').get(input?.projectId || '')) throw fault(404, 'UNKNOWN_PROJECT', 'Choose the saved project whose recovery should be retried.');
    return this.db.transaction(() => {
    const cases = this.db.prepare("SELECT * FROM team_recovery_cases WHERE project_id = ? AND state = 'blocked'").all(input?.projectId || '');
    for (const item of cases) {
      if (item.retries >= 3) throw fault(409, 'RECOVERY_RETRY_LIMIT', 'Recovery audit retry limit reached; inspect the blocker instead of looping.');
      if (this.db.prepare("SELECT r.id FROM team_reservations r JOIN team_recovery_audits a ON a.batch_id = r.batch_id WHERE a.case_id = ? AND r.state = 'leased'").get(item.id)) throw fault(409, 'RECOVERY_IN_PROGRESS', 'Let outstanding read-only audits settle before retrying.');
      this.db.prepare("UPDATE team_jobs SET state = 'waiting', evidence = NULL WHERE batch_id IN (SELECT batch_id FROM team_recovery_audits WHERE case_id = ?)").run(item.id);
      this.db.prepare("UPDATE team_recovery_cases SET state = 'auditing', retries = retries + 1, reason = NULL WHERE id = ?").run(item.id);
    }
    this.prepare(); return this.status();
    })();
  }

  status() {
    return { cases: this.db.prepare('SELECT * FROM team_recovery_cases').all(), connections: this.db.prepare('SELECT id AS connectionId, worker_id AS workerId, session_id AS sessionId, state, ended_at AS endedAt, proof FROM team_connections').all().map((row) => ({ ...row, proof: row.proof ? JSON.parse(row.proof) : null })), controls: this.db.prepare('SELECT * FROM team_worker_controls').all() };
  }
}

module.exports = { TeamRecovery };
