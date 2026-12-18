'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Vec3 } = require('vec3');
const { setup, cellsInput, world, token, controlToken } = require('./team-fixtures.cjs');
const { compileDesign } = require('../src/team/design-store');
const { BatchExecutor } = require('../src/team/batch-executor');
const { openWorkerProfile } = require('../src/team/worker-identity');
const { cellKey } = require('../src/team/reservations');
const { RECOVERY_SETTLE_MS } = require('../src/team/protocol');
const { createTeamApplication } = require('../src/team/runtime');
const { buildConfig } = require('../src/utils/config');
const { logger } = require('./team-fixtures.cjs');

function floorInput(projectId, width = 8) {
  const blocks = [];
  for (let x = 0; x < width; x++) for (let z = 0; z < width; z++) blocks.push({ dx: x, dy: 0, dz: z, block: 'oak_planks' });
  return cellsInput(projectId, blocks, { width, height: 1, length: width });
}

async function until(f, workers, predicate, rounds = 200) {
  for (let i = 0; i < rounds && !predicate(); i++) await Promise.all(workers.map((worker) => worker.step()));
  assert.ok(predicate(), JSON.stringify(f.store.scheduler.status()));
}

async function partialDisconnect(f, worker, projectId) {
  await until(f, [worker], () => f.store.scheduler.projectStatus(projectId).state === 'building');
  let dropped = false;
  f.simulated.onMutation = ({ bot }) => {
    if (dropped) return;
    dropped = true; f.simulated.onMutation = null;
    setImmediate(() => bot.end());
  };
  await worker.step();
  assert.equal(dropped, true);
  assert.equal(worker.transportEnded, true);
  const source = f.store.db.prepare("SELECT * FROM team_reservations WHERE state = 'quarantined' ORDER BY rowid DESC LIMIT 1").get();
  assert.ok(source);
  return source;
}

test('a disconnected partial batch is scanned before handoff, then only missing cells are built', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(floorInput('handoff'), world); f.store.scheduler.import(plan);
  const old = await f.worker();
  const source = await partialDisconnect(f, old, plan.projectId);
  const mutationsBefore = f.simulated.mutations.length;
  await old.client.flushRetirements();
  const ended = f.store.recovery.status().connections.find((entry) => entry.connectionId === source.connection_id);
  assert.equal(ended.state, 'ended');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells WHERE reservation_id = ?').get(source.id).n > 0, true);
  const next = await f.worker();
  await next.step();
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_jobs WHERE kind = 'recover'").get().n, 0, 'settling cannot be skipped');
  clock = Math.max(source.expires_at, ended.endedAt) + RECOVERY_SETTLE_MS + 1;
  await next.step();
  assert.equal(f.simulated.mutations.length, mutationsBefore, 'read-only audit cannot place or clear');
  assert.equal(f.store.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(source.id).state, 'quarantined');
  await until(f, [next], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(f.store.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(source.id).state, 'recovered');
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).designHash, plan.designHash);
  const places = f.simulated.mutations.filter((entry) => entry.op === 'place');
  assert.equal(places.length, 64);
  assert.equal(new Set(places.map((entry) => cellKey(entry.position))).size, 64);
  assert.throws(() => f.store.reservations.renew({ ...old.client.identity(), assignmentId: source.id, epoch: source.epoch }, old.client.profile.sessionSecret), { code: 'SESSION_EXPIRED' });
  assert.throws(() => old.bot.dig(old.bot.blockAt(new Vec3(0, 1, 0))), { code: 'NO_TEAM_ASSIGNMENT' });
});

test('boss restart preserves geometry/progress, rotates sessions, and consumes old retirement evidence', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(floorInput('boss_restart'), world); f.store.scheduler.import(plan);
  const old = await f.worker();
  const source = await partialDisconnect(f, old, plan.projectId);
  const sessionBefore = old.client.profile.sessionId;
  const nameBefore = old.client.registration.username;
  const bossBefore = f.store.bossId;
  await f.restart();
  assert.equal(f.store.bossId, bossBefore);
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).designHash, plan.designHash);
  await old.client.register(); // replays the old socket-end receipt, then rotates
  assert.notEqual(old.client.profile.sessionId, sessionBefore);
  assert.equal(old.client.registration.username, nameBefore);
  assert.equal(f.store.recovery.status().connections.find((entry) => entry.connectionId === source.connection_id).state, 'ended');
  clock = source.expires_at + RECOVERY_SETTLE_MS + 1;
  const peer = await f.worker();
  await until(f, [peer], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(f.simulated.mutations.filter((entry) => entry.op === 'place').length, 64);
  assert.deepEqual(f.store.scheduler.projectStatus(plan.projectId).origin, plan.origin);
});

test('expiry and stop requests do not prove termination; operator evidence still requires settling and live audit', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(floorInput('unknown_owner', 4), world); f.store.scheduler.import(plan);
  const old = await f.worker();
  await until(f, [old], () => f.store.scheduler.projectStatus(plan.projectId).state === 'building');
  await old.client.reportLive(old.live());
  const envelope = await old.client.nextAssignment(crypto.randomUUID());
  const source = envelope.payload;
  clock = source.expiresAt + RECOVERY_SETTLE_MS + 1;
  f.store.status();
  f.store.recovery.control({ worker: old.client.registration.username, mode: 'stopped' });
  const held = f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells').get().n;
  const peer = await f.worker(); await peer.step();
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_jobs WHERE kind = 'recover'").get().n, 0);
  assert.equal((await old.client.connectionPermit()).ready, false);
  assert.throws(() => f.store.recovery.confirmTermination({ connectionId: source.connectionId, sessionId: old.client.profile.sessionId, workerId: old.client.profile.workerId, confirmedDisconnected: false, evidence: 'Only the lease deadline elapsed.' }), { code: 'TERMINATION_EVIDENCE_REQUIRED' });
  old.bot.end(); // simulate independently establishing termination after a crash
  f.store.recovery.confirmTermination({ connectionId: source.connectionId, sessionId: old.client.profile.sessionId, workerId: old.client.profile.workerId, confirmedDisconnected: true, evidence: 'Worker was stopped and its server connection was independently confirmed closed.' });
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells').get().n, held);
  await peer.step();
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_jobs WHERE kind = 'recover'").get().n, 0);
  clock += RECOVERY_SETTLE_MS + 1;
  await until(f, [peer], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
});

test('four workers contribute and a fifth joins the same design without a planner or site reset', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(floorInput('growing_team', 24), world); f.store.scheduler.import(plan);
  const workers = await Promise.all([f.worker(), f.worker(), f.worker(), f.worker()]);
  await until(f, workers, () => new Set(f.simulated.mutations.map((entry) => entry.username)).size === 4);
  f.store.recovery.capacity({ capacity: 5 });
  const fifth = await f.worker(); await fifth.connect();
  await until(f, [fifth, ...workers], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(new Set(f.simulated.mutations.map((entry) => entry.username)).size, 5);
  assert.equal(f.store.scheduler.status().length, 1);
  assert.equal(f.store.scheduler.status()[0].designHash, plan.designHash);
  assert.equal(f.store.maxActiveWorkers, 5);
  assert.equal(f.simulated.mutations.filter((entry) => entry.op === 'place').length, 24 * 24);
  await f.restart(); assert.equal(f.store.maxActiveWorkers, 5, 'operator capacity survives restart');
});

test('drain finishes the current batch, stop revokes it, and worker controls do not recreate the project', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(floorInput('controls'), world); f.store.scheduler.import(plan);
  const worker = await f.worker();
  await until(f, [worker], () => f.store.scheduler.projectStatus(plan.projectId).state === 'building');
  await worker.client.reportLive(worker.live());
  const lease = await worker.client.nextAssignment(crypto.randomUUID());
  f.store.recovery.control({ worker: worker.client.registration.username, mode: 'draining' });
  await worker.client.heartbeat(); await worker.client.renewAssignment();
  assert.ok(worker.gateway.lease);
  const result = await new BatchExecutor({ bot: worker.bot, gateway: worker.gateway, config: worker.config, reach: async () => {} }).execute();
  await worker.client.reportResults({ ...result, eventId: crypto.randomUUID(), assignmentId: lease.payload.assignmentId, epoch: lease.payload.epoch });
  const count = f.store.reservations.status().reservations.length;
  await worker.step();
  assert.equal(f.store.reservations.status().reservations.length, count);
  f.store.recovery.control({ worker: worker.client.registration.username, mode: 'active' });
  await worker.client.heartbeat(); await worker.step();
  assert.equal(f.store.scheduler.status().length, 1);
  await worker.client.reportLive(worker.live());
  const stopLease = await worker.client.nextAssignment(crypto.randomUUID());
  assert.ok(stopLease);
  f.store.recovery.control({ worker: worker.client.registration.username, mode: 'stopped' });
  await worker.client.heartbeat();
  assert.equal(worker.gateway.signal.aborted, true);
  assert.equal(f.store.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(stopLease.payload.assignmentId).state, 'quarantined');
});

test('a durable worker journal replays connection retirement after a process restart without reusing its session', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-retirement-journal-'));
  const install = path.join(directory, 'installation'); fs.mkdirSync(install);
  let profile = openWorkerProfile({ installationDir: install, root: path.join(directory, 'runtime') });
  t.after(() => { profile.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const f = await setup(t);
  const worker = await f.worker({ profile }); await worker.connect(); await worker.client.reportLive(worker.live());
  const before = { id: profile.workerId, session: profile.sessionId, username: worker.client.registration.username };
  worker.disconnect();
  assert.equal(profile.pendingRetirements().length, 1);
  profile.close(); profile = openWorkerProfile({ installationDir: install, root: path.join(directory, 'runtime') });
  assert.equal(profile.workerId, before.id); assert.notEqual(profile.sessionId, before.session);
  const replacement = await f.worker({ profile });
  assert.equal(replacement.client.registration.username, before.username);
  assert.equal(profile.pendingRetirements().length, 0);
  await replacement.connect(); await replacement.client.reportLive(replacement.live());
  assert.equal(f.store.recovery.status().connections.filter((entry) => entry.state === 'live').length, 1);
});

test('unexpected replacement blocks keep recovered cells quarantined instead of being deleted', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(floorInput('foreign_replacement', 4), world); f.store.scheduler.import(plan);
  const old = await f.worker(); const source = await partialDisconnect(f, old, plan.projectId);
  await old.client.flushRetirements();
  const batch = JSON.parse(f.store.db.prepare('SELECT plan FROM team_batches WHERE id = ?').get(source.batch_id).plan);
  const target = batch.operations[batch.operations.length - 1];
  f.simulated.set(new Vec3(target.x, target.y, target.z), 'diamond_block');
  clock = source.expires_at + RECOVERY_SETTLE_MS + 1;
  const peer = await f.worker();
  await until(f, [peer], () => f.store.recovery.status().cases.some((entry) => entry.state === 'blocked'));
  assert.equal(f.simulated.get(new Vec3(target.x, target.y, target.z)).name, 'diamond_block');
  assert.equal(f.store.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(source.id).state, 'quarantined');
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'blocked');
});

test('operator recovery and worker-control endpoints reject enrollment-only credentials', async (t) => {
  const f = await setup(t);
  const worker = await f.worker();
  const post = (route, secret, body) => fetch(`${f.url}/api/v1/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('team/capacity', token, { capacity: 10 })).status, 403);
  assert.equal((await post('recovery/confirm-termination', token, {})).status, 403);
  assert.equal((await post('team/worker-control', token, { worker: worker.client.registration.username, mode: 'stopped' })).status, 403);
  assert.equal((await post('team/capacity', controlToken, { capacity: 10 })).status, 200);
  assert.equal(f.store.maxActiveWorkers, 10);
  assert.equal((await post('team/capacity', controlToken, { capacity: 0 })).status, 400);
});

test('wrong structural state left by an interrupted placement gets one scoped repair before resuming', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(cellsInput('state_repair', [
    { dx: 0, dy: 0, dz: 0, block: 'stone' },
    { dx: 0, dy: 1, dz: 0, block: 'oak_stairs', properties: { facing: 'north', half: 'bottom', shape: 'straight' } },
  ], { width: 1, height: 2, length: 1 }), world);
  f.store.scheduler.import(plan); const old = await f.worker();
  f.simulated.onMutation = ({ bot, position, block }) => {
    if (block !== 'oak_stairs') return;
    f.simulated.onMutation = null;
    f.simulated.set(position, block, { facing: 'east', half: 'bottom', shape: 'straight' });
    setImmediate(() => bot.end());
  };
  await until(f, [old], () => f.store.reservations.status().reservations.some((row) => row.state === 'quarantined'));
  await old.client.flushRetirements();
  const source = f.store.db.prepare("SELECT * FROM team_reservations WHERE state = 'quarantined'").get();
  clock = source.expires_at + RECOVERY_SETTLE_MS + 1;
  const peer = await f.worker();
  await until(f, [peer], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(f.simulated.get(new Vec3(0, 2, 0)).getProperties().facing, 'north');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_jobs WHERE kind = 'repair_clear'").get().n, 1);
  assert.equal(f.simulated.mutations.filter((row) => row.op === 'clear').length, 1);
});

test('an interrupted door with a missing automatic half is repaired as one reserved pair', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(cellsInput('pair_repair', [
    { dx: 0, dy: 0, dz: 0, block: 'stone' },
    { dx: 0, dy: 1, dz: 0, block: 'oak_door', properties: { facing: 'north', half: 'lower' } },
    { dx: 0, dy: 2, dz: 0, block: 'oak_door', properties: { facing: 'north', half: 'upper' } },
  ], { width: 1, height: 3, length: 1 }), world);
  f.store.scheduler.import(plan); const old = await f.worker();
  f.simulated.onMutation = ({ bot, position, block }) => {
    if (block !== 'oak_door') return;
    f.simulated.onMutation = null; f.simulated.set(position.offset(0, 1, 0), 'air');
    setImmediate(() => bot.end());
  };
  await until(f, [old], () => f.store.reservations.status().reservations.some((row) => row.state === 'quarantined'));
  await old.client.flushRetirements();
  const source = f.store.db.prepare("SELECT * FROM team_reservations WHERE state = 'quarantined'").get();
  clock = source.expires_at + RECOVERY_SETTLE_MS + 1;
  const peer = await f.worker();
  await until(f, [peer], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(f.simulated.get(new Vec3(0, 2, 0)).name, 'oak_door');
  assert.equal(f.simulated.get(new Vec3(0, 3, 0)).name, 'oak_door');
  const repair = f.store.db.prepare("SELECT b.plan FROM team_jobs j JOIN team_batches b ON b.id = j.batch_id WHERE j.kind = 'repair_clear'").get();
  assert.equal(JSON.parse(repair.plan).operations.length, 2);
});

test('read-only recovery still runs when four quarantined owners occupy every construction slot', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock, maxActiveWorkers: 4 });
  const plan = await compileDesign(floorInput('full_quarantine', 16), world); f.store.scheduler.import(plan);
  const owners = await Promise.all([f.worker(), f.worker(), f.worker(), f.worker()]);
  await until(f, owners, () => f.store.scheduler.projectStatus(plan.projectId).state === 'building');
  const leases = [];
  for (const owner of owners) {
    await owner.client.reportLive(owner.live());
    const lease = await owner.client.nextAssignment(crypto.randomUUID());
    assert.ok(lease); leases.push(lease.payload);
  }
  for (const owner of owners) { owner.disconnect(); await owner.client.flushRetirements(); }
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_reservations WHERE state = 'quarantined'").get().n, 4);
  clock = Math.max(...leases.map((lease) => lease.expiresAt)) + RECOVERY_SETTLE_MS + 1;
  const verifier = await f.worker(); await verifier.connect(); await verifier.client.reportLive(verifier.live());
  const audit = await verifier.client.nextAssignment(crypto.randomUUID());
  assert.equal(audit.payload.kind, 'recover');
  assert.ok(audit.payload.sourceEpoch);
  assert.equal(audit.payload.plan.operations.every((operation) => operation.op === 'observe'), true);
  assert.throws(() => verifier.gateway.assertAction('place', audit.payload.plan.operations[0]), { code: 'OUTSIDE_ASSIGNMENT' });
  const evidence = await new BatchExecutor({ bot: verifier.bot, gateway: verifier.gateway, config: verifier.config, reach: async () => {} }).execute();
  await verifier.client.reportResults({ ...evidence, eventId: crypto.randomUUID(), assignmentId: audit.payload.assignmentId, epoch: audit.payload.epoch });
  await until(f, [verifier], () => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(f.store.recovery.status().cases.every((entry) => entry.state === 'done'), true);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells').get().n, 0);
});

test('the application automatically retires, re-enrolls, reconnects and resumes after a boss restart', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-auto-restart-'));
  const install = path.join(root, 'worker'); fs.mkdirSync(install);
  const plan = await compileDesign(floorInput('automatic_restart', 4), world); f.store.scheduler.import(plan);
  let interrupted = false;
  f.simulated.onMutation = ({ bot }) => {
    if (interrupted) return;
    interrupted = true; f.simulated.onMutation = null; setImmediate(() => bot.end());
  };
  const config = buildConfig({ BOT_ROLE: 'worker', BOSS: '', TEAM_ID: 'builders', TEAM_PROFILE_ID: 'auto', TEAM_WORLD_EPOCH: 'test', TEAM_DIMENSION: 'overworld', TEAM_ENROLLMENT_TOKEN: token, TEAM_CONTROL_TOKEN: '',
    COORDINATOR_URL: f.url, MC_HOST: world.host, MC_PORT: String(world.port), MC_VERSION: world.version });
  config.team.installationDir = install;
  const app = await createTeamApplication(config, { root: path.join(root, 'runtime'), logger, fingerprint: 'same-code', createBotImpl: ({ username }) => f.simulated.createBot(username), executorOptions: { reach: async () => {} },
    fetchImpl: (url, options) => { const body = JSON.parse(options.body); if ('waitMs' in body) body.waitMs = 0; return fetch(url, { ...options, body: JSON.stringify(body) }); } });
  t.after(async () => { await app.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  async function waitFor(check, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(check(), JSON.stringify({ app: app.getStatus(), projects: f.store.scheduler.status() }));
  }
  await app.start();
  await waitFor(() => f.store.recovery.status().cases.length > 0);
  const workerId = app.getStatus().workerId;
  const oldSession = f.store.db.prepare('SELECT id FROM worker_sessions WHERE worker_id = ?').get(workerId).id;
  await f.restart();
  await waitFor(() => f.store.recovery.status().connections.some((connection) => connection.state === 'ended'));
  const source = f.store.db.prepare("SELECT * FROM team_reservations WHERE state = 'quarantined'").get();
  clock = Math.max(source.expires_at, clock) + RECOVERY_SETTLE_MS + 1;
  await waitFor(() => f.store.scheduler.projectStatus(plan.projectId).state === 'complete');
  assert.equal(app.getStatus().workerId, workerId);
  const active = f.store.db.prepare("SELECT id FROM worker_sessions WHERE worker_id = ? AND state = 'registered'").get(workerId);
  assert.notEqual(active.id, oldSession);
  assert.equal(f.simulated.mutations.filter((row) => row.op === 'place').length, 16);
  await app.shutdown();
});

test('cancelled work is audited and released without reactivating the retired objective', async (t) => {
  let clock = 1000;
  const f = await setup(t, true, { now: () => clock });
  const plan = await compileDesign(floorInput('cancelled_recovery', 4), world); f.store.scheduler.import(plan);
  const old = await f.worker(); const source = await partialDisconnect(f, old, plan.projectId);
  await old.client.flushRetirements();
  const before = f.simulated.mutations.length;
  f.store.reservations.changeProject({ projectId: plan.projectId, revision: 1, generation: 1, action: 'cancel' });
  clock = source.expires_at + RECOVERY_SETTLE_MS + 1;
  const peer = await f.worker();
  await until(f, [peer], () => f.store.recovery.status().cases.every((item) => item.state === 'done'));
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'cancelled');
  assert.equal(f.store.db.prepare('SELECT state FROM team_reservations WHERE id = ?').get(source.id).state, 'recovered');
  assert.equal(f.simulated.mutations.length, before);
});

test('new protection blocks the saved project without crashing the worker or changing its site', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(floorInput('protected_after_scan', 4), world); f.store.scheduler.import(plan);
  const worker = await f.worker();
  await until(f, [worker], () => f.store.scheduler.projectStatus(plan.projectId).state === 'building');
  f.store.reservations.protect({ regionId: 'player_protection', bounds: { minX: 0, maxX: 0, minY: 1, maxY: 1, minZ: 0, maxZ: 0 } });
  await worker.step();
  assert.equal(worker.connected, true);
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'blocked');
  assert.deepEqual(f.store.scheduler.projectStatus(plan.projectId).origin, plan.origin);
  assert.equal(f.simulated.mutations.length, 0);
});
