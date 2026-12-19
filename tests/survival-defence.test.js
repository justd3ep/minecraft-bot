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
const { createInteractionTools } = require('../src/tools/interaction');
const { ToolRegistry } = require('../src/tools/registry');
const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');
const { attachBotEvents } = require('../src/bot/events');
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

test('the first health drop triggers defence even without an entityHurt packet or a physics tick', async () => {
  const f = fixture(); const zombie = f.mob('zombie', 4);
  f.bot.nearestEntity = filter => filter(zombie) ? zombie : null;
  const emitter = new EventEmitter();
  const responses = [];
  emitter.on('bot_hurt', ({ attacker }) => responses.push(f.manager.handleAttacked(f.bot, { attacker })));
  attachBotEvents(f.bot, { config: f.config, emitter, logger: { debug() {}, warn() {} } });
  f.bot.health = 17.5;
  f.bot.emit('health');
  f.bot.emit('entityHurt', f.bot.entity, zombie);
  assert.equal(responses.length, 1, 'one physical hit gets one response');
  assert.ok(f.calls.some(c => c.tool === 'pause'), 'pause happens on the damage event');
  await responses[0];
  assert.ok(f.calls.some(c => c.tool === 'flee'));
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

test('a trapped bot raises its shield and avoids another flee call while the same route is blocked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const f = fixture(); f.give('shield'); f.mob('skeleton', 10); f.bot.health = 1;
  f.registry.executeTool = async tool => {
    f.calls.push({ tool });
    return { ok: false, errorCode: 'ESCAPE_UNVERIFIED', distanceMoved: 0 };
  };
  const first = f.manager.handleAttacked(f.bot, { proactive: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controls.shield, true);
  t.mock.timers.tick(1400);
  assert.equal((await first).action, 'guard_in_place');
  assert.equal(f.controls.shield, false);
  const second = f.manager.handleAttacked(f.bot, { proactive: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controls.shield, true);
  assert.equal(f.calls.filter(c => c.tool === 'flee').length, 1);
  t.mock.timers.tick(1400);
  await second;
  assert.ok(f.calls.filter(c => c.tool === 'resume').every(c => !c.safe));
});

test('when boxed in at low health the bot can strike an in-reach hostile without chasing', async () => {
  const f = fixture(); f.bot.health = 3.5;
  const attacker = f.mob('zombie', 3.2);
  f.mob('creeper', 7, 0.5, 2);
  f.registry.executeTool = async tool => { f.calls.push({ tool }); return { ok: false, errorCode: 'ESCAPE_UNVERIFIED', distanceMoved: 0 }; };
  f.bot.attack = enemy => f.calls.push({ tool: 'close_hit', id: enemy.id });
  const result = await f.manager.handleAttacked(f.bot, { attacker });
  assert.equal(result.action, 'defend_in_place');
  assert.ok(f.calls.some(c => c.tool === 'close_hit' && c.id === attacker.id));
  assert.ok(!f.calls.some(c => c.tool === 'attack_entity' || c.tool === 'path'));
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

test('a visible zombie triggers at 14 blocks and daylight only relaxes bright spiders', () => {
  const f = fixture();
  const zombie = f.mob('zombie', 14);
  const spiders = f.mob('spider', 10, 0.5, 2);
  const creeper = f.mob('creeper', 11, 0.5, 3);
  const threats = options => urgentThreats(f.bot, evaluateSurvivalState(f.bot, f.config), options).map(m => m.id);
  assert.ok(threats().includes(zombie.id));
  assert.ok(threats().includes(spiders.id));
  f.bot.time = { isDay: true };
  const blockAt = f.bot.blockAt;
  f.bot.blockAt = p => ({ ...blockAt(p), skyLight: 15 });
  assert.deepEqual(threats(), [creeper.id, zombie.id]);
  assert.ok(threats({ attackerId: spiders.id }).includes(spiders.id));
  f.bot.blockAt = blockAt;
  assert.ok(threats().includes(spiders.id), 'spiders with no bright-light evidence are still threats');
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

test('escape finds a one-block-wide cave turn with no long straight route', async () => {
  const f = fixture(); f.mob('skeleton', 0.5, -5);
  const walkway = new Set(['0,0', '1,0', '1,1', '1,2']);
  f.bot.blockAt = p => {
    const open = p.y >= 64 && walkway.has(`${Math.floor(p.x)},${Math.floor(p.z)}`);
    return open ? { name: 'air', boundingBox: 'empty' } : { name: 'stone', boundingBox: 'block' };
  };
  f.bot.world = { raycast: from => from.z >= 1.5 ? { name: 'stone' } : null };
  assert.equal(escapeCandidates(f.bot, evaluateSurvivalState(f.bot, f.config).nearbyHostiles, 12).length, 0);

  let heading;
  const steps = [];
  f.bot.lookAt = async p => { heading = p.offset(0, -1.62, 0); };
  f.bot.setControlState = (control, value) => {
    f.controls[control] = value;
    if (control === 'forward' && value) {
      const cell = `${Math.floor(heading.x)},${Math.floor(heading.z)}`;
      if (!steps.includes(cell)) steps.push(cell);
      f.bot.entity.position = heading.clone();
    }
  };
  f.bot.pathfinder.goto = async () => { assert.fail('checked cave steps should start moving directly'); };
  const result = await fleeThreats(f.bot, f.config);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(steps, ['1,0', '1,1']);
  assert.equal(f.controls.forward, false);
});

test('a clear retreat keeps moving without spending time on a path search', async () => {
  const f = fixture();
  f.mob('zombie', 10);
  let heading;
  f.bot.lookAt = async p => { heading = p.offset(0, -1.62, 0); };
  f.bot.setControlState = (control, value) => {
    f.controls[control] = value;
    if (control === 'forward' && value) f.bot.entity.position = heading.clone();
  };
  f.bot.pathfinder.goto = async () => { assert.fail('open ground should not use A*'); };
  const result = await fleeThreats(f.bot, f.config, null, {});
  assert.equal(result.ok, true);
  assert.ok(result.distanceMoved >= 7);
  assert.equal(f.controls.forward, false);
});

test('bed placement picks two dry floor tiles and checks the dimension before use', async () => {
  const f = fixture();
  f.give('white_bed');
  f.bot.game.dimension = 'the_nether';
  const tool = createInteractionTools({ config: f.config }).find(t => t.name === 'sleep_in_bed');
  assert.equal((await tool.execute({}, { bot: f.bot })).errorCode, 'UNSAFE_SLEEP_DIMENSION');
  f.bot.game.dimension = 'overworld';
  f.bot.time = { timeOfDay: 13000, isDay: false };
  let foot;
  f.bot.blockAt = p => {
    if (foot?.equals(p)) return { position: p, name: 'white_bed', boundingBox: 'block' };
    if (p.x === 2 && p.y === 64) return { position: p, name: 'water', boundingBox: 'empty' };
    return { position: p, name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' };
  };
  f.bot.placeBlock = async (support, side) => { foot = support.position.plus(side); };
  f.bot.sleep = async block => {
    assert.equal(block.name, 'white_bed');
    f.bot.time = { timeOfDay: 0, isDay: true };
  };
  const result = await tool.execute({}, { bot: f.bot });
  assert.equal(foot.x, -1, 'avoid the first site because the bed head would be in water');
  assert.equal(result.daylightAfter, true);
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

test('hostile combat disengages quickly if the bot cannot get closer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const f = fixture(); f.give('stone_axe'); const zombie = f.mob('zombie', 8);
  const tool = createCombatTools({ config: f.config }).find(t => t.name === 'attack_entity');
  const pending = tool.execute({ entityId: zombie.id }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3000);
  const result = await pending;
  assert.equal(result.errorCode, 'COMBAT_PATH_STALLED');
  assert.equal(f.bot.pvp.target, null);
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
