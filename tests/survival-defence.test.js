'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const data = require('minecraft-data')('1.21.4');
const { buildConfig } = require('../src/utils/config');
const { SurvivalManager } = require('../src/survival/survival-manager');
const { evaluateSurvivalState } = require('../src/utils/safety');
const { createCombatTools } = require('../src/tools/combat');
const { createPerceptionTools } = require('../src/tools/perception');
const { ToolRegistry } = require('../src/tools/registry');
const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');
const { fleeThreats } = require('../src/survival/escape');
const { urgentThreats, escapeCandidates, clearEscapeCorridor } = require('../src/survival/threats');

function fixture(env = {}) {
  const config = buildConfig(env);
  const items = [];
  const calls = [];
  const controls = {};
  const bot = Object.assign(new EventEmitter(), {
    registry: data, health: 20, food: 20, game: { gameMode: 'survival' },
    entity: { position: new Vec3(0.5, 64, 0.5), height: 1.8 }, entities: {},
    inventory: { slots: Array(46).fill(null), items: () => items },
    blockAt: p => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
    lookAt: async p => { calls.push({ tool: 'look', point: p }); },
    setControlState: (name, value) => { controls[name] = value; },
    activateItem: () => { controls.shield = true; }, deactivateItem: () => { controls.shield = false; },
    equip: async (item, destination) => { if (destination === 'off-hand') bot.inventory.slots[45] = item; else bot.heldItem = item; },
  });
  bot.pathfinder = {
    movements: { canDig: true, allowSprinting: false, allow1by1towers: true }, setGoal() {},
    setMovements(movements) { this.movements = movements; },
    async goto(goal) { calls.push({ tool: 'path', goal }); bot.entity.position = new Vec3(goal.x, 64, goal.z); },
  };
  bot.pvp = {
    forceStop() { if (this.target) { this.target = null; bot.emit('stoppedAttacking'); } },
    async attack(entity) { this.target = entity; },
  };
  const registry = { async executeTool(tool, args) {
    calls.push({ tool, args });
    if (tool === 'flee') bot.entity.position = new Vec3(-32, 64, 0);
    if (tool === 'attack_entity') delete bot.entities[args.entityId];
    return { ok: true };
  } };
  const manager = new SurvivalManager({ config, registry });
  manager.taskManager = {
    activeTask: null, async beginEmergency() { calls.push({ tool: 'pause' }); return 'original-project'; },
    endEmergency(id, { safe }) { calls.push({ tool: 'resume', id, safe }); }, _processNext() {},
  };
  const mob = (name, x, z = 0.5, id = 1) => (bot.entities[id] = { id, name, type: 'hostile', position: new Vec3(x, 64, z), height: 1.8 });
  const give = name => items.push({ name, type: data.itemsByName[name].id, slot: 9 + items.length, count: 1 });
  return { config, bot, items, calls, controls, registry, manager, mob, give };
}

test('48 and 64 block surveys pass schema validation and reach the requested loaded search radius', async () => {
  const f = fixture(); const scanned = [];
  f.bot.findBlocks = ({ maxDistance }) => { scanned.push(maxDistance); return []; };
  const registry = new ToolRegistry({ config: f.config });
  registry.registerMany(createPerceptionTools({ config: f.config }));
  for (const radius of [48, 64]) {
    const result = await registry.executeTool('look_around', { radius }, { bot: f.bot });
    assert.equal(result.ok, true, result.error);
  }
  assert.deepEqual(scanned, [48, 64]);
});

test('unarmed healthy bot pauses work and retreats from a skeleton before critical health', async () => {
  const f = fixture(); const skeleton = f.mob('skeleton', 19);
  const result = await f.manager.handleAttacked(f.bot, { attacker: skeleton, proactive: true });
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls.map(c => c.tool), ['pause', 'flee', 'resume']);
  assert.equal(f.calls[1].args.preferBase, false);
  assert.equal(f.calls[2].id, 'original-project');
  assert.equal(f.calls[2].safe, true);
});

test('armed shield user defends against a skeleton; an approaching creeper takes priority', async () => {
  const f = fixture(); f.give('stone_axe'); f.give('shield');
  const skeleton = f.mob('skeleton', 15);
  await f.manager.handleAttacked(f.bot, { attacker: skeleton, proactive: true });
  assert.ok(f.calls.some(c => c.tool === 'attack_entity'));
  assert.equal(f.bot.inventory.slots[45].name, 'shield');
  const g = fixture(); g.give('diamond_sword'); g.give('shield');
  g.mob('skeleton', 7); const creeper = g.mob('creeper', 6, 0.5, 2);
  await g.manager.handleAttacked(g.bot, { attacker: creeper, proactive: true });
  assert.ok(g.calls.some(c => c.tool === 'flee'));
  assert.ok(!g.calls.some(c => c.tool === 'attack_entity'));
});

test('failed or ineffective escape never resumes an endangered project or starts eating', async () => {
  for (const ok of [false, true]) {
    const f = fixture(); f.mob('creeper', 4); f.bot.food = 12; f.give('cooked_beef');
    f.registry.executeTool = async tool => { f.calls.push({ tool }); return { ok }; };
    const result = await f.manager.handleAttacked(f.bot, { proactive: true });
    assert.equal(result.ok, false);
    assert.ok(!f.calls.some(c => c.tool === 'eat_food'));
    assert.equal(f.calls.find(c => c.tool === 'resume').safe, false);
  }
});

test('a checked creeper escape starts while a slow task is still pausing', async () => {
  const f = fixture(); f.mob('creeper', 3);
  let release;
  f.manager.taskManager.beginEmergency = () => new Promise(resolve => { release = resolve; });
  const pending = f.manager.handleAttacked(f.bot, { proactive: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controls.forward, true);
  assert.equal(f.controls.sprint, true);
  release('original-project');
  await pending;
  assert.equal(f.controls.forward, false);
});

test('disabling hostile attacks still allows evasion and Creative mode leaves mobs alone', async () => {
  const f = fixture({ ALLOW_HOSTILE_COMBAT: 'false' }); f.give('diamond_sword'); f.mob('skeleton', 4);
  await f.manager.handleAttacked(f.bot, { proactive: true });
  assert.ok(f.calls.some(c => c.tool === 'flee'));
  assert.ok(!f.calls.some(c => c.tool === 'attack_entity'));
  const g = fixture(); g.bot.game.gameMode = 'creative'; g.mob('creeper', 2);
  await g.manager.handleAttacked(g.bot, { proactive: true });
  assert.equal(g.calls.length, 0);
});

test('SmartBrain detects ranged danger without a prior hurt event and ignores blocked or neutral mobs', async () => {
  const f = fixture(); f.mob('skeleton', 22);
  let responses = 0;
  const brain = createDefaultSmartBrain({ config: f.config, survivalManager: { async handleAttacked() { responses++; } } });
  brain.attachBot(f.bot); brain.tick(10000, { force: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses, 1);
  brain.detachBot();
  f.bot.world = { raycast: () => ({ name: 'stone' }) };
  assert.equal(urgentThreats(f.bot, evaluateSurvivalState(f.bot, f.config)).length, 0);
  f.bot.entities = {}; f.mob('enderman', 2); delete f.bot.world;
  assert.equal(urgentThreats(f.bot, evaluateSurvivalState(f.bot, f.config)).length, 0);
});

test('escape corridor checks reject walls, lava, water and unobserved ground', () => {
  for (const blocker of ['stone', 'lava', 'water', null]) {
    const f = fixture(); const flat = f.bot.blockAt;
    f.bot.blockAt = p => p.x >= 2 && p.x <= 3 && p.y === 64 ? (blocker ? { name: blocker, boundingBox: blocker === 'stone' ? 'block' : 'empty' } : null) : flat(p);
    assert.equal(clearEscapeCorridor(f.bot, new Vec3(5, 64, 0.5)), false);
  }
  const f = fixture(); f.mob('creeper', 3);
  const candidates = escapeCandidates(f.bot, evaluateSurvivalState(f.bot, f.config).nearbyHostiles, 12);
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every(c => c.point.distanceTo(f.bot.entities[1].position) > 4));
});

test('escape verifies movement and safety, avoids an unsafe base, and restores movement settings', async () => {
  const f = fixture(); f.mob('creeper', 3);
  const original = f.bot.pathfinder.movements;
  const result = await fleeThreats(f.bot, f.config, { getBaseLocation: () => ({ x: 8, y: 64, z: 0 }) });
  assert.equal(result.ok, true);
  assert.ok(result.distanceMoved >= 2);
  assert.equal(f.bot.pathfinder.movements, original);
  assert.equal(f.controls.forward, false);
  assert.equal(f.controls.sprint, false);
  assert.ok(!f.calls.filter(c => c.tool === 'path').some(c => c.goal.x === 8 && c.goal.z === 0));
});

test('blocked path is reported as a failed escape, with no invented movement', async () => {
  const f = fixture(); f.mob('creeper', 3);
  f.bot.pathfinder.goto = async () => { throw new Error('NO_PATH'); };
  const result = await fleeThreats(f.bot, f.config);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'ESCAPE_UNVERIFIED');
  assert.equal(result.distanceMoved, 0);
});

test('escape cancellation stops controls and removes its abort listeners', async () => {
  const f = fixture(); f.mob('creeper', 3);
  const original = f.bot.pathfinder.movements;
  const controller = new AbortController();
  const pending = fleeThreats(f.bot, f.config, null, {}, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(f.controls.forward, false);
  assert.equal(f.controls.sprint, false);
  assert.equal(f.bot.pathfinder.movements, original);
});

test('combat cancellation and timeout cannot be mistaken for a verified kill', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(); f.give('stone_axe'); const skeleton = f.mob('skeleton', 5);
  const tool = createCombatTools({ config: f.config }).find(t => t.name === 'attack_entity');
  const pending = tool.execute({ entityId: skeleton.id }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(25000);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'COMBAT_TIMEOUT');
  const controller = new AbortController();
  const next = tool.execute({ entityId: skeleton.id }, { bot: f.bot, abortSignal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  assert.equal((await next).errorCode, 'CANCELLED');
});

test('a creeper interrupts an ongoing skeleton fight, and shields face ranged attackers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(); f.give('stone_axe'); f.give('shield'); const target = f.mob('skeleton', 12);
  const tool = createCombatTools({ config: f.config }).find(t => t.name === 'attack_entity');
  const pending = tool.execute({ entityId: target.id }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(150);
  assert.equal(f.controls.shield, true);
  assert.ok(f.calls.some(c => c.tool === 'look'));
  f.mob('creeper', 5, 0.5, 2); t.mock.timers.tick(150);
  assert.equal((await pending).ok, false);
  assert.equal(f.bot.pvp.target, null);
  assert.equal(f.controls.shield, false);
});
