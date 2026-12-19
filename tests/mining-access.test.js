'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const data = require('minecraft-data')('1.21.4');
const Block = require('prismarine-block')(data);
const { buildConfig } = require('../src/utils/config');
const { createMiningTools } = require('../src/tools/mining');
const { navigateMiningGoal, miningTravelBudget } = require('../src/tools/mining-navigation');

function fixture() {
  const config = buildConfig();
  const changes = new Map(); const mined = []; const moves = [];
  const inventory = { stone_pickaxe: 1 };
  const bot = Object.assign(new EventEmitter(), {
    registry: data, health: 20, food: 20, game: { gameMode: 'survival' }, entities: {},
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, effects: {} },
    inventory: { slots: Array(46).fill(null), items: () => Object.entries(inventory).filter(([, n]) => n > 0).map(([name, count], n) => ({ name, type: data.itemsByName[name].id, count, slot: n + 9 })), emptySlotCount: () => 30 },
    blockAt(point) {
      const p = point.floored();
      const name = changes.get(p.toString()) || (p.y < 64 ? 'stone' : 'air');
      const block = Block.fromStateId(data.blocksByName[name].defaultState, 0);
      block.position = p;
      return block;
    },
    findBlocks({ matching }) {
      return [...changes.keys()].map(key => new Vec3(...key.slice(1, -1).split(',').map(Number))).filter(p => {
        const b = bot.blockAt(p);
        return Array.isArray(matching) ? matching.includes(b.type) : matching === b.type;
      });
    },
    async equip(item) { bot.heldItem = item; }, async lookAt() {}, setControlState() {},
    async dig(block) {
      assert.equal(bot.entity.onGround, true, 'start digging after landing');
      assert.ok(!block.position.equals(bot.entity.position.floored().offset(0, -1, 0)), 'never mine the support directly underfoot');
      mined.push({ block: block.name, position: block.position, tool: bot.heldItem.name });
      changes.set(block.position.toString(), 'air');
      if (block.name.endsWith('iron_ore')) inventory.raw_iron = (inventory.raw_iron || 0) + 1;
    },
  });
  bot.pathfinder = {
    movements: { canDig: true, allowParkour: true }, setGoal() {},
    setMovements(m) { this.movements = m; },
    async goto(goal) { moves.push(goal); bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); },
  };
  const tools = createMiningTools({ config });
  const tool = name => tools.find(t => t.name === name);
  const put = (x, y, z, name = 'iron_ore') => changes.set(new Vec3(x, y, z).toString(), name);
  return { bot, config, changes, mined, moves, inventory, tool, put };
}

test('travel longer than 4.5 seconds is allowed while the bot makes progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  const f = fixture();
  f.bot.pathfinder.goto = () => new Promise(resolve => {
    let steps = 0;
    const timer = setInterval(() => {
      f.bot.entity.position.x++;
      if (++steps === 8) { clearInterval(timer); resolve(); }
    }, 1000);
  });
  const pending = navigateMiningGoal(f.bot, {}, null, { maxMs: miningTravelBudget(30) });
  for (let n = 0; n < 8; n++) { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }
  await pending;
  assert.equal(f.bot.entity.position.x, 8.5);
});

test('a stalled route fails promptly and cancellation interrupts navigation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  const f = fixture(); f.bot.pathfinder.goto = () => new Promise(() => {});
  const pending = navigateMiningGoal(f.bot, {}, null, { maxMs: 30000 });
  const failed = assert.rejects(pending, { code: 'MINING_PATH_STALLED' });
  t.mock.timers.tick(9000); await failed;
  const controller = new AbortController();
  const next = navigateMiningGoal(f.bot, {}, controller.signal);
  controller.abort(); await assert.rejects(next, { code: 'CANCELLED' });
});

test('a buried ore gets a supported staircase when a walking path cannot reach it', async () => {
  const f = fixture(); f.put(6, 58, 0);
  const original = f.bot.pathfinder.movements;
  const walk = f.bot.pathfinder.goto;
  let first = true;
  f.bot.pathfinder.goto = async goal => {
    if (first) { first = false; throw new Error('No walking route to buried ore'); }
    return walk(goal);
  };
  const result = await f.tool('mine_block').execute({ x: 6, y: 58, z: 0 }, { bot: f.bot });
  assert.equal(result.ok, true, result.error);
  assert.ok(f.mined.some(b => b.block === 'stone'));
  assert.ok(f.mined.some(b => b.block === 'iron_ore'));
  assert.ok(f.moves.length >= 2);
  assert.ok(f.moves.every((goal, n) => !n || Math.abs(goal.y - f.moves[n - 1].y) <= 1), JSON.stringify(f.moves.map(g => ({ x: g.x, y: g.y, z: g.z, range: g.range }))));
  assert.equal(f.bot.pathfinder.movements, original);
});

test('ore access walks along a supported ledge before descending past a gap', async () => {
  const f = fixture(); f.put(7, 58, 0);
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      if (Math.abs(x) + Math.abs(z) <= 2) f.put(x, 62, z, 'air');
    }
  }
  const walk = f.bot.pathfinder.goto;
  let first = true;
  f.bot.pathfinder.goto = async goal => {
    if (first) { first = false; throw new Error('No walking route to buried ore'); }
    assert.equal(f.bot.pathfinder.movements.canDig, false);
    if (f.moves.length < 2) assert.equal(f.mined.length, 0, 'walk the ledge without excavating it');
    return walk(goal);
  };

  const result = await f.tool('mine_block').execute({ x: 7, y: 58, z: 0 }, { bot: f.bot });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.moves.slice(0, 3).map(({ x, y, z }) => [x, y, z]), [[1, 64, 0], [2, 64, 0], [3, 63, 0]]);
  assert.equal(f.inventory.raw_iron, 1);
});

test('a covered connected ore vein is finished beyond the requested minimum', async () => {
  const f = fixture(); f.put(2, 64, 0); f.put(3, 64, 0); f.put(3, 63, 0);
  const result = await f.tool('collect_blocks').execute({ blockType: 'iron_ore', count: 1, maxDistance: 16 }, { bot: f.bot });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.minedCount, 3);
  assert.equal(f.inventory.raw_iron, 3);
  assert.equal(result.veinComplete, true);
  assert.deepEqual(result.remainingVein, []);
});

test('finishVein false preserves the exact requested block count', async () => {
  const f = fixture(); f.put(2, 64, 0); f.put(3, 64, 0);
  const result = await f.tool('collect_blocks').execute({ blockType: 'iron_ore', count: 1, finishVein: false }, { bot: f.bot });
  assert.equal(result.minedCount, 1);
  assert.equal(f.inventory.raw_iron, 1);
});

test('floor ore is mined from adjacent supported ground', async () => {
  const f = fixture(); f.put(0, 63, 0);
  const result = await f.tool('mine_block').execute({ x: 0, y: 63, z: 0 }, { bot: f.bot });
  assert.equal(result.ok, true, result.error);
  assert.ok(f.moves.length > 0);
  assert.equal(f.inventory.raw_iron, 1);
});

test('ore below a solid floor is uncovered from the side rather than abandoned or mined straight down', async () => {
  const f = fixture(); f.put(0, 62, 0);
  const result = await f.tool('mine_block').execute({ x: 0, y: 62, z: 0 }, { bot: f.bot });
  assert.equal(result.ok, true, result.error);
  assert.ok(f.mined.some(b => b.block === 'stone'));
  assert.equal(f.inventory.raw_iron, 1);
});

test('dig waits for landing, uses the stone pick and records actual dig timing', async () => {
  const f = fixture(); f.put(2, 64, 0);
  f.bot.entity.onGround = false;
  const landing = setTimeout(() => { f.bot.entity.onGround = true; }, 50);
  try {
    const result = await f.tool('mine_block').execute({ x: 2, y: 64, z: 0 }, { bot: f.bot });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.digging.tool, 'stone_pickaxe');
    assert.equal(result.digging.onGround, true);
    assert.ok(result.digging.expectedMs > 0);
  } finally { clearTimeout(landing); }
});

test('access construction stops at protected terrain instead of tunnelling through it', async () => {
  const f = fixture(); f.put(6, 58, 0);
  f.bot.pathfinder.goto = async () => { throw new Error('NO_PATH'); };
  const target = new Vec3(6, 58, 0);
  const tool = createMiningTools({ config: f.config, memoryManager: { isProtectedPosition: p => ({ protected: !p.equals(target) }) } }).find(t => t.name === 'mine_block');
  await assert.rejects(tool.execute({ x: 6, y: 58, z: 0 }, { bot: f.bot }), { code: 'MINING_ACCESS_BLOCKED' });
  assert.equal(f.mined.length, 0);
});
