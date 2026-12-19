'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const data = require('minecraft-data')('1.21.4');
const { buildConfig } = require('../src/utils/config');
const { SurvivalRoutine, planksForWood } = require('../src/survival/survival-routine');
const { SurvivalManager } = require('../src/survival/survival-manager');
const { createCombatTools } = require('../src/tools/combat');
const { findFoodAnimal } = require('../src/survival/food-hunting');
const { TaskManager } = require('../src/planning/task-manager');
const { ToolRegistry } = require('../src/tools/registry');
const { createCraftingTools } = require('../src/tools/crafting');

function fixture(t, env = {}) {
  const config = buildConfig(env);
  const inventory = {};
  const world = new Map();
  const calls = [];
  const pending = {};
  let clock = 100000;
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0, 64, 0) }, entities: {}, game: { gameMode: 'survival', dimension: 'overworld' },
    health: 20, food: 20, registry: data,
    inventory: { items: () => Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) },
    pathfinder: { movements: { canDig: true, allowSprinting: true }, setGoal() {}, stop() {} },
    blockAt(p) {
      const name = world.get(p.toString()) || (p.y < 64 ? 'grass_block' : 'air');
      return { name, type: data.blocksByName[name]?.id, position: p, boundingBox: /air|leaves/.test(name) ? 'empty' : 'block', getProperties: () => ({ persistent: false, age: 7 }) };
    },
    findBlocks({ matching, point = bot.entity.position, maxDistance, count }) {
      return [...world.keys()].map(key => new Vec3(...key.slice(1, -1).split(',').map(Number))).filter(p => {
        const b = bot.blockAt(p);
        return p.distanceTo(point) <= maxDistance && (typeof matching === 'function' ? matching(b) : Array.isArray(matching) ? matching.includes(b.type) : matching === b.type);
      }).slice(0, count || 1);
    },
    findBlock(options) { const p = this.findBlocks({ ...options, count: 1 })[0]; return p ? this.blockAt(p) : null; },
  });
  const taskManager = {
    queue: [], activeTask: null, processing: false,
    async beginEmergency() { calls.push({ name: 'pause' }); const id = this.activeTask?.id; this.activeTask = null; return id; },
    endEmergency(id) { calls.push({ name: 'resume', id }); this.activeTask = { id }; },
    _processNext() {},
  };
  const registry = {
    async executeTool(name, args, context) {
      calls.push({ name, args, context });
      if (context.abortSignal.aborted) return { ok: false };
      if (name === 'mine_block') {
        const p = new Vec3(args.x, args.y, args.z);
        const block = bot.blockAt(p).name;
        pending[block === 'stone' ? 'cobblestone' : block] = (pending[block === 'stone' ? 'cobblestone' : block] || 0) + 1;
        world.set(p.toString(), 'air');
      } else if (name === 'collect_items') {
        for (const [item, count] of Object.entries(pending)) { inventory[item] = (inventory[item] || 0) + count; delete pending[item]; }
      } else if (name === 'craft_item') {
        const item = args.itemName;
        const cost = item.endsWith('_planks') ? { oak_log: 1 } : item === 'stick' ? { oak_planks: 2 } : item === 'crafting_table' ? { oak_planks: 4 } : item === 'furnace' ? { cobblestone: 8 } : item === 'bread' ? { wheat: 3 } : { [item.startsWith('wooden_') ? 'oak_planks' : 'cobblestone']: 3, stick: 2 };
        if (Object.entries(cost).some(([n, c]) => (inventory[n] || 0) < c)) return { ok: false, errorCode: 'MISSING_INGREDIENTS' };
        if (/_axe$|_pickaxe$|furnace|bread/.test(item) && !bot.findBlock({ matching: data.blocksByName.crafting_table.id, maxDistance: 8 })) {
          if (!inventory.crafting_table) return { ok: false, errorCode: 'CRAFTING_TABLE_REQUIRED' };
          inventory.crafting_table--;
          world.set(new Vec3(1, 64, 1).toString(), 'crafting_table');
        }
        for (const [n, c] of Object.entries(cost)) inventory[n] -= c;
        inventory[item] = (inventory[item] || 0) + (item.endsWith('_planks') || item === 'stick' ? 4 : 1);
      } else if (name === 'hunt_food') {
        inventory.beef = (inventory.beef || 0) + 3;
        if (args.eatAfter && bot.food < 18) { inventory.beef--; bot.food = 18; }
      } else if (name === 'smelt_item') {
        const amount = Math.min(args.count, inventory[args.inputItem] || 0);
        const fuel = ['coal', 'oak_planks', 'oak_log'].find(n => inventory[n] > 0);
        if (!amount || !fuel) return { ok: false, errorCode: !amount ? 'MISSING_SMELT_INPUT' : 'MISSING_FUEL' };
        inventory[fuel]--;
        inventory[args.inputItem] -= amount;
        inventory[args.outputItem] = (inventory[args.outputItem] || 0) + amount;
      } else if (name === 'eat_food') {
        const item = Object.keys(inventory).find(n => n.startsWith('cooked_') && inventory[n] > 0) || 'beef';
        inventory[item]--; bot.food = 18;
      }
      else if (name === 'move_to') bot.entity.position = new Vec3(args.x, args.y, args.z);
      return { ok: true };
    },
  };
  const survivalManager = new SurvivalManager({ config, registry });
  survivalManager.taskManager = taskManager;
  const memoryManager = { isProtectedPosition: () => ({ protected: false }) };
  const routine = new SurvivalRoutine({ config, registry, taskManager, survivalManager, memoryManager, now: () => clock });
  survivalManager.routine = routine;
  routine.attach(bot);
  clearInterval(routine.timer);
  t.after(() => routine.detach());
  return { routine, bot, inventory, world, calls, registry, taskManager, survivalManager, config, memoryManager, advance: ms => { clock += ms; } };
}

test('stripped logs, wood and nether stems resolve to registered plank names', t => {
  const f = fixture(t);
  for (const [wood, plank] of [['birch_log', 'birch_planks'], ['stripped_spruce_log', 'spruce_planks'], ['stripped_birch_wood', 'birch_planks'], ['stripped_crimson_stem', 'crimson_planks'], ['warped_hyphae', 'warped_planks']]) {
    assert.equal(planksForWood(f.bot, wood), plank);
    const action = f.routine.starterAction(f.bot, { [wood]: 1 });
    assert.equal(action.args.itemName, plank);
    assert.equal(action.args.count, 4);
  }
  assert.equal(planksForWood(f.bot, 'unknown_log'), null);
  assert.equal(planksForWood(f.bot, 'oak_leaves'), null);
});

test('expanded searches discover food and resource blocks beyond the former 24-block range', async t => {
  const f = fixture(t);
  assert.equal(f.config.safety.survivalSearchRadius, 64);
  assert.equal(f.config.safety.survivalExploreRadius, 128);
  f.inventory.wooden_axe = 1;
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(55, 64, 0) };
  await f.routine.tick();
  assert.equal(f.calls.at(-1).name, 'hunt_food');
  assert.equal(f.calls.at(-1).args.maxDistance, 64);
  f.world.set(new Vec3(60, 64, 0).toString(), 'birch_log');
  f.world.set(new Vec3(60, 65, 0).toString(), 'birch_leaves');
  assert.equal(f.routine.treeAction(f.bot).args.x, 60);
});

test('ingredient-only crafts back off, stop after two faults and keep eating available', async t => {
  const f = fixture(t);
  Object.assign(f.inventory, { oak_planks: 20, stick: 8, cooked_beef: 8 });
  f.world.set(new Vec3(1, 64, 1).toString(), 'crafting_table');
  const normal = f.registry.executeTool;
  f.registry.executeTool = async (name, args, context) => {
    if (name !== 'craft_item') return normal(name, args, context);
    f.calls.push({ name, args });
    f.inventory.oak_planks -= 3;
    f.inventory.stick -= 2;
    return { ok: true, craftedGain: 0 };
  };
  await f.routine.tick();
  assert.equal(f.calls.filter(c => c.name === 'craft_item').length, 1);
  for (let n = 0; n < 10; n++) await f.routine.tick();
  assert.equal(f.calls.filter(c => c.name === 'craft_item').length, 1);
  f.advance(30001);
  await f.routine.tick();
  assert.equal(f.calls.filter(c => c.name === 'craft_item').length, 2);
  assert.equal(f.routine.automaticCraftingPaused, true);
  for (let n = 0; n < 60; n++) { f.advance(1000); await f.routine.tick(); }
  assert.equal(f.calls.filter(c => c.name === 'craft_item').length, 2);
  f.bot.food = 8;
  await f.routine.tick();
  assert.equal(f.calls.at(-1).name, 'eat_food');
  assert.equal(f.bot.food, 18);
  f.routine.onCommand();
  assert.equal(f.routine.automaticCraftingPaused, false);
});

test('craft output failures pause repeated targets even with successful intermediate crafts', async t => {
  const f = fixture(t);
  f.registry.executeTool = async (name, args) => {
    if (args.itemName === 'stick') { f.inventory.stick = 4; return { ok: true }; }
    return { ok: false, errorCode: 'CRAFT_RESULT_UNVERIFIED' };
  };
  const action = name => ({ key: `craft:${name}`, tool: 'craft_item', label: `Craft ${name}`, args: { itemName: name } });
  await f.routine.run(f.bot, action('wooden_pickaxe'), false);
  await f.routine.run(f.bot, action('stick'), false);
  await f.routine.run(f.bot, action('wooden_pickaxe'), false);
  assert.equal(f.routine.automaticCraftingPaused, true);
});

test('fresh survival spawn gathers trees, crafts tools and furnace, and keeps food without an LLM task', async t => {
  const f = fixture(t);
  for (let y = 64; y <= 68; y++) f.world.set(new Vec3(2, y, 0).toString(), 'oak_log');
  f.world.set(new Vec3(2, 69, 0).toString(), 'oak_leaves');
  for (let y = 64; y <= 68; y++) f.world.set(new Vec3(6, y, 0).toString(), 'oak_log');
  f.world.set(new Vec3(6, 69, 0).toString(), 'oak_leaves');
  for (let x = 3; x < 18; x++) f.world.set(new Vec3(x, 63, 0).toString(), 'stone');
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  for (let i = 0; i < 100; i++) await f.routine.tick();
  assert.equal(f.inventory.stone_pickaxe, 1);
  assert.equal(f.inventory.stone_axe, 1);
  assert.equal(f.inventory.furnace, 1);
  assert.ok(f.routine.foodReserve(f.bot) >= 24);
  assert.equal(f.routine.cookedFoodCount(f.bot), 20);
  assert.ok(f.calls.findIndex(c => c.args?.itemName === 'wooden_axe') < f.calls.findIndex(c => c.name === 'hunt_food'));
  const n = f.calls.length;
  await f.routine.tick();
  assert.equal(f.calls.length, n, 'equipped and supplied bots stop gathering/exploring');
});

test('hunger interrupts an active objective at healthy HP, hunts, then resumes that same task', async t => {
  const f = fixture(t);
  f.bot.food = 12;
  f.inventory.furnace = 1;
  f.inventory.coal = 2;
  f.taskManager.activeTask = { id: 'build-existing-site' };
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  await f.routine.tick();
  assert.deepEqual(f.calls.map(c => c.name), ['pause', 'hunt_food']);
  assert.equal(f.bot.health, 20);
  for (let i = 0; i < 3; i++) await f.routine.tick();
  assert.equal(f.calls.find(c => c.name === 'resume').id, 'build-existing-site');
});

test('a threat returning after a brief gap keeps the same starter paused until the area stays clear', async t => {
  const f = fixture(t);
  f.taskManager.activeTask = { id: 'starter', requestedBy: 'survival-starter' };
  f.bot.entities[8] = { id: 8, name: 'skeleton', position: new Vec3(18, 64, 0) };
  f.registry.executeTool = async tool => {
    assert.equal(tool, 'flee');
    delete f.bot.entities[8];
    return { ok: true };
  };
  await f.routine.tick();
  f.advance(2000);
  await f.routine.tick();
  assert.deepEqual(f.calls.map(c => c.name), ['pause']);
  f.bot.entities[8] = { id: 8, name: 'skeleton', position: new Vec3(18, 64, 0) };
  await f.routine.tick();
  delete f.bot.entities[8];
  f.advance(1500);
  await f.routine.tick();
  assert.equal(f.calls.some(c => c.name === 'resume'), false);
  f.advance(1600);
  await f.routine.tick();
  assert.deepEqual(f.calls.filter(c => c.name === 'resume'), [{ name: 'resume', id: 'starter' }]);
});

test('proactive food collection happens while healthy and food in inventory is eaten before starvation', async t => {
  const f = fixture(t);
  f.inventory.wooden_axe = 1;
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  await f.routine.tick();
  assert.equal(f.calls[0].name, 'hunt_food');
  f.bot.food = 16;
  f.inventory.cooked_beef = 2;
  f.taskManager.activeTask = { id: 'mining' };
  await f.routine.tick();
  assert.equal(f.calls.at(-1).name, 'eat_food');
  assert.equal(f.bot.food, 18);
});

test('the active starter takes an immediate food break for any nearby free-roaming land food animal', async t => {
  for (const name of ['pig', 'sheep', 'cow', 'chicken', 'rabbit', 'mooshroom']) {
    const f = fixture(t);
    f.taskManager.activeTask = { id: 'starter', requestedBy: 'survival-starter' };
    f.bot._survivalStarterActive = true;
    f.bot.entities[11] = { id: 11, name, position: new Vec3(3, 64, 0) };
    await f.routine.tick();
    assert.deepEqual(f.calls.map(c => c.name), ['pause', 'hunt_food'], name);
    assert.equal(f.calls[1].args.entityId, 11);
    assert.equal(f.calls[1].args.eatAfter, false);
    await f.routine.tick();
    assert.equal(f.calls.at(-1).name, 'resume');
  }
});

test('a failed pig hunt briefly backs off and then picks a different nearby species', async t => {
  const f = fixture(t);
  const starter = { id: 'starter', requestedBy: 'survival-starter' };
  f.taskManager.activeTask = starter;
  f.taskManager.endEmergency = () => { f.taskManager.activeTask = starter; };
  f.bot.entities[11] = { id: 11, name: 'pig', position: new Vec3(2, 64, 0) };
  f.bot.entities[12] = { id: 12, name: 'chicken', position: new Vec3(3, 64, 0) };
  f.registry.executeTool = async (name, args) => {
    f.calls.push({ name, args });
    return { ok: false, errorCode: 'FOOD_PATH_STALLED' };
  };
  await f.routine.tick();
  await f.routine.tick();
  f.advance(3000);
  await f.routine.tick();
  assert.deepEqual(f.calls.filter(c => c.name === 'hunt_food').map(c => c.args.entityId), [11, 12]);
});

test('a pig can count as free-roaming under a low natural ceiling while a cow cannot fit', t => {
  const f = fixture(t);
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) f.world.set(new Vec3(x, 65, z).toString(), 'stone');
  }
  f.bot.entities[11] = { id: 11, name: 'cow', position: new Vec3(2, 64, 0) };
  f.bot.entities[12] = { id: 12, name: 'pig', position: new Vec3(3, 64, 0) };
  assert.equal(findFoodAnimal(f.bot, { maxDistance: 16 }).id, 12);
});

test('sheep on a small grassy riverbank are eligible and a fenced pocket still reports enclosure', t => {
  const f = fixture(t);
  const sheep = { id: 11, name: 'sheep', position: new Vec3(2, 64, 2) };
  f.bot.entities[11] = sheep;
  let fenced = false;
  const terrain = f.bot.blockAt;
  f.bot.blockAt = point => {
    const outside = point.x < 0 || point.x > 5 || point.z < 0 || point.z > 5;
    if (point.y === 64 && outside) return { name: fenced ? 'oak_fence_gate' : 'water', boundingBox: 'empty' };
    return terrain(point);
  };
  assert.equal(findFoodAnimal(f.bot, { maxDistance: 16 }), sheep);
  fenced = true;
  const diagnostics = {};
  assert.equal(findFoodAnimal(f.bot, { maxDistance: 16, diagnostics }), undefined);
  assert.deepEqual(diagnostics, { seen: 1, rejected: { enclosed: 1 } });
});

test('a new command aborts and drains background work before TaskManager starts it', async t => {
  const f = fixture(t);
  f.world.set(new Vec3(2, 64, 0).toString(), 'oak_log');
  f.world.set(new Vec3(2, 68, 0).toString(), 'oak_leaves');
  let started;
  const began = new Promise(resolve => { started = resolve; });
  f.registry.executeTool = async (name, args, { abortSignal }) => {
    started();
    await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
    return { ok: false, errorCode: 'CANCELLED' };
  };
  const background = f.routine.tick();
  await began;
  let executed = false;
  const connectionManager = { getBot: () => f.bot, on() {} };
  const tm = new TaskManager({ config: f.config, connectionManager, executor: { async executeTask(task) {
    assert.equal(f.routine.running, null);
    executed = true;
    return { ...task, status: 'completed' };
  } } });
  tm.survivalRoutine = f.routine;
  f.routine.taskManager = tm;
  tm.enqueueTask({ instruction: 'follow me' });
  await background;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executed, true);
  assert.equal(f.bot.pathfinder.movements.canDig, true);
});

test('Creative, Adventure, spectator, death and team roles do not run the starter routine', async t => {
  const f = fixture(t);
  for (const mode of ['creative', 'adventure', 'spectator', 1, 2, 3]) {
    f.bot.game.gameMode = mode;
    f.bot.food = 1;
    await f.routine.tick();
  }
  f.bot.game.gameMode = 'survival';
  f.bot.emit('death');
  await f.routine.tick();
  f.bot.emit('spawn');
  f.config.team.role = 'worker';
  await f.routine.tick();
  assert.equal(f.calls.length, 0);
});

test('protected and isolated building logs are not mistaken for starter trees', async t => {
  const f = fixture(t);
  f.world.set(new Vec3(2, 64, 0).toString(), 'oak_log');
  assert.equal(f.routine.starterAction(f.bot, {}), null);
  f.world.set(new Vec3(2, 68, 0).toString(), 'oak_leaves');
  f.memoryManager.isProtectedPosition = () => ({ protected: true });
  assert.equal(f.routine.starterAction(f.bot, {}), null);
});

test('failed food gathering backs off and chooses a different route instead of claiming success', async t => {
  const f = fixture(t);
  f.bot.food = 12;
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  f.registry.executeTool = async (name, args) => { f.calls.push({ name, args }); return { ok: true }; };
  await f.routine.tick();
  await f.routine.tick();
  assert.equal(f.calls.filter(c => c.name === 'hunt_food').length, 1);
  assert.equal(f.calls.at(-1).name, 'move_to');
  assert.ok(new Vec3(...['x', 'y', 'z'].map(k => f.calls.at(-1).args[k])).distanceTo(f.routine.origin) <= 48);
});

test('stop suspends optional resource work while leaving hunger protection active', async t => {
  const f = fixture(t);
  f.routine.suspend();
  await f.routine.tick();
  assert.equal(f.calls.length, 0);
  f.bot.food = 12;
  f.inventory.cooked_beef = 2;
  await f.routine.tick();
  assert.equal(f.calls.at(-1).name, 'eat_food');
});

test('hunting does not report a living unreachable animal as a successful kill', async t => {
  const f = fixture(t);
  const animal = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  f.bot.entities[4] = animal;
  f.bot.nearestEntity = predicate => predicate(animal) ? animal : null;
  f.bot.pvp = { attack() { f.bot.emit('stoppedAttacking'); }, forceStop() {} };
  const hunt = createCombatTools({ config: f.config }).find(tool => tool.name === 'hunt_food');
  const result = await hunt.execute({ count: 1, maxDistance: 24, eatAfter: false }, { bot: f.bot });
  assert.equal(result.ok, false);
});

test('a stalled pursuit ends early so the food routine can try a different animal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  const f = fixture(t);
  f.bot.entities[4] = { id: 4, name: 'pig', position: new Vec3(12, 64, 0) };
  let stopped = false;
  f.bot.pvp = { attack() {}, forceStop() { stopped = true; } };
  const hunt = createCombatTools({ config: f.config }).find(tool => tool.name === 'hunt_food');
  const pending = hunt.execute({ entityId: 4 }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(6500);
  const result = await pending;
  assert.equal(result.errorCode, 'FOOD_PATH_STALLED');
  assert.equal(stopped, true);
});

test('a hunt beyond combat view distance tracks a detour, verifies meat, and restores combat settings', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  const f = fixture(t);
  const pig = f.bot.entities[12] = { id: 12, name: 'pig', position: new Vec3(36, 64, 0) };
  const moves = f.bot.pathfinder.movements;
  let goal;
  f.bot.pathfinder.setMovements = function (next) { this.movements = next; };
  f.bot.pathfinder.setGoal = next => { goal = next; };
  f.bot.pvp = { viewDistance: 24, attackRange: 3.2, movements: moves,
    attack(target) {
      assert.ok(this.viewDistance >= f.bot.entity.position.distanceTo(target.position));
      this.target = target;
      f.bot.pathfinder.setMovements(this.movements);
      f.bot.emit('startedAttacking');
    },
    forceStop() { this.target = null; f.bot.emit('stoppedAttacking'); } };
  const hunt = createCombatTools({ config: f.config }).find(tool => tool.name === 'hunt_food');
  const pending = hunt.execute({ entityId: pig.id, maxDistance: 48 }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve));
  f.bot.world = { raycast: eye => eye.z < 1 ? {} : null };
  assert.equal(goal.isEnd(new Vec3(35, 64, 0)), false, 'wall occludes a nearby cell');
  assert.equal(goal.isEnd(new Vec3(35, 64, 1)), true);
  pig.position = pig.position.offset(1, 0, 0);
  assert.equal(goal.hasChanged(), true);
  for (let i = 0; i < 6; i++) {
    f.bot.entity.position = f.bot.entity.position.offset(0, 0, 0.75);
    t.mock.timers.tick(500);
  }
  assert.equal(f.bot.pvp.target, pig);
  f.bot.emit('entityDead', pig);
  await new Promise(resolve => setImmediate(resolve));
  f.inventory.porkchop = 2;
  t.mock.timers.tick(100);
  const result = await pending;
  assert.equal(result.meatCollected, 2);
  assert.equal(result.ok, true);
  assert.equal(f.bot.pvp.viewDistance, 24);
  assert.equal(f.bot.pathfinder.movements, moves);
  assert.equal(f.bot.listenerCount('startedAttacking'), 0);
});

test('a confirmed kill without matching inventory gain reports missing meat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  const f = fixture(t);
  f.bot.entities[12] = { id: 12, name: 'sheep', position: new Vec3(2, 64, 0) };
  f.bot.pvp = { attack(target) { f.inventory.white_wool = 1; f.bot.emit('entityDead', target); }, forceStop() {} };
  const hunt = createCombatTools({ config: f.config }).find(tool => tool.name === 'hunt_food');
  const pending = hunt.execute({ entityId: 12 }, { bot: f.bot });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3600);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'HUNT_MEAT_NOT_COLLECTED');
  assert.deepEqual(result.hunted, ['sheep']);
});

test('mode changes abort background work without collecting drops or restarting an old objective', async t => {
  const f = fixture(t);
  f.world.set(new Vec3(2, 64, 0).toString(), 'oak_log');
  f.world.set(new Vec3(2, 68, 0).toString(), 'oak_leaves');
  let begin;
  const began = new Promise(resolve => { begin = resolve; });
  f.registry.executeTool = async (name, args, { abortSignal }) => {
    f.calls.push({ name });
    begin();
    await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
    return { ok: true };
  };
  const running = f.routine.tick();
  await began;
  f.bot.game.gameMode = 'creative';
  f.bot.emit('game');
  await running;
  await f.routine.tick();
  assert.deepEqual(f.calls.map(c => c.name), ['mine_block']);
  assert.equal(f.bot._survivalRoutineActive, false);
  assert.equal(f.bot.pathfinder.movements.allowSprinting, true);
});

test('disabling bootstrap leaves a supplied idle bot alone', async t => {
  const f = fixture(t, { SURVIVAL_BOOTSTRAP_ENABLED: 'false' });
  f.inventory.cooked_beef = 20;
  await f.routine.tick();
  assert.equal(f.calls.length, 0);
});

test('critical survival returns the actual failure and never reports an unsuccessful hunt as success', async t => {
  const f = fixture(t);
  f.bot.health = 4;
  f.bot.food = 10;
  f.registry.executeTool = async () => ({ ok: false, errorCode: 'NO_FOOD_MOBS_FOUND' });
  const result = await f.survivalManager.handleCriticalHealth(f.bot);
  assert.equal(result.ok, false);
  assert.equal(result.huntRes.errorCode, 'NO_FOOD_MOBS_FOUND');
});

test('new human commands during an emergency pause cannot restore the superseded task', async t => {
  const f = fixture(t);
  f.bot.food = 12;
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  f.taskManager.activeTask = { id: 'old-house' };
  f.taskManager.beginEmergency = async () => {
    f.taskManager.activeTask = null;
    f.routine.onCommand();
    return 'old-house';
  };
  await f.routine.tick();
  assert.equal(f.routine.pausedTaskId, null);
  await f.routine.tick();
  assert.equal(f.calls.some(c => c.name === 'resume'), false);
});

test('background tool cancellation waits for its actual executor to settle before handing over control', async t => {
  const f = fixture(t);
  const registry = new ToolRegistry({ config: f.config });
  const controller = new AbortController();
  let begin, release;
  const began = new Promise(resolve => { begin = resolve; });
  const drained = new Promise(resolve => { release = resolve; });
  registry.register({ name: 'background_test', parameters: { type: 'object', properties: {} }, async execute() {
    begin();
    await drained;
    return { ok: true };
  } });
  let returned = false;
  const result = registry.executeTool('background_test', {}, { bot: f.bot, abortSignal: controller.signal, waitForToolSettlement: true }).then(r => { returned = true; return r; });
  await began;
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false);
  release();
  assert.equal((await result).errorCode, 'CANCELLED');
});

test('cancelled background crafting cannot place its table after a delayed equip completes', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  let begin, release;
  const began = new Promise(resolve => { begin = resolve; });
  const equipped = new Promise(resolve => { release = resolve; });
  f.inventory.crafting_table = 1;
  f.bot.recipesFor = (_id, _metadata, _count, table) => table ? [{ result: { count: 1 } }] : [];
  f.bot.equip = async () => { begin(); await equipped; };
  let placed = false;
  f.bot.placeBlock = async () => { placed = true; };
  f.bot.craft = async () => { assert.fail('cancelled crafting must not execute'); };
  const craft = createCraftingTools({ memoryManager: f.memoryManager }).find(tool => tool.name === 'craft_item');
  const running = craft.execute({ itemName: 'wooden_pickaxe', count: 1 }, { bot: f.bot, abortSignal: controller.signal });
  await began;
  controller.abort();
  release();
  await running;
  assert.equal(placed, false);
});

test('local survival interrupts starter work for sheep wool, crafts a bed, then sleeps at dusk', async t => {
  const f = fixture(t);
  f.bot.time = { timeOfDay: 5000, isDay: true };
  f.bot._survivalStarterActive = true;
  f.taskManager.activeTask = { id: 'starter', requestedBy: 'survival-starter' };
  Object.assign(f.inventory, { oak_planks: 3, crafting_table: 1, stone_axe: 1 });
  const metadataKeys = f.bot.registry.entitiesByName.sheep.metadataKeys;
  const wool = metadataKeys.indexOf('wool');
  f.bot.entities[3] = { id: 3, name: 'sheep', position: new Vec3(2,64,3), metadata: { [wool]: 16 } };
  for (let i = 4; i <= 6; i++) f.bot.entities[i] = { id: i, name: 'sheep', position: new Vec3(i,64,3), metadata: { [wool]: 0 } };
  f.registry.executeTool = async (tool, args) => {
    f.calls.push({ name: tool, args });
    if (tool === 'hunt_food') {
      assert.notEqual(args.entityId, 3, 'a sheared sheep has no bed wool');
      delete f.bot.entities[args.entityId];
      f.inventory.white_wool = (f.inventory.white_wool || 0) + 1;
      f.inventory.mutton = (f.inventory.mutton || 0) + 1;
    } else if (tool === 'craft_item') {
      assert.equal(args.itemName, 'white_bed');
      f.inventory.white_wool -= 3;
      f.inventory.oak_planks -= 3;
      f.inventory.white_bed = 1;
    } else if (tool === 'sleep_in_bed') {
      f.bot.time = { timeOfDay: 0, isDay: true };
      return { ok: true, wokeNormally: true, daylightAfter: true };
    } else assert.fail(`Unexpected survival action ${tool}`);
    return { ok: true };
  };
  for (let i = 0; i < 5; i++) await f.routine.tick();
  assert.equal(f.inventory.white_bed, 1);
  assert.deepEqual(f.calls.map(c => c.name), ['pause', 'hunt_food', 'hunt_food', 'hunt_food', 'craft_item', 'resume']);
  f.bot.time = { timeOfDay: 12550, isDay: false };
  await f.routine.tick();
  await f.routine.tick();
  assert.deepEqual(f.calls.slice(-3).map(c => c.name), ['pause', 'sleep_in_bed', 'resume']);
  assert.equal(f.bot.time.isDay, true);
});

test('food upkeep tops up as soon as a cooked meal is used and stops at its target', async t => {
  const f = fixture(t, { SURVIVAL_COOKED_FOOD_RESERVE: '8' });
  Object.assign(f.inventory, { stone_pickaxe: 1, stone_axe: 1, furnace: 1, coal: 20 });
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  for (let i = 0; i < 16; i++) await f.routine.tick();
  assert.equal(f.inventory.cooked_beef, 8);
  assert.ok(f.calls.filter(c => c.name === 'hunt_food').every(c => c.args.eatAfter === false));
  const calls = f.calls.length;
  f.inventory.cooked_beef = 7;
  await f.routine.tick();
  assert.equal(f.inventory.cooked_beef, 8);
  assert.ok(f.calls.length > calls);
  const finished = f.calls.length;
  await f.routine.tick();
  assert.equal(f.calls.length, finished);
});

test('bread and raw meat do not satisfy the default twenty cooked-item reserve', async t => {
  const f = fixture(t);
  assert.equal(f.config.safety.survivalCookedFoodReserve, 20);
  Object.assign(f.inventory, { bread: 20, beef: 2, cooked_beef: 19, furnace: 1, coal: 1, stone_pickaxe: 1, stone_axe: 1 });
  assert.equal(f.routine.cookedFoodCount(f.bot), 19);
  await f.routine.tick();
  assert.equal(f.calls.at(-1).name, 'smelt_item');
  assert.equal(f.calls.at(-1).args.count, 1);
  assert.equal(f.routine.cookedFoodCount(f.bot), 20);
  const calls = f.calls.length;
  await f.routine.tick();
  assert.equal(f.calls.length, calls);
});

test('food upkeep can pause an active objective for one food batch before hunger becomes urgent', async t => {
  const f = fixture(t);
  f.bot.food = 19;
  Object.assign(f.inventory, { beef: 2, furnace: 1, coal: 1 });
  f.taskManager.activeTask = { id: 'keep-working' };
  await f.routine.tick();
  assert.deepEqual(f.calls.map(c => c.name), ['pause', 'smelt_item']);
  assert.equal(f.inventory.cooked_beef, 2);
  await f.routine.tick();
  assert.deepEqual(f.calls.at(-1), { name: 'resume', id: 'keep-working' });
});

function fencePen(f, x, z) {
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      if (Math.abs(dx) === 2 || Math.abs(dz) === 2) {
        f.world.set(new Vec3(x + dx, 64, z + dz).toString(), dx === 0 && dz === 2 ? 'oak_fence_gate' : 'oak_fence');
      }
    }
  }
}

test('the routine and hunt tool skip fenced and protected animals, even when they are closer', async t => {
  const f = fixture(t);
  f.inventory.stone_axe = 1;
  fencePen(f, 3, 3);
  const penned = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  const named = { id: 5, name: 'cow', metadata: { 2: 'Daisy' }, position: new Vec3(0, 64, 7) };
  const protectedCow = { id: 6, name: 'cow', position: new Vec3(9, 64, 0) };
  const wild = { id: 7, name: 'pig', position: new Vec3(12, 64, 0) };
  Object.assign(f.bot.entities, { 4: penned, 5: named, 6: protectedCow, 7: wild });
  f.memoryManager.isProtectedPosition = position => ({ protected: position.x === 9 });

  await f.routine.tick();
  assert.equal(f.calls.at(-1).args.entityId, wild.id);
  const attacked = [];
  f.bot.pvp = { movements: { canDig: true, canOpenDoors: true }, forceStop() {},
    attack(target) {
      assert.equal(this.movements.canDig, false);
      assert.equal(this.movements.canOpenDoors, false);
      attacked.push(target.id);
      f.inventory.porkchop = 2;
      f.bot.emit('entityDead', target);
      f.bot.emit('stoppedAttacking');
    } };
  f.bot.equip = async () => {};
  const hunt = createCombatTools({ config: f.config, memoryManager: f.memoryManager }).find(tool => tool.name === 'hunt_food');
  const blocked = await hunt.execute({ entityId: penned.id, eatAfter: false }, { bot: f.bot });
  assert.equal(blocked.ok, false);
  const result = await hunt.execute({ count: 5, eatAfter: false }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.deepEqual(attacked, [wild.id]);
  assert.equal(f.bot.pvp.movements.canDig, true);
});

test('a hunt stops if the animal enters a pen during pursuit', async t => {
  const f = fixture(t);
  fencePen(f, 3, 3);
  const wild = { id: 4, name: 'cow', position: new Vec3(8, 64, 3) };
  f.bot.entities[4] = wild;
  let stops = 0;
  f.bot.pvp = { forceStop() { stops++; },
    attack(target) {
      target.position = new Vec3(3, 64, 3);
      f.bot.emit('entityMoved', target);
    } };
  const hunt = createCombatTools({ config: f.config }).find(tool => tool.name === 'hunt_food');
  const result = await hunt.execute({ entityId: wild.id, eatAfter: false }, { bot: f.bot });
  assert.equal(result.errorCode, 'FOOD_HUNT_INTERRUPTED');
  assert.equal(stops, 1);
  assert.equal(f.bot.listenerCount('entityMoved'), 0);
});

test('a raw-meat stockpile without fuel does not trigger endless extra hunting', async t => {
  const f = fixture(t);
  Object.assign(f.inventory, { stone_pickaxe: 1, stone_axe: 1, furnace: 1, beef: 32 });
  f.bot.entities[4] = { id: 4, name: 'cow', position: new Vec3(3, 64, 3) };
  for (let i = 0; i < 10; i++) await f.routine.tick();
  assert.equal(f.calls.some(c => c.name === 'hunt_food'), false);
  assert.equal(f.routine.readyFoodCount(f.bot), 0);
});

test('interrupted cooking resumes the same food even after its raw input left the inventory', async t => {
  const f = fixture(t);
  Object.assign(f.inventory, { stone_pickaxe: 1, stone_axe: 1, furnace: 1, coal: 2, beef: 2 });
  let begin;
  const began = new Promise(resolve => { begin = resolve; });
  let cookCalls = 0;
  f.registry.executeTool = async (name, args, { abortSignal }) => {
    assert.equal(name, 'smelt_item');
    cookCalls++;
    if (cookCalls === 1) {
      f.inventory.beef = 0;
      begin();
      await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, errorCode: 'CANCELLED' };
    }
    assert.equal(args.resumeExisting, true);
    f.inventory.cooked_beef = 2;
    return { ok: true, collectedCount: 2 };
  };
  const run = f.routine.tick();
  await began;
  f.routine.onCommand();
  await run;
  assert.ok(f.routine.pendingCooking);
  await f.routine.tick();
  assert.equal(cookCalls, 2);
  assert.equal(f.inventory.cooked_beef, 2);
  assert.equal(f.routine.pendingCooking, null);
});

function furnaceFixture(f, { input = null, output = null, burning = 0 } = {}) {
  f.world.set(new Vec3(1, 64, 1).toString(), 'furnace');
  let closed = false;
  const calls = [];
  const furnace = {
    fuelSeconds: burning,
    fuelItem: () => null,
    inputItem: () => input,
    outputItem: () => output,
    async putFuel() { calls.push('fuel'); },
    async putInput() { calls.push('input'); },
    async takeOutput() { const item = output; f.inventory.cooked_beef = (f.inventory.cooked_beef || 0) + item.count; output = null; return item; },
    close() { closed = true; },
  };
  f.bot.openFurnace = async () => furnace;
  const tool = createCraftingTools({ memoryManager: f.memoryManager }).find(tool => tool.name === 'smelt_item');
  return { tool, furnace, calls, setOutput: item => { output = item; input = null; }, get closed() { return closed; } };
}

test('smelting resumes finished food with no raw input or fuel left in inventory', async t => {
  const f = fixture(t);
  const oven = furnaceFixture(f, { output: { name: 'cooked_beef', type: data.itemsByName.cooked_beef.id, count: 2 } });
  const result = await oven.tool.execute({ inputItem: 'beef', outputItem: 'cooked_beef', count: 2, resumeExisting: true }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.equal(f.inventory.cooked_beef, 2);
  assert.deepEqual(oven.calls, []);
  assert.equal(oven.closed, true);
});

test('a resumed cooking batch uses its burning fuel without inserting duplicate food or coal', async t => {
  const f = fixture(t);
  const oven = furnaceFixture(f, { input: { name: 'beef', type: data.itemsByName.beef.id, count: 2 }, burning: 40 });
  let reads = 0;
  oven.furnace.outputItem = () => {
    if (++reads === 2) oven.setOutput({ name: 'cooked_beef', type: data.itemsByName.cooked_beef.id, count: 2 });
    return reads >= 2 ? { name: 'cooked_beef', type: data.itemsByName.cooked_beef.id, count: 2 } : null;
  };
  const result = await oven.tool.execute({ inputItem: 'beef', outputItem: 'cooked_beef', count: 2, resumeExisting: true }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.deepEqual(oven.calls, []);
  assert.equal(f.inventory.cooked_beef, 2);
});

test('food upkeep refuses a furnace occupied by another recipe', async t => {
  const f = fixture(t);
  const oven = furnaceFixture(f, { input: { name: 'raw_iron', type: data.itemsByName.raw_iron.id, count: 4 }, burning: 40 });
  const result = await oven.tool.execute({ inputItem: 'beef', outputItem: 'cooked_beef', count: 2, resumeExisting: true }, { bot: f.bot });
  assert.equal(result.errorCode, 'FURNACE_BUSY');
  assert.deepEqual(oven.calls, []);
  assert.equal(oven.closed, true);
});
