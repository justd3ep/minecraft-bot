'use strict';

const { canonical, digest, fault, validId } = require('./protocol');
const { cellKey } = require('./reservations');
const { AIR, matches, pairPosition, supportOffsets } = require('./placement-policy');
const ADJACENT = [[0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]];
const at = (c, [x, y, z]) => ({ x: c.x + x, y: c.y + y, z: c.z + z });

class TeamScheduler {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_designs (
        project_id TEXT PRIMARY KEY REFERENCES team_projects(id), revision INTEGER NOT NULL, generation INTEGER NOT NULL,
        design_hash TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS team_jobs (
        batch_id TEXT PRIMARY KEY REFERENCES team_batches(id), project_id TEXT NOT NULL REFERENCES team_designs(project_id),
        kind TEXT NOT NULL, state TEXT NOT NULL, dependencies TEXT NOT NULL, evidence TEXT
      );
      CREATE TABLE IF NOT EXISTS team_result_events (
        event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
        content_hash TEXT NOT NULL, response TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_live_workers (session_id TEXT PRIMARY KEY, report TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS team_temporary_cells (
        project_id TEXT NOT NULL REFERENCES team_designs(project_id), cell TEXT NOT NULL, target TEXT NOT NULL,
        PRIMARY KEY(project_id, cell)
      );
    `);
    // Only interrupted leases get a restart reason. Preserve unrelated semantic
    // blockers and completed evidence; recovery will reconcile held assignments.
    this.db.exec("UPDATE team_designs SET state = 'blocked', reason = 'Boss restarted with unfinished work; verify quarantined assignments' WHERE project_id IN (SELECT project_id FROM team_jobs WHERE state = 'leased') AND state IN ('inspecting','building','cleaning','verifying'); UPDATE team_jobs SET state = 'blocked' WHERE state = 'leased'");
  }

  import(plan) {
    const { designHash, ...body } = plan;
    if (digest(canonical(body)) !== designHash || canonical(plan.world) !== canonical(this.store.world)) throw fault(409, 'INVALID_DESIGN_HASH', 'Design was altered or belongs to another world.');
    return this.db.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(plan.projectId);
      if (previous) {
        if (previous.design_hash !== plan.designHash) throw fault(409, 'DESIGN_CONFLICT', 'Use the saved design/origin when resuming; a different design needs a new revision.');
        return this.projectStatus(plan.projectId);
      }
      if (this.db.prepare("SELECT d.project_id FROM team_designs d JOIN team_projects p ON p.id = d.project_id WHERE d.state NOT IN ('complete', 'cancelled') AND p.state != 'cancelled'").get()) throw fault(409, 'PROJECT_ACTIVE', 'The team already has an unfinished design; finish or explicitly cancel it first.');
      const project = this.store.reservations.createProject({ projectId: plan.projectId, gameMode: 'creative' });
      if (project.state !== 'active') throw fault(409, 'STALE_PROJECT', 'Project is cancelled.');
      const { width, height, length } = plan.dimensions;
      this.store.reservations.assertUnprotected(plan.targets, plan.projectId);
      this.store.reservations.protect({ regionId: `design_${plan.projectId}`, ownerProjectId: plan.projectId, bounds: {
        minX: plan.origin.x, maxX: plan.origin.x + width - 1, minY: plan.origin.y, maxY: plan.origin.y + height - 1,
        minZ: plan.origin.z, maxZ: plan.origin.z + length - 1 } });
      this.db.prepare("INSERT INTO team_designs VALUES (?, ?, ?, ?, ?, 'inspecting', NULL)").run(plan.projectId, project.revision, project.generation, plan.designHash, canonical(plan));
      const inspect = new Map();
      for (const target of plan.targets) {
        inspect.set(cellKey(target), { x: target.x, y: target.y, z: target.z, op: 'observe' });
        for (const offset of ADJACENT) { const p = at(target, offset); inspect.set(cellKey(p), { ...p, op: 'observe' }); }
      }
      this.addChunks(plan.projectId, 'inspect', [...inspect.values()]);
      return this.projectStatus(plan.projectId);
    })();
  }

  addJob(projectId, kind, operations, dependencies = [], reserveCells = []) {
    const project = this.store.reservations.project(projectId);
    const number = this.db.prepare('SELECT count(*) n FROM team_jobs WHERE project_id = ?').get(projectId).n;
    const id = `${projectId}_${kind}_${number}`;
    this.store.reservations.createBatch({ projectId, batchId: id, revision: project.revision, generation: project.generation, operations, reserveCells });
    this.db.prepare("INSERT INTO team_jobs VALUES (?, ?, ?, 'waiting', ?, NULL)").run(id, projectId, kind, canonical(dependencies));
    return id;
  }

  addChunks(projectId, kind, operations) {
    for (let start = 0; start < operations.length; start += 24) this.addJob(projectId, kind, operations.slice(start, start + 24));
  }

  recordLive(input, secret) {
    this.store.session(input, secret);
    const report = input.live;
    const world = this.store.world;
    if (!report || report.gameMode !== 'creative' || report.dimension !== world.dimension || report.version !== world.version || report.host !== world.host || report.port !== world.port || report.epoch !== world.epoch || !validId(report.connectionId) || !['x', 'y', 'z'].every((key) => Number.isFinite(report.position?.[key]))) throw fault(409, 'LIVE_CONTEXT_MISMATCH', 'Worker must report the server-confirmed creative mode, version, world, and connection.');
    this.store.recovery?.recordConnection(input, report);
    this.db.prepare('INSERT OR REPLACE INTO team_live_workers VALUES (?, ?)').run(input.sessionId, canonical({ ...report, reportedAt: this.store.now() }));
    return { accepted: true };
  }

  ready(job) {
    return job.state === 'waiting' && JSON.parse(job.dependencies).every((id) => this.db.prepare('SELECT state FROM team_jobs WHERE batch_id = ?').get(id)?.state === 'done');
  }

  assertClaimable(batch, input) {
    const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(batch.project_id);
    if (!design) return; // explicit stage 2 safety probes remain available
    const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(batch.id);
    if (!this.store.executionEnabled || !job || !this.ready(job) || !['inspecting', 'building', 'cleaning', 'verifying'].includes(design.state)) throw fault(409, 'JOB_NOT_READY', 'Assignment is not ready in the current design.');
    const raw = this.db.prepare('SELECT report FROM team_live_workers WHERE session_id = ?').get(input.sessionId);
    const report = raw && JSON.parse(raw.report);
    if (!report || report.reportedAt + 15000 < this.store.now()) throw fault(409, 'LIVE_CONTEXT_REQUIRED', 'Report live Minecraft context before claiming work.');
  }

  next(input, secret) {
    this.store.session(input, secret);
    if (!validId(input.requestId)) throw fault(400, 'INVALID_CLAIM', 'Request ID is required.');
    if (!this.store.executionEnabled) return { idle: true, reason: 'Team execution is disabled' };
    const recovery = this.store.recovery?.next(input, secret);
    if (recovery) return recovery;
    if (this.store.recovery?.workerMode(input.workerId) !== 'active') return { idle: true, reason: 'Worker is draining or stopped' };
    const prior = this.db.prepare('SELECT r.*, b.project_id FROM team_reservations r JOIN team_batches b ON b.id = r.batch_id WHERE r.session_id = ? AND r.request_id = ?').get(input.sessionId, input.requestId);
    if (prior) {
      if (prior.state !== 'leased') throw fault(409, 'STALE_CLAIM', 'An old claim cannot replay completed/quarantined work.');
      return this.store.reservations.snapshot(prior);
    }
    for (const job of this.db.prepare("SELECT j.* FROM team_jobs j JOIN team_designs d ON d.project_id = j.project_id WHERE j.state = 'waiting' AND d.state IN ('inspecting','building','cleaning','verifying') ORDER BY j.rowid").all()) {
      if (!this.ready(job)) continue;
      try {
        return this.db.transaction(() => {
          const envelope = this.store.reservations.claim({ ...input, batchId: job.batch_id }, secret);
          this.db.prepare("UPDATE team_jobs SET state = 'leased' WHERE batch_id = ?").run(job.batch_id);
          return envelope;
        })();
      } catch (error) {
        if (error.code === 'RESERVATION_CONFLICT') continue;
        if (['TEAM_CAPACITY', 'WORKER_BUSY'].includes(error.code)) return { idle: true, reason: error.code };
        if (error.code === 'PROTECTED_REGION') {
          this.db.prepare("UPDATE team_designs SET state = 'blocked', reason = ? WHERE project_id = ?").run(error.message, job.project_id);
          return { idle: true, reason: error.code };
        }
        throw error;
      }
    }
    return { idle: true };
  }

  compileBuild(projectId) {
    const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
    const plan = JSON.parse(design.plan);
    const observed = new Map();
    for (const row of this.db.prepare("SELECT evidence FROM team_jobs WHERE project_id = ? AND kind = 'inspect'").all(projectId)) for (const entry of JSON.parse(row.evidence || '[]')) observed.set(cellKey(entry), entry);
    const approved = new Set(plan.clearCells.map(cellKey));
    for (const target of plan.targets) {
      const actual = observed.get(cellKey(target));
      if (!actual || !AIR.has(actual.block) && !matches(actual, target) && !approved.has(cellKey(target))) throw fault(409, 'SITE_BLOCKED', `Unapproved obstruction at ${cellKey(target)}; no clearing was performed.`);
    }
    const clearJobs = [];
    for (const target of plan.clearCells.sort((a, b) => b.y - a.y)) {
      const actual = observed.get(cellKey(target));
      if (AIR.has(actual.block)) continue;
      if (!/^(?:stone|dirt|grass_block|andesite|diorite|granite|deepslate|netherrack|.*_ore)$/.test(actual.block)) throw fault(409, 'UNSAFE_CLEARING', 'Only explicitly approved natural solid cells may be cleared by this adapter.');
      const above = observed.get(cellKey(at(target, [0, 1, 0])));
      if (above && !AIR.has(above.block) && !approved.has(cellKey(above))) throw fault(409, 'UNSAFE_CLEARING', 'Clearing could undermine an unapproved cell.');
      clearJobs.push(this.addJob(projectId, 'clear', [{ ...target, op: 'clear', expectedBlock: actual.block }], [...clearJobs]));
      observed.set(cellKey(target), { ...target, block: 'air', properties: {}, solid: false });
    }
    const cells = new Map(plan.targets.filter((target) => !AIR.has(target.block)).map((target) => [cellKey(target), target]));
    const units = new Map();
    const owner = new Map();
    for (const target of cells.values()) {
      if (target.skipPlacement) continue;
      const pair = pairPosition(target);
      const operations = [{ ...target, op: 'place', allowCorrection: !pair }, ...(pair ? [{ ...cells.get(cellKey(pair)), op: 'place' }] : [])];
      const id = cellKey(target);
      units.set(id, { primary: target, operations });
      for (const operation of operations) owner.set(cellKey(operation), id);
    }
    const assigned = new Map();
    const ordered = [];
    const temporary = new Set();
    const requiresPermanentSupport = (target) => /(?:_door|_bed|_carpet|lantern|torch|ladder)$/.test(target.block);
    while (units.size) {
      let progress = false;
      for (const [id, unit] of units) {
        const primary = unit.primary;
        const reference = supportOffsets(primary).map((offset) => at(primary, offset)).find((p) => {
          const source = owner.get(cellKey(p));
          return source ? assigned.has(source) && !(temporary.has(source) && requiresPermanentSupport(primary)) : observed.get(cellKey(p))?.solid === true;
        });
        if (!reference && !matches(observed.get(id), primary)) continue;
        const parents = [];
        const supportOwner = reference && owner.get(cellKey(reference));
        if (supportOwner) parents.push(supportOwner);
        const automatic = pairPosition(primary);
        if (primary.block.endsWith('_bed') && automatic) {
          const belowHead = owner.get(cellKey(at(automatic, [0, -1, 0])));
          if (belowHead && !assigned.has(belowHead)) continue;
          if (belowHead) parents.push(belowHead);
        }
        const reserve = new Map();
        for (const operation of unit.operations) for (const offset of ADJACENT) { const p = at(operation, offset); reserve.set(cellKey(p), p); }
        const depth = parents.length ? 1 + Math.max(...parents.map((parent) => assigned.get(parent).depth)) : 0;
        const entry = { id, operations: unit.operations, parents, depth, reserve: [...reserve.values()], primary };
        assigned.set(id, entry); ordered.push(entry); units.delete(id); progress = true;
      }
      if (!progress) {
        const unit = [...units.values()].find((entry) => !requiresPermanentSupport(entry.primary));
        const target = unit?.primary;
        if (!target || !plan.allowTemporarySupports) throw fault(409, 'UNANCHORED_DESIGN', 'A component needs permanent support or an enabled temporary-support policy.');
        const column = [];
        let grounded = false;
        for (let y = target.y - 1; y >= plan.origin.y - 1 && column.length <= 16; y--) {
          const position = { x: target.x, y, z: target.z };
          const key = cellKey(position);
          if (assigned.has(owner.get(key)) || observed.get(key)?.solid) { grounded = true; break; }
          if (y < plan.origin.y || cells.has(key) || !plan.targets.some((entry) => cellKey(entry) === key && AIR.has(entry.block))) break;
          column.push(position);
        }
        if (!grounded || !column.length || column.length > 16 || temporary.size + column.length > 256) throw fault(409, 'UNANCHORED_DESIGN', 'No safe temporary support column fits inside the inspected design volume.');
        for (const position of column.reverse()) {
          const key = cellKey(position);
          const primary = { ...position, block: 'cobblestone', properties: {}, item: 'cobblestone', skipPlacement: false };
          units.set(key, { primary, operations: [{ ...primary, op: 'place', allowCorrection: true }] });
          owner.set(key, key); cells.set(key, primary); temporary.add(key);
          this.db.prepare('INSERT INTO team_temporary_cells VALUES (?, ?, ?)').run(projectId, key, canonical(primary));
        }
      }
    }
    // Pack independent units at the same dependency depth into nearby batches.
    // Exact depth avoids cycles caused by merging parents with their children.
    const packs = new Map();
    for (const unit of ordered.sort((a, b) => a.depth - b.depth)) {
      const key = `${unit.depth}:${Math.floor(unit.primary.x / 4)}:${Math.floor(unit.primary.z / 4)}`;
      if (!packs.has(key)) packs.set(key, []);
      const bucket = packs.get(key);
      let pack = bucket[bucket.length - 1];
      if (!pack || pack.reduce((n, item) => n + item.operations.length, 0) + unit.operations.length > 16) { pack = []; bucket.push(pack); }
      pack.push(unit);
    }
    const unitJobs = new Map();
    for (const bucket of packs.values()) for (const pack of bucket) {
      const deps = [...new Set([...clearJobs, ...pack.flatMap((unit) => unit.parents.map((parent) => unitJobs.get(parent)))])];
      if (deps.includes(undefined)) throw fault(409, 'INVALID_DEPENDENCIES', 'A support dependency was not scheduled.');
      const reserve = new Map(pack.flatMap((unit) => unit.reserve).map((target) => [cellKey(target), target]));
      const job = this.addJob(projectId, 'build', pack.flatMap((unit) => unit.operations), deps, [...reserve.values()]);
      for (const unit of pack) unitJobs.set(unit.id, job);
    }
    this.db.prepare("UPDATE team_designs SET state = 'building' WHERE project_id = ?").run(projectId);
  }

  results(input, secret) {
    this.store.session(input, secret);
    if (!validId(input.eventId)) throw fault(400, 'INVALID_RESULT', 'A result needs an idempotent event ID.');
    const hash = digest(canonical(input));
    const prior = this.db.prepare('SELECT * FROM team_result_events WHERE event_id = ?').get(input.eventId);
    if (prior) {
      if (prior.session_id !== input.sessionId || prior.assignment_id !== input.assignmentId || prior.content_hash !== hash) throw fault(409, 'RESULT_CONFLICT', 'Result ID refers to different evidence.');
      return JSON.parse(prior.response);
    }
    const jobKind = this.db.prepare('SELECT j.kind FROM team_reservations r JOIN team_jobs j ON j.batch_id = r.batch_id WHERE r.id = ?').get(input.assignmentId);
    if (jobKind?.kind === 'recover') return this.store.recovery.results(input, secret, hash);
    return this.db.transaction(() => {
      const reservation = this.store.reservations.owned(input, secret);
      const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(reservation.batch_id);
      if (!job || job.state !== 'leased' || reservation.state !== 'leased') throw fault(409, 'STALE_RESULT', 'Assignment is no longer current.');
      const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(job.project_id);
      const project = this.store.reservations.project(job.project_id);
      if (design.revision !== project.revision || design.generation !== project.generation || project.state !== 'active') throw fault(409, 'STALE_RESULT', 'Project generation/revision changed.');
      if (input.drained !== true || input.barrier !== true) throw fault(409, 'UNSETTLED_RESULT', 'A result requires drained operations and an acknowledged server packet barrier.');
      const live = this.db.prepare('SELECT report FROM team_live_workers WHERE session_id = ?').get(input.sessionId);
      if (!live || input.connectionId !== JSON.parse(live.report).connectionId) throw fault(409, 'STALE_RESULT', 'Minecraft connection identity changed.');
      const batch = this.db.prepare('SELECT plan FROM team_batches WHERE id = ?').get(job.batch_id);
      const operations = JSON.parse(batch.plan).operations;
      const actual = input.observations;
      this.validateEvidence(operations, actual);
      const byCell = new Map(actual.map((entry) => [cellKey(entry), entry]));
      const successful = !input.failure && (job.kind === 'inspect' || operations.every((operation) => matches(byCell.get(cellKey(operation)), operation.op === 'clear' ? { block: 'air' } : operation, { placement: job.kind === 'build' })));
      this.db.prepare('UPDATE team_jobs SET state = ?, evidence = ? WHERE batch_id = ?').run(successful ? 'done' : 'blocked', canonical(actual), job.batch_id);
      this.db.prepare("UPDATE team_reservations SET state = 'complete', stopped_at = ? WHERE id = ?").run(this.store.now(), reservation.id);
      this.db.prepare('DELETE FROM team_reserved_cells WHERE reservation_id = ?').run(reservation.id);
      if (!successful) this.db.prepare("UPDATE team_designs SET state = 'blocked', reason = ? WHERE project_id = ?").run(String(input.failure || 'Live block verification failed').slice(0, 300), job.project_id);
      else { this.advance(job.project_id); this.store.recovery?.resumeIfReady(job.project_id); }
      const response = { accepted: true, project: this.projectStatus(job.project_id) };
      this.db.prepare('INSERT INTO team_result_events VALUES (?, ?, ?, ?, ?)').run(input.eventId, input.sessionId, reservation.id, hash, canonical(response));
      return response;
    })();
  }

  advance(projectId) {
    const remaining = (kind) => this.db.prepare("SELECT count(*) n FROM team_jobs WHERE project_id = ? AND kind = ? AND state != 'done'").get(projectId, kind).n;
    const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
    try {
      if (design.state === 'inspecting' && !remaining('inspect')) this.compileBuild(projectId);
      const current = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
      if (current.state === 'building' && !remaining('build') && !remaining('clear')) {
        const temporary = this.db.prepare('SELECT target FROM team_temporary_cells WHERE project_id = ?').all(projectId).map((entry) => JSON.parse(entry.target)).sort((a, b) => b.y - a.y);
        let parent = [];
        for (const target of temporary) parent = [this.addJob(projectId, 'cleanup', [{ x: target.x, y: target.y, z: target.z, op: 'clear', expectedBlock: target.block }], parent)];
        if (temporary.length) this.db.prepare("UPDATE team_designs SET state = 'cleaning' WHERE project_id = ?").run(projectId);
      }
      const final = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
      if (['building', 'cleaning'].includes(final.state) && !remaining('build') && !remaining('clear') && !remaining('cleanup')) {
        const plan = JSON.parse(final.plan);
        this.addChunks(projectId, 'verify', plan.targets.map((target) => ({ ...target, op: 'observe' })));
        this.db.prepare("UPDATE team_designs SET state = 'verifying' WHERE project_id = ?").run(projectId);
      } else if (final.state === 'verifying' && !remaining('verify')) this.db.prepare("UPDATE team_designs SET state = 'complete', reason = NULL WHERE project_id = ?").run(projectId);
    } catch (error) {
      this.db.prepare("UPDATE team_designs SET state = 'blocked', reason = ? WHERE project_id = ?").run(error.message.slice(0, 300), projectId);
    }
  }

  projectStatus(projectId) {
    const row = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(projectId);
    if (!row) return null;
    const jobs = this.db.prepare('SELECT kind, state, count(*) count FROM team_jobs WHERE project_id = ? GROUP BY kind, state').all(projectId);
    const plan = JSON.parse(row.plan);
    const verifiedCells = this.db.prepare("SELECT evidence FROM team_jobs WHERE project_id = ? AND kind = 'verify' AND state = 'done'").all(projectId).reduce((sum, item) => sum + JSON.parse(item.evidence).length, 0);
    const project = this.store.reservations.project(projectId);
    const uncertain = this.db.prepare("SELECT r.id FROM team_reservations r JOIN team_batches b ON b.id = r.batch_id WHERE b.project_id = ? AND r.state = 'quarantined' LIMIT 1").get(projectId);
    return { projectId, revision: row.revision, designHash: row.design_hash, origin: plan.origin, targetCells: plan.targets.length,
      solidTargets: plan.targets.filter((target) => !AIR.has(target.block)).length, verifiedCells,
      state: project.state === 'cancelled' ? 'cancelled' : uncertain ? 'blocked' : row.state, reason: uncertain ? 'Uncertain assignment remains quarantined; controlled-session recovery required' : row.reason, jobs };
  }

  status() { return this.db.prepare('SELECT project_id FROM team_designs').all().map((row) => this.projectStatus(row.project_id)); }

  resume(input) {
    const design = this.db.prepare('SELECT * FROM team_designs WHERE project_id = ?').get(input?.projectId);
    if (!design) throw fault(404, 'UNKNOWN_PROJECT', 'No saved design to resume.');
    const project = this.store.reservations.project(design.project_id);
    if (project.state !== 'active' || project.revision !== design.revision || project.generation !== design.generation) throw fault(409, 'STALE_PROJECT', 'Cancelled/revised designs need an explicit new revision.');
    if (this.db.prepare("SELECT r.id FROM team_reservations r JOIN team_batches b ON b.id = r.batch_id WHERE b.project_id = ? AND r.state IN ('leased','quarantined')").get(project.id)) throw fault(409, 'RECOVERY_REQUIRED', 'Stop/verify uncertain sessions before resuming; reservations remain held.');
    if (design.state === 'complete') return this.projectStatus(project.id);
    const blocked = this.db.prepare("SELECT kind FROM team_jobs WHERE project_id = ? AND state = 'blocked' LIMIT 1").get(project.id);
    if (blocked) {
      this.db.prepare("UPDATE team_jobs SET state = 'waiting' WHERE project_id = ? AND state = 'blocked'").run(project.id);
      this.db.prepare('UPDATE team_designs SET state = ?, reason = NULL WHERE project_id = ?').run(blocked.kind === 'inspect' ? 'inspecting' : blocked.kind === 'verify' ? 'verifying' : blocked.kind === 'cleanup' ? 'cleaning' : 'building', project.id);
    } else if (design.state === 'blocked') {
      // A preflight/compiler blocker has no mutations. Repeat the stored scan,
      // preserving the original geometry, rather than loading the source again.
      if (this.db.prepare("SELECT batch_id FROM team_jobs WHERE project_id = ? AND kind != 'inspect'").get(project.id)) throw fault(409, 'RECOVERY_REQUIRED', 'Saved partial compilation needs revision review.');
      this.db.prepare("UPDATE team_jobs SET state = 'waiting', evidence = NULL WHERE project_id = ?").run(project.id);
      this.db.prepare("UPDATE team_designs SET state = 'inspecting', reason = NULL WHERE project_id = ?").run(project.id);
    }
    return this.projectStatus(project.id);
  }

  projectChanged(projectId, action) {
    this.db.prepare("UPDATE team_designs SET state = ?, reason = 'Project cancelled or revised; old design remains saved' WHERE project_id = ?").run(action === 'cancel' ? 'cancelled' : 'blocked', projectId);
  }

  onQuarantine(reason, batchIds = []) {
    for (const id of batchIds) {
      const job = this.db.prepare('SELECT * FROM team_jobs WHERE batch_id = ?').get(id);
      if (!job) continue;
      this.db.prepare("UPDATE team_jobs SET state = 'blocked' WHERE batch_id = ? AND state = 'leased'").run(id);
      this.db.prepare("UPDATE team_designs SET state = 'blocked', reason = ? WHERE project_id = ? AND state IN ('inspecting','building','cleaning','verifying')").run(String(reason).slice(0, 300), job.project_id);
    }
  }

  validateEvidence(operations, actual) {
    if (!Array.isArray(actual) || actual.length !== operations.length || new Set(actual.map(cellKey)).size !== actual.length) throw fault(400, 'INVALID_EVIDENCE', 'Report every assigned cell exactly once.');
    const byCell = new Map(actual.map((entry) => [cellKey(entry), entry]));
    for (const operation of operations) {
      const entry = byCell.get(cellKey(operation));
      const definition = entry && require('minecraft-data')(this.store.world.version)?.blocksByName[entry.block];
      if (!entry || !definition || !['x', 'y', 'z'].every((key) => Number.isSafeInteger(entry[key]) && entry[key] === operation[key]) || entry.solid !== (definition.boundingBox === 'block') || !entry.properties || typeof entry.properties !== 'object' || Array.isArray(entry.properties) || Object.keys(entry.properties).length > 16 || !Object.values(entry.properties).every((value) => typeof value === 'string' && value.length <= 40)) throw fault(400, 'INVALID_EVIDENCE', 'World evidence is incomplete or malformed.');
    }
  }
}

module.exports = { TeamScheduler };
