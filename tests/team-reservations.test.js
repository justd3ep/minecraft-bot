'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { TeamStore } = require('../src/team/store');
const { ActionGateway } = require('../src/team/action-gateway');
const { createTeamServer } = require('../src/team/api');
const { WorkerClient } = require('../src/team/worker-client');
const { PROTOCOL_VERSION, LEASE_MS, STOP_MARGIN_MS } = require('../src/team/protocol');

const world = { host: 'localhost', port: 25565, dimension: 'overworld', epoch: 'default', version: false };
const fingerprint = 'current';
const token = 'worker-enrollment-credential-123456';
const controlToken = 'boss-only-control-credential-987654';
const clear = (x, y = 70, z = 0) => ({ op: 'clear', x, y, z });
const place = (x, y = 70, z = 0) => ({ op: 'place', x, y, z, block: 'stone', properties: {} });

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-reservations-'));
  const file = path.join(directory, 'team.db');
  let clock = 100;
  let store = new TeamStore(file, { teamId: 'builders', world, fingerprint, now: () => clock, ...options });
  const gateways = [];
  t.after(async () => {
    for (const gateway of gateways) await gateway.stopAndDrain();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const api = {
    get store() { return store; },
    setTime(value) { clock = value; },
    restart() { store.close(); store = new TeamStore(file, { teamId: 'builders', world, fingerprint, now: () => clock, ...options }); },
    worker() {
      const request = { teamId: 'builders', protocolVersion: PROTOCOL_VERSION, fingerprint, expectedWorld: world,
        workerId: crypto.randomUUID(), workerSecret: crypto.randomBytes(32).toString('hex'),
        sessionId: crypto.randomUUID(), sessionSecret: crypto.randomBytes(32).toString('hex') };
      const response = store.register(request);
      const identity = { bossId: store.bossId, teamId: 'builders', workerId: request.workerId, sessionId: request.sessionId };
      return { request, identity, response,
        claim(batchId, requestId = crypto.randomUUID()) { return store.reservations.claim({ ...identity, batchId, requestId }, request.sessionSecret); },
        renew(envelope) { return store.reservations.renew({ ...identity, assignmentId: envelope.payload.assignmentId, epoch: envelope.payload.epoch }, request.sessionSecret); },
        stopped(envelope, drained = true) { return store.reservations.stopped({ ...identity, assignmentId: envelope.payload.assignmentId, epoch: envelope.payload.epoch, drained }, request.sessionSecret); },
        gateway(envelope, now = () => 0) {
          const gateway = new ActionGateway({ identity, world, authorityKey: response.authorityKey, now });
          gateways.push(gateway);
          if (envelope) gateway.acceptLease(envelope, 0);
          return gateway;
        },
      };
    },
    batch(id, operations, { projectId = 'house', gameMode = 'creative', reserveCells = [] } = {}) {
      const project = store.reservations.createProject({ projectId, gameMode });
      store.reservations.createBatch({ projectId, batchId: id, revision: project.revision, generation: project.generation, operations, reserveCells });
    },
  };
  return api;
}

function bot() {
  const result = new EventEmitter();
  result.game = { gameMode: 'creative', dimension: 'overworld' };
  result.heldItem = { name: 'stone' };
  result.controlState = { sneak: true };
  result.registry = { blocksByName: { stone: { boundingBox: 'block', states: [] }, oak_door: { boundingBox: 'block', states: [{ name: 'half' }] } } };
  result.packets = [];
  result._client = { write(name, data) { result.packets.push({ name, data }); }, end() { result.ended = true; } };
  result.clearControlStates = () => { result.controlsStopped = true; };
  result.stopDigging = () => result._client.write('block_dig', { status: 1, location: { x: 0, y: 0, z: 0 } });
  result.dig = async (block) => result._client.write('block_dig', { status: 0, location: block.position });
  result.placeBlock = async (reference, face) => result._placeBlockWithOptions(reference, face);
  result._placeBlockWithOptions = async (reference, face) => result._genericPlace(reference, face);
  result._genericPlace = async (reference, face) => result._client.write('block_place', { location: reference.position, direction: face.y === 1 ? 1 : 0 });
  result.activateBlock = async (block) => result._client.write('block_place', { location: block.position, direction: 1 });
  result.attack = () => result._client.write('use_entity', {});
  result.activateItem = () => result._client.write('use_item', {});
  return result;
}

test('claims are atomic and idempotent; target, support, and access conflicts keep other batches unclaimed', (t) => {
  const f = fixture(t);
  const a = f.worker(); const b = f.worker();
  f.batch('wall', [place(1)], { reserveCells: [{ x: 1, y: 69, z: 0 }] });
  f.batch('clear-support', [clear(1, 69)]);
  f.batch('far', [clear(20)]);
  const requestId = crypto.randomUUID();
  const first = a.claim('wall', requestId);
  assert.deepEqual(a.claim('wall', requestId), first);
  assert.throws(() => b.claim('wall'), { code: 'RESERVATION_CONFLICT' });
  assert.throws(() => b.claim('clear-support'), { code: 'RESERVATION_CONFLICT' });
  assert.throws(() => a.claim('far'), { code: 'WORKER_BUSY' });
  b.claim('far');
  assert.equal(f.store.reservations.status().reservations.length, 2);
});

test('foreign/shared protection cannot be bypassed by break authorization; own protection still requires exact cells', (t) => {
  const f = fixture(t);
  const a = f.worker();
  f.batch('clear-house', [clear(2)]);
  f.store.reservations.createProject({ projectId: 'tower', gameMode: 'creative' });
  f.store.reservations.protect({ regionId: 'tower', ownerProjectId: 'tower', bounds: { minX: 0, maxX: 3, minY: 60, maxY: 80, minZ: 0, maxZ: 3 } });
  assert.throws(() => f.store.reservations.claim({ ...a.identity, requestId: crypto.randomUUID(), batchId: 'clear-house', authorizedStructureBreak: true }, a.request.sessionSecret), { code: 'PROTECTED_REGION' });
  f.batch('tower-maintenance', [clear(2)], { projectId: 'tower' });
  const gateway = a.gateway(a.claim('tower-maintenance'));
  assert.equal(gateway.assertAction('clear', { x: 2, y: 70, z: 0 }).op, 'clear');
  assert.throws(() => gateway.assertAction('clear', { x: 3, y: 70, z: 0 }), { code: 'OUTSIDE_ASSIGNMENT' });
});

test('workers cannot define new batches or expand immutable authorized plans', (t) => {
  const f = fixture(t);
  f.batch('wall', [place(1)]);
  assert.throws(() => f.worker().claim('imagined-batch'), { code: 'UNKNOWN_BATCH' });
  assert.throws(() => f.batch('wall', [place(2)]), { code: 'BATCH_CONFLICT' });
  assert.throws(() => f.batch('fractional', [clear(1.5)]), { code: 'INVALID_CELL' });
  assert.throws(() => f.batch('duplicates', [place(1), clear(1)]), { code: 'INVALID_OPERATION' });
});

test('lease expiry quarantines cells and capacity; a stop acknowledgement is not proof of live verification', (t) => {
  const f = fixture(t, { maxActiveWorkers: 1 });
  const a = f.worker(); const b = f.worker();
  f.batch('wall', [place(1)]); f.batch('other', [place(30)]);
  const lease = a.claim('wall');
  f.setTime(100 + LEASE_MS);
  assert.throws(() => a.renew(lease), { code: 'LEASE_REVOKED' });
  assert.throws(() => b.claim('other'), { code: 'TEAM_CAPACITY' });
  assert.equal(a.stopped(lease).releaseReady, false);
  assert.equal(a.stopped(lease).requiresLiveVerification, true);
  assert.equal(f.store.reservations.status().reservations[0].state, 'quarantined');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells').get().n, 1);
});

test('cancellation and revision changes fence claims and renewals while retaining old reservations', (t) => {
  const f = fixture(t);
  const a = f.worker();
  f.batch('old', [clear(1)]);
  const lease = a.claim('old');
  f.store.reservations.changeProject({ projectId: 'house', revision: 1, generation: 1, action: 'revise' });
  assert.throws(() => a.renew(lease), { code: 'LEASE_REVOKED' });
  assert.throws(() => f.worker().claim('old'), { code: 'STALE_PROJECT' });
  assert.equal(f.store.heartbeat(a.identity, a.request.sessionSecret).revocations[0].assignmentId, lease.payload.assignmentId);
  f.batch('new', [clear(1)]);
  assert.throws(() => f.worker().claim('new'), { code: 'RESERVATION_CONFLICT' });
  f.store.reservations.changeProject({ projectId: 'house', revision: 2, generation: 2, action: 'cancel' });
  assert.throws(() => f.worker().claim('new'), { code: 'STALE_PROJECT' });
});

test('new shared protection revokes a live overlapping assignment', (t) => {
  const f = fixture(t);
  const a = f.worker();
  f.batch('wall', [place(1)]);
  const lease = a.claim('wall');
  f.store.reservations.protect({ regionId: 'player', bounds: { minX: 1, maxX: 1, minY: 70, maxY: 70, minZ: 0, maxZ: 0 } });
  assert.throws(() => a.renew(lease), { code: 'LEASE_REVOKED' });
  assert.match(f.store.reservations.notices(a.identity.sessionId)[0].reason, /protection/);
});

test('boss restart invalidates reservation sessions without freeing their cells', (t) => {
  const f = fixture(t);
  const a = f.worker();
  f.batch('wall', [clear(1)]);
  const lease = a.claim('wall');
  const key = a.response.authorityKey;
  f.restart();
  assert.equal(f.store.reservations.publicKey, key);
  assert.throws(() => a.renew(lease), { code: 'SESSION_EXPIRED' });
  assert.equal(f.store.reservations.status().reservations[0].state, 'quarantined');
  assert.throws(() => f.worker().claim('wall'), { code: 'RESERVATION_CONFLICT' });
  assert.equal(a.stopped(lease).state, 'quarantined');
});

test('signed snapshots reject tampering, wrong sessions/worlds, replay, and delayed responses', (t) => {
  const f = fixture(t);
  const a = f.worker(); const b = f.worker();
  f.batch('wall', [clear(1)]);
  const lease = a.claim('wall');
  const changed = JSON.parse(JSON.stringify(lease));
  changed.payload.plan.operations[0].x = 99;
  assert.throws(() => a.gateway(changed), { code: 'INVALID_LEASE_SIGNATURE' });
  assert.throws(() => b.gateway(lease), { code: 'LEASE_CONTEXT_CHANGED' });
  const gateway = a.gateway(lease);
  assert.throws(() => gateway.acceptLease(lease, 0), { code: 'STALE_LEASE' });
  const late = a.gateway(null, () => LEASE_MS);
  assert.throws(() => late.acceptLease(lease, 0), { code: 'STALE_LEASE' });
  const wrongWorld = new ActionGateway({ identity: a.identity, world: { ...world, epoch: 'new-world' }, authorityKey: a.response.authorityKey });
  assert.throws(() => wrongWorld.acceptLease(lease, performance.now()), { code: 'LEASE_CONTEXT_CHANGED' });
});

test('direct dig and nested placement APIs require exact action/target and reserved reference cells', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('build', [clear(1), place(3)], { reserveCells: [{ x: 3, y: 69, z: 0 }] });
  const gateway = a.gateway(a.claim('build')); const targetBot = bot(); gateway.attach(targetBot);
  await targetBot.dig({ position: { x: 1, y: 70, z: 0 } });
  await targetBot.placeBlock({ position: { x: 3, y: 69, z: 0 } }, { x: 0, y: 1, z: 0 });
  assert.equal(targetBot.packets.filter((packet) => packet.name === 'block_place').length, 1);
  assert.throws(() => targetBot.dig({ position: { x: 3, y: 70, z: 0 } }), { code: 'OUTSIDE_ASSIGNMENT' });
  assert.throws(() => targetBot._placeBlockWithOptions({ position: { x: 3, y: 71, z: 0 } }, { x: 0, y: -1, z: 0 }), { code: 'UNRESERVED_SUPPORT' });
  assert.throws(() => targetBot.dig({ position: { x: 99, y: 70, z: 0 } }), { code: 'OUTSIDE_ASSIGNMENT' });
  assert.throws(() => targetBot.attack({}), { code: 'UNSUPPORTED_TEAM_ACTION' });
  assert.throws(() => targetBot.activateItem(), { code: 'UNSUPPORTED_TEAM_ACTION' });
  assert.throws(() => targetBot._client.write('block_dig', { status: 0, location: { x: 1, y: 70, z: 0 } }), { code: 'UNSCOPED_MUTATION' });
  assert.throws(() => targetBot._client.write('use_item', {}), { code: 'UNSCOPED_MUTATION' });
});

test('wire fence blocks a captured raw mutation and a delayed callback after revocation', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const lease = a.claim('clear'); const gateway = a.gateway(lease); const targetBot = bot();
  const capturedDig = targetBot.dig;
  let finish;
  targetBot.dig = async (block) => new Promise((resolve, reject) => {
    finish = () => { try { targetBot._client.write('block_dig', { status: 2, location: block.position }); resolve(); } catch (error) { reject(error); } };
  });
  gateway.attach(targetBot);
  await assert.rejects(capturedDig({ position: { x: 1, y: 70, z: 0 } }), { code: 'UNSCOPED_MUTATION' });
  const pending = targetBot.dig({ position: { x: 1, y: 70, z: 0 } });
  await Promise.resolve();
  gateway.revoke('cancelled');
  finish();
  await assert.rejects(pending, { code: 'NO_TEAM_ASSIGNMENT' });
  assert.equal(targetBot.packets.filter((packet) => packet.data.status === 2).length, 0);
  assert.equal(targetBot.controlsStopped, true);
  assert.equal(targetBot.ended, true);
  assert.equal((await gateway.stopAndDrain()).drained, true);
  assert.throws(() => gateway.acceptLease(a.renew(lease), 0), { code: 'STALE_LEASE' });
});

test('lease deadlines and live mode/dimension changes abort pending authorization', (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const lease = a.claim('clear'); let now = 0;
  const gateway = a.gateway(lease, () => now); gateway.attach(bot());
  now = LEASE_MS - STOP_MARGIN_MS;
  assert.throws(() => gateway.assertAction('clear', { x: 1, y: 70, z: 0 }), { code: 'LEASE_EXPIRED' });
  assert.equal(gateway.signal.aborted, true);
  const other = a.gateway(lease); const targetBot = bot(); other.attach(targetBot);
  targetBot.game.dimension = 'the_nether'; targetBot.emit('game');
  assert.equal(other.signal.aborted, true);
});

test('renewal extends only the signed lease and cannot reset an accepted response deadline', (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const lease = a.claim('clear'); let now = 0;
  const gateway = a.gateway(lease, () => now);
  now = 1000; f.setTime(1100);
  const renewed = a.renew(lease);
  gateway.acceptLease(renewed, 1000);
  assert.equal(gateway.deadline, 1000 + LEASE_MS - STOP_MARGIN_MS);
  assert.throws(() => gateway.acceptLease(renewed, 2000), { code: 'INVALID_LEASE_TIME' });
  assert.throws(() => gateway.acceptLease(renewed, 1000), { code: 'STALE_LEASE' });
});

test('a retried claim uses remaining server time and cannot restart the original lease duration', (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const requestId = crypto.randomUUID();
  const first = a.claim('clear', requestId);
  f.setTime(4100);
  const retry = a.claim('clear', requestId);
  assert.equal(retry.payload.assignmentId, first.payload.assignmentId);
  assert.equal(retry.payload.expiresAt, first.payload.expiresAt);
  assert.equal(retry.payload.serverNow, 4100);
  const gateway = a.gateway(null, () => 4000);
  gateway.acceptLease(retry, 4000);
  assert.equal(gateway.deadline, LEASE_MS - STOP_MARGIN_MS);
});

test('lease renewal never extends authority beyond the worker session heartbeat deadline', (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  let lease = a.claim('clear');
  for (const elapsed of [7000, 14000, 21000, 28000]) {
    f.setTime(100 + elapsed);
    lease = a.renew(lease);
  }
  assert.equal(lease.payload.expiresAt, 30100);
  assert.equal(lease.payload.expiresAt - lease.payload.serverNow, 2000);
});

test('offhand packets and altered packet targets are rejected inside an otherwise authorized call', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('build', [place(1), clear(5)], { reserveCells: [{ x: 1, y: 69, z: 0 }] });
  const gateway = a.gateway(a.claim('build')); const targetBot = bot();
  targetBot._genericPlace = async (reference) => targetBot._client.write('block_place', { location: reference.position, direction: 1, hand: 1 });
  targetBot.dig = async () => targetBot._client.write('block_dig', { status: 0, location: { x: 200, y: 70, z: 0 } });
  gateway.attach(targetBot);
  await assert.rejects(targetBot.placeBlock({ position: { x: 1, y: 69, z: 0 } }, { x: 0, y: 1, z: 0 }), { code: 'UNSUPPORTED_OFFHAND' });
  await assert.rejects(targetBot.dig({ position: { x: 5, y: 70, z: 0 } }), { code: 'TEAM_PACKET_BLOCKED' });
  assert.equal(targetBot.packets.length, 0);
});

test('a pending operation that cannot drain never produces a stopped-and-verified handoff', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const lease = a.claim('clear'); const gateway = a.gateway(lease); const targetBot = bot();
  let finish;
  targetBot.dig = () => new Promise((resolve) => { finish = resolve; });
  gateway.attach(targetBot);
  const pending = targetBot.dig({ position: { x: 1, y: 70, z: 0 } });
  await Promise.resolve();
  const stopped = await gateway.stopAndDrain(5);
  assert.equal(stopped.drained, false);
  assert.equal(a.stopped(lease, stopped.drained).releaseReady, false);
  assert.equal(f.store.reservations.status().reservations[0].stoppedAt, null);
  finish(); await pending;
});

test('wrong held blocks and multi-cell or stateful placement are rejected before packets are sent', (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('build', [place(1)], { reserveCells: [{ x: 1, y: 69, z: 0 }] });
  const gateway = a.gateway(a.claim('build')); const targetBot = bot(); gateway.attach(targetBot);
  targetBot.heldItem.name = 'oak_door';
  assert.throws(() => targetBot.placeBlock({ position: { x: 1, y: 69, z: 0 } }, { x: 0, y: 1, z: 0 }), { code: 'UNSUPPORTED_TEAM_PLACEMENT' });
  assert.equal(targetBot.packets.length, 0);
});

test('HTTP control credentials are separate; concurrent worker claims have exactly one winner', async (t) => {
  const f = fixture(t);
  const server = createTeamServer({ store: f.store, enrollmentToken: token, controlToken });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/v1/`;
  try {
    const post = (route, secret, body) => fetch(`${url}${route}`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('safety/projects', token, { projectId: 'house', gameMode: 'creative' })).status, 403);
    assert.equal((await post('safety/projects', controlToken, { projectId: 'house', gameMode: 'creative' })).status, 200);
    f.batch('one', [clear(1)]); f.batch('two', [clear(1)]);
    const a = f.worker(); const b = f.worker();
    const results = await Promise.all([post('assignments/claim', a.request.sessionSecret, { ...a.identity, batchId: 'one', requestId: crypto.randomUUID() }),
      post('assignments/claim', b.request.sessionSecret, { ...b.identity, batchId: 'two', requestId: crypto.randomUUID() })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const winner = await results.find((r) => r.status === 200).json();
    const loser = winner.payload.workerId === a.identity.workerId ? b : a;
    assert.equal((await post('assignments/renew', loser.request.sessionSecret, { ...loser.identity, assignmentId: winner.payload.assignmentId, epoch: winner.payload.epoch })).status, 403);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('worker client revokes its gateway immediately on coordinator contact failure', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const gateway = a.gateway(a.claim('clear'));
  const client = new WorkerClient({ config: { team: { teamId: 'builders', url: 'http://127.0.0.1:1' } },
    profile: { workerId: a.request.workerId, sessionId: a.request.sessionId, sessionSecret: a.request.sessionSecret }, fingerprint,
    fetchImpl: async () => { throw new Error('offline'); } });
  client.registration = a.response; client.attachGateway(gateway);
  await assert.rejects(client.heartbeat(), /offline/);
  assert.equal(gateway.signal.aborted, true);
  assert.equal(gateway.lease, null);
});

test('worker HTTP client applies signed claims and acknowledges a cancellation after draining', async (t) => {
  const f = fixture(t); const a = f.worker();
  f.batch('clear', [clear(1)]);
  const server = createTeamServer({ store: f.store, enrollmentToken: token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const gateway = a.gateway(null, () => performance.now());
  const client = new WorkerClient({ config: { team: { teamId: 'builders', url: `http://127.0.0.1:${server.address().port}` } },
    profile: { workerId: a.request.workerId, sessionId: a.request.sessionId, sessionSecret: a.request.sessionSecret }, fingerprint });
  client.registration = a.response; client.attachGateway(gateway);
  try {
    const lease = await client.claimBatch('clear', crypto.randomUUID());
    assert.equal(gateway.lease.assignmentId, lease.payload.assignmentId);
    f.store.reservations.revoke({ assignmentId: lease.payload.assignmentId });
    await client.heartbeat();
    assert.equal(gateway.signal.aborted, true);
    assert.equal(f.store.reservations.status().reservations[0].stoppedAt, 100);
    assert.equal(f.store.reservations.status().reservations[0].state, 'quarantined');
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('team roles cannot bypass the assignment runtime through standalone tools or connections', async () => {
  const { ToolRegistry } = require('../src/tools/registry');
  const { BotConnectionManager } = require('../src/bot/connection');
  const config = { team: { role: 'worker' } };
  const registry = new ToolRegistry({ config });
  let executed = false;
  registry.register({ name: 'mutate', parameters: { type: 'object' }, requiresBot: false, execute: () => { executed = true; } });
  assert.equal((await registry.executeTool('mutate', {})).errorCode, 'TEAM_EXECUTION_DISABLED');
  assert.equal(executed, false);
  const connection = new BotConnectionManager({ config, createBotImpl: () => { throw new Error('Must never create a Minecraft connection'); } });
  await assert.rejects(connection.connect(), { code: 'TEAM_EXECUTION_DISABLED' });
});
