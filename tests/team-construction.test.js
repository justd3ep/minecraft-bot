'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { once } = require('node:events');
const { Vec3 } = require('vec3');
const { TeamStore } = require('../src/team/store');
const { compileDesign } = require('../src/team/design-store');
const { createTeamServer } = require('../src/team/api');
const { WorkerClient } = require('../src/team/worker-client');
const { TeamWorkerRuntime } = require('../src/team/worker-runtime');
const { ActionGateway } = require('../src/team/action-gateway');
const { BossPlanner } = require('../src/team/boss-planner');
const { ObjectiveIngress } = require('../src/team/objective-ingress');
const { buildConfig } = require('../src/utils/config');
const { cellKey } = require('../src/team/reservations');
const { defaults, matches } = require('../src/team/placement-policy');

const world = { host: 'localhost', port: 25565, dimension: 'overworld', epoch: 'test', version: '1.21.4' };
const token = 'team-construction-enrollment-credential';
const controlToken = 'team-construction-boss-control-secret';
const registry = require('minecraft-data')(world.version);
const logger = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { setup, cellsInput } = require('./team-fixtures.cjs');

test('two workers build one persisted design through real Mineflayer placement plugins and finish a separate strict scan', async (t) => {
  const f = await setup(t);
  const blocks = [];
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) {
    blocks.push({ dx: x, dy: 0, dz: z, block: 'stone' });
    blocks.push({ dx: x, dy: 4, dz: z, block: 'oak_planks' });
  }
  for (let y = 1; y <= 3; y++) blocks.push({ dx: 0, dy: y, dz: 0, block: 'oak_planks' });
  blocks.push({ dx: 2, dy: 1, dz: 2, block: 'oak_stairs', properties: { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'false' } });
  blocks.push({ dx: 0, dy: 1, dz: 4, block: 'oak_door', properties: { facing: 'north', half: 'lower' } }, { dx: 0, dy: 2, dz: 4, block: 'oak_door', properties: { facing: 'north', half: 'upper' } });
  blocks.push({ dx: 5, dy: 1, dz: 3, block: 'red_bed', properties: { facing: 'north', part: 'foot' } }, { dx: 5, dy: 1, dz: 2, block: 'red_bed', properties: { facing: 'north', part: 'head' } });
  blocks.push({ dx: 6, dy: 1, dz: 6, block: 'chest', properties: { facing: 'north' } }, { dx: 6, dy: 1, dz: 5, block: 'furnace', properties: { facing: 'north' } }, { dx: 5, dy: 1, dz: 6, block: 'crafting_table' });
  blocks.push({ dx: 1, dy: 3, dz: 1, block: 'lantern', properties: { hanging: 'true' } });
  blocks.push({ dx: 0, dy: 1, dz: 1, block: 'oak_planks' }, { dx: 0, dy: 2, dz: 1, block: 'glass_pane', properties: { north: 'true', east: 'false', south: 'false', west: 'false' } });
  blocks.push({ dx: 7, dy: 1, dz: 1, block: 'oak_trapdoor', properties: { facing: 'north', open: 'true' } });
  const plan = await compileDesign(cellsInput('shared_house', blocks, { width: 8, height: 5, length: 8 }), world);
  f.store.scheduler.import(plan);
  const a = await f.worker(); const b = await f.worker();
  for (let round = 0; round < 300; round++) {
    await Promise.all([a.step(), b.step()]);
    const status = f.store.scheduler.projectStatus(plan.projectId);
    if (status.state === 'complete' || status.state === 'blocked') break;
  }
  const status = f.store.scheduler.projectStatus(plan.projectId);
  const failed = f.store.db.prepare("SELECT b.plan, j.evidence FROM team_jobs j JOIN team_batches b ON b.id = j.batch_id WHERE j.state = 'blocked'").all();
  assert.equal(status.state, 'complete', JSON.stringify({ status, failed }));
  assert.equal(status.jobs.some((row) => row.kind === 'verify' && row.state === 'done'), true);
  assert.equal(new Set(f.simulated.mutations.map((entry) => entry.username)).size, 2);
  for (const target of plan.targets) {
    const block = f.simulated.get(new Vec3(target.x, target.y, target.z));
    assert.equal(matches({ block: block.name, properties: block.getProperties() }, target), true, `${cellKey(target)} ${target.block}`);
  }
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_reserved_cells').get().n, 0);
  const source = JSON.parse(f.store.db.prepare('SELECT plan FROM team_designs').get().plan);
  assert.equal(source.origin.x, 0);
  assert.equal(f.store.scheduler.resume({ projectId: plan.projectId }).state, 'complete');
});

test('unapproved site obstacles block before any placement or clearing; resume retains the same design', async (t) => {
  const f = await setup(t);
  const input = cellsInput('blocked_site', [{ dx: 0, dy: 0, dz: 0, block: 'oak_planks' }], { width: 1, height: 1, length: 1 });
  const plan = await compileDesign(input, world); f.store.scheduler.import(plan);
  f.simulated.set(new Vec3(0, 1, 0), 'diamond_block');
  const worker = await f.worker();
  for (let i = 0; i < 10 && f.store.scheduler.projectStatus(plan.projectId).state !== 'blocked'; i++) await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'blocked');
  assert.equal(f.simulated.mutations.length, 0);
  f.simulated.set(new Vec3(0, 1, 0), 'air');
  f.store.scheduler.resume({ projectId: plan.projectId });
  for (let i = 0; i < 20 && f.store.scheduler.projectStatus(plan.projectId).state !== 'complete'; i++) await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'complete');
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).designHash, plan.designHash);
});

test('boss LLM selects one design once; resumption and worker continuation cannot call it again', async (t) => {
  const f = await setup(t, false);
  let calls = 0;
  const planner = new BossPlanner({ store: f.store, config: buildConfig(), logger, llm: { async chatCompletion() { calls++; return { toolCalls: [{ name: 'select_design', arguments: { template: 'platform', width: 3, length: 3, material: 'stone' } }] }; } } });
  const input = { projectId: 'one_plan', origin: { x: 10, y: 1, z: 10 }, instruction: 'build a stone platform here' };
  await planner.plan(input); await planner.plan(input);
  assert.equal(calls, 1);
  assert.equal(f.store.scheduler.status().length, 1);
  assert.deepEqual(f.store.scheduler.status()[0].origin, input.origin);
});

test('source preflight rejects unsafe states and missing paired cells, and design identity cannot change its site', async (t) => {
  const f = await setup(t, false);
  await assert.rejects(compileDesign(cellsInput('bad', [{ dx: 0, dy: 0, dz: 0, block: 'tnt' }], { width: 1, height: 1, length: 1 }), world), { code: 'UNSUPPORTED_TEAM_BLOCK' });
  await assert.rejects(compileDesign(cellsInput('bad', [{ dx: 0, dy: 0, dz: 0, block: 'oak_door', properties: { half: 'lower' } }], { width: 1, height: 2, length: 1 }), world), { code: 'INVALID_PAIR' });
  const input = cellsInput('same', [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], { width: 1, height: 1, length: 1 });
  f.store.scheduler.import(await compileDesign(input, world));
  const changed = await compileDesign({ ...input, origin: { x: 50, y: 1, z: 50 } }, world);
  assert.throws(() => f.store.scheduler.import(changed), { code: 'DESIGN_CONFLICT' });
});

test('a missing block in the final pass blocks completion even after every build batch succeeded', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(cellsInput('truthful', [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], { width: 1, height: 1, length: 1 }), world);
  f.store.scheduler.import(plan); const worker = await f.worker();
  for (let i = 0; i < 10 && f.store.scheduler.projectStatus(plan.projectId).state !== 'verifying'; i++) await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'verifying');
  f.simulated.set(new Vec3(0, 1, 0), 'air');
  await worker.step();
  const status = f.store.scheduler.projectStatus(plan.projectId);
  assert.equal(status.state, 'blocked');
  assert.equal(status.verifiedCells, 0);
  assert.match(status.reason, /verification failed/i);
});

test('results are idempotent, require every live cell, and reject stale reservation epochs', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(cellsInput('evidence', [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], { width: 1, height: 1, length: 1 }), world);
  f.store.scheduler.import(plan); const worker = await f.worker(); await worker.connect();
  await worker.client.reportLive(worker.live());
  const envelope = await worker.client.nextAssignment(crypto.randomUUID());
  const lease = envelope.payload;
  const observations = lease.plan.operations.map((operation) => {
    const block = f.simulated.get(new Vec3(operation.x, operation.y, operation.z));
    return { x: operation.x, y: operation.y, z: operation.z, block: block.name, properties: block.getProperties(), solid: block.boundingBox === 'block' };
  });
  const body = { ...worker.client.identity(), eventId: crypto.randomUUID(), assignmentId: lease.assignmentId, epoch: lease.epoch, connectionId: worker.bot.teamConnectionId, observations, drained: true, barrier: true };
  assert.throws(() => f.store.scheduler.results({ ...body, observations: [], ok: true }, worker.client.profile.sessionSecret), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => f.store.scheduler.results({ ...body, epoch: crypto.randomUUID() }, worker.client.profile.sessionSecret), { code: 'FOREIGN_ASSIGNMENT' });
  worker.gateway.finish();
  const first = f.store.scheduler.results(body, worker.client.profile.sessionSecret);
  assert.deepEqual(f.store.scheduler.results(body, worker.client.profile.sessionSecret), first);
  assert.throws(() => f.store.scheduler.results({ ...body, eventId: crypto.randomUUID() }, worker.client.profile.sessionSecret), { code: 'STALE_RESULT' });
});

test('schematic source is parsed only by the boss and persisted design survives source removal', async (t) => {
  const f = await setup(t);
  const nbt = require('prismarine-nbt');
  const filename = `team_test_${crypto.randomUUID().replace(/-/g, '')}.nbt`;
  const library = require('../src/builder/schematic-library').LIBRARY;
  fs.mkdirSync(library, { recursive: true });
  const file = path.join(library, filename);
  t.after(() => { if (fs.existsSync(file)) fs.unlinkSync(file); });
  fs.writeFileSync(file, nbt.writeUncompressed(nbt.comp({ size: nbt.list(nbt.int([1, 1, 1])), palette: nbt.list(nbt.comp([{ Name: nbt.string('minecraft:stone') }])),
    blocks: nbt.list(nbt.comp([{ pos: nbt.list(nbt.int([0, 0, 0])), state: nbt.int(0) }])) })));
  const plan = await compileDesign({ projectId: 'asset_only_on_boss', origin: { x: 0, y: 1, z: 0 }, source: { kind: 'schematic', filename } }, world);
  f.store.scheduler.import(plan); fs.unlinkSync(file);
  f.store.scheduler.resume({ projectId: plan.projectId });
  const worker = await f.worker();
  for (let i = 0; i < 20 && f.store.scheduler.projectStatus(plan.projectId).state !== 'complete'; i++) await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'complete');
  assert.equal(fs.existsSync(file), false);
});

test('chat objectives are authorized on the boss and deduplicated across workers without teammate loops', async (t) => {
  const f = await setup(t);
  const a = await f.worker(); const b = await f.worker();
  let calls = 0;
  const ingress = new ObjectiveIngress({ store: f.store, logger, config: { chat: { authorizedPlayers: ['Human'], allowAllPlayers: false, prefix: '@suzuu' } }, planner: { async plan() { calls++; await sleep(5); return { saved: true }; } } });
  const request = { ...a.client.identity(), speaker: 'Human', message: '@team build a castle here', origin: { x: 10, y: 1, z: 10 } };
  const first = ingress.submit(request, a.client.profile.sessionSecret);
  const second = ingress.submit({ ...request, ...b.client.identity() }, b.client.profile.sessionSecret);
  assert.equal(first.primary, true); assert.equal(second.primary, false);
  assert.equal(first.objectiveId, second.objectiveId);
  assert.throws(() => ingress.submit({ ...request, speaker: 'Intruder' }, a.client.profile.sessionSecret), { code: 'UNAUTHORIZED_PLAYER' });
  assert.throws(() => ingress.submit({ ...request, speaker: a.client.registration.username }, a.client.profile.sessionSecret), { code: 'TEAMMATE_CHAT' });
  await ingress.close(); assert.equal(calls, 1);
  assert.equal(f.store.status().objectives[0].state, 'accepted');
});

test('an old statistics reply cannot acknowledge a newer server barrier', async (t) => {
  const f = await setup(t); const worker = await f.worker(); await worker.connect();
  const plan = await compileDesign(cellsInput('barriers', [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], { width: 1, height: 1, length: 1 }), world);
  f.store.scheduler.import(plan); await worker.client.reportLive(worker.live()); await worker.client.nextAssignment(crypto.randomUUID());
  // A queued older request must receive the first response. The second response
  // belongs to serverBarrier's own ordered request.
  worker.gateway.statisticsQueue.push({});
  let settled = false;
  const barrier = worker.gateway.serverBarrier(1000).then(() => { settled = true; });
  await sleep(10);
  assert.equal(settled, false);
  worker.bot._client.emit('statistics', {});
  await barrier;
});

test('rotation/mirroring preserves exact paired cells and block-state orientation', async () => {
  const source = cellsInput('rotated', [
    { dx: 0, dy: 0, dz: 0, block: 'oak_door', properties: { half: 'lower', facing: 'north', hinge: 'left' } },
    { dx: 0, dy: 1, dz: 0, block: 'oak_door', properties: { half: 'upper', facing: 'north', hinge: 'left' } },
  ], { width: 2, height: 2, length: 3 });
  const plan = await compileDesign({ ...source, rotation: 90, mirror: 'x' }, world);
  const lower = plan.targets.find((cell) => cell.block === 'oak_door' && cell.properties.half === 'lower');
  const upper = plan.targets.find((cell) => cell.block === 'oak_door' && cell.properties.half === 'upper');
  assert.equal(lower.properties.facing, 'east');
  assert.equal(lower.properties.hinge, 'right');
  assert.equal(upper.x, lower.x); assert.equal(upper.y, lower.y + 1); assert.equal(upper.z, lower.z);
  assert.deepEqual(plan.dimensions, { width: 3, height: 2, length: 2 });
});

test('wrong game mode leaves a worker online for mode changes but grants no assignment', async (t) => {
  const f = await setup(t); const worker = await f.worker(); await worker.connect();
  worker.bot.game.gameMode = 'survival';
  const plan = await compileDesign(cellsInput('creative_only', [{ dx: 0, dy: 0, dz: 0, block: 'stone' }], { width: 1, height: 1, length: 1 }), world);
  f.store.scheduler.import(plan); await worker.step();
  assert.equal(worker.connected, true);
  assert.equal(f.store.reservations.status().reservations.length, 0);
  assert.equal(f.simulated.mutations.length, 0);
  worker.bot.game.gameMode = 'creative';
  await worker.step();
  assert.ok(f.store.reservations.status().reservations.length > 0);
});

test('boss plans bounded temporary supports and removes only its own supports before final air verification', async (t) => {
  const f = await setup(t);
  const input = cellsInput('temporary', [{ dx: 0, dy: 3, dz: 0, block: 'stone' }], { width: 1, height: 4, length: 1 });
  const plan = await compileDesign(input, world); f.store.scheduler.import(plan);
  const worker = await f.worker();
  for (let i = 0; i < 50 && !['complete', 'blocked'].includes(f.store.scheduler.projectStatus(plan.projectId).state); i++) await worker.step();
  const status = f.store.scheduler.projectStatus(plan.projectId);
  assert.equal(status.state, 'complete', JSON.stringify(status));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_temporary_cells').get().n, 3);
  assert.equal(f.simulated.mutations.filter((entry) => entry.op === 'clear').length, 3);
  for (let y = 1; y <= 3; y++) assert.equal(f.simulated.get(new Vec3(0, y, 0)).name, 'air');
  assert.equal(f.simulated.get(new Vec3(0, 4, 0)).name, 'stone');
});

test('changed temporary supports are retained and block cleanup instead of deleting a player replacement', async (t) => {
  const f = await setup(t);
  const plan = await compileDesign(cellsInput('changed_support', [{ dx: 0, dy: 2, dz: 0, block: 'stone' }], { width: 1, height: 3, length: 1 }), world);
  f.store.scheduler.import(plan); const worker = await f.worker();
  for (let i = 0; i < 30 && f.store.scheduler.projectStatus(plan.projectId).state !== 'cleaning'; i++) await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'cleaning');
  f.simulated.set(new Vec3(0, 2, 0), 'diamond_block');
  await worker.step();
  assert.equal(f.store.scheduler.projectStatus(plan.projectId).state, 'blocked');
  assert.equal(f.simulated.get(new Vec3(0, 2, 0)).name, 'diamond_block');
});

test('the boss terminal accepts a plain build instruction without trying to parse it as JSON', async (t) => {
  const { PassThrough } = require('node:stream');
  const source = new PassThrough(); const output = new PassThrough();
  let resolve;
  const received = new Promise((done) => { resolve = done; });
  const terminal = require('../src/team/boss-terminal').startBossTerminal({ store: {}, logger, inputStream: source, outputStream: output,
    planner: { async plan(input) { resolve(input); return { state: 'inspecting' }; } } });
  t.after(() => { terminal.close(); source.destroy(); output.destroy(); });
  source.write('build a small stone house here\n');
  const input = await Promise.race([received, sleep(1000).then(() => { throw new Error('Plain terminal objective did not reach the planner'); })]);
  assert.equal(input.instruction, 'build a small stone house here');
});
