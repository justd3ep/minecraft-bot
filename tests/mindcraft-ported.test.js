'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');
const { ACTIVITIES, MEMORY_TYPES } = require('../src/brain/smart-brain');
const { createMovementTools } = require('../src/tools/movement');
const { createInteractionTools } = require('../src/tools/interaction');

test('SmartBrainLib quenches fire/lava hazard with water_bucket in overworld but not in the_nether', async () => {
  const cfg = buildConfig({});
  let fakeNow = 20000;
  const smartBrain = createDefaultSmartBrain({ config: cfg, now: () => fakeNow });

  const actions = [];
  const waterBucket = { name: 'water_bucket', count: 1, slot: 9 };
  const bot = {
    username: 'DimpyKhurana',
    health: 16,
    food: 20,
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0), yaw: 0, isInWater: false, isInLava: false },
    inventory: { slots: new Array(46).fill(null), items: () => [waterBucket] },
    entities: {},
    blockAt: (p) => (p && p.y === 64 ? { name: 'fire', boundingBox: 'empty' } : { name: 'stone', boundingBox: 'block' }),
    equip: async (item, dest) => actions.push({ type: 'equip', item: item.name, dest }),
    look: async (yaw, pitch) => actions.push({ type: 'look', pitch: Number(pitch.toFixed(2)) }),
    activateItem: (offHand) => actions.push({ type: 'activate', offHand }),
  };

  smartBrain.attachBot(bot);
  const res1 = smartBrain.tick(fakeNow, { force: true });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(res1.activity, ACTIVITIES.SURVIVAL);
  assert.equal(actions.some((a) => a.type === 'equip' && a.item === 'water_bucket'), true);
  assert.equal(actions.some((a) => a.type === 'activate' && a.offHand === false), true);
  assert.equal(smartBrain.getMemory(MEMORY_TYPES.ACTIVE_THREAT_RESPONSE), 'extinguish_water_bucket');

  // Verify Nether safeguard skips water_bucket dump
  actions.length = 0;
  bot.game.dimension = 'the_nether';
  fakeNow += 3000;
  smartBrain.tick(fakeNow, { force: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(actions.some((a) => a.type === 'activate'), false);
});

test('go_to_surface finds highest open column and navigates there safely', async () => {
  const cfg = buildConfig({ MAX_NAVIGATION_DISTANCE: '250' });
  const tools = Object.fromEntries(createMovementTools({ config: cfg }).map((t) => [t.name, t]));
  let movedGoal = null;

  const bot = new EventEmitter();
  bot.entity = { position: new Vec3(10, 20, 10) };
  bot.blockAt = (pos) => {
    if (pos.y > 68) return { name: 'air' };
    if (pos.y === 68) return { name: 'grass_block' };
    return { name: 'stone' };
  };
  bot.pathfinder = {
    isMoving: () => true,
    setGoal: (goal) => {
      movedGoal = goal;
      setTimeout(() => {
        bot.entity.position = new Vec3(10, 69, 10);
        bot.emit('goal_reached');
      }, 10);
    },
  };

  const res = await tools.go_to_surface.execute({ searchRadius: 2 }, { bot });
  assert.equal(res.ok, true);
  assert.deepEqual(res.surfaceTarget, { x: 10, y: 69, z: 10 });
  assert.equal(movedGoal.y, 69);
});

test('Interaction tools handle sleep_in_bed, activate_block, use_item_on safety, and villager trades', async () => {
  const cfg = buildConfig({});
  const mem = new MemoryManager(':memory:');
  mem.addProtectedZone({
    name: 'home',
    min: { x: -5, y: 60, z: -5 },
    max: { x: 5, y: 75, z: 5 },
    reason: 'Player house',
  });

  const tools = Object.fromEntries(
    createInteractionTools({ config: cfg, memoryManager: mem }).map((t) => [t.name, t])
  );

  let windowClosedCount = 0;
  let tradedCall = null;
  let sleeping = false;
  const activated = [];

  const invItems = [
    { name: 'flint_and_steel', count: 1, type: 259, slot: 9 },
    { name: 'lava_bucket', count: 1, type: 327, slot: 10 },
    { name: 'iron_hoe', count: 1, type: 292, slot: 11 },
    { name: 'wheat_seeds', count: 5, type: 295, slot: 12 },
    { name: 'emerald', count: 10, type: 388, slot: 13 },
  ];

  const bot = new EventEmitter();
  bot.entity = { position: new Vec3(0, 64, 0) };
  bot.isSleeping = false;
  bot.pathfinder = {
    isMoving: () => true,
    setGoal: (goal) => {
      if (!goal) return;
      setTimeout(() => {
        bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
        bot.emit('goal_reached');
      }, 10);
    },
  };
  bot.inventory = {
    slots: [null, ...invItems],
    items: () => invItems,
  };
  bot.entities = {
    77: { id: 77, name: 'villager', position: new Vec3(1, 64, 1), metadata: [] },
  };
  bot.blockAt = (p) => {
    if (p.x === 2 && p.y === 64 && p.z === 0) return { name: 'red_bed', position: p };
    if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'oak_door', position: p, _properties: { open: false } };
    if (p.x === 1 && p.y === 64 && p.z === 1) return { name: 'iron_door', position: p, _properties: { open: false } };
    if (p.x === 10 && p.y === 64 && p.z === 10) return { name: 'obsidian', position: p };
    if (p.x === 0 && p.y === 63 && p.z === 1) return { name: 'dirt', position: p };
    return { name: 'air', position: p };
  };
  bot.findBlocks = ({ matching }) => {
    const candidates = [new Vec3(2, 64, 0), new Vec3(1, 64, 0), new Vec3(10, 64, 10)];
    return candidates.filter((p) => matching(bot.blockAt(p)));
  };
  bot.lookAt = async () => {};
  bot.equip = async () => {};
  bot.activateBlock = async (blk) => activated.push(blk.name);
  bot.sleep = async () => {
    sleeping = true;
    bot.isSleeping = true;
    setTimeout(() => {
      sleeping = false;
      bot.isSleeping = false;
      bot.emit('wake');
    }, 15);
  };
  bot.openVillager = async () => ({
    slots: invItems,
    trades: [
      {
        inputItem1: { name: 'emerald', displayName: 'Emerald', type: 388, count: 4 },
        inputItem2: null,
        outputItem: { name: 'ender_pearl', displayName: 'Ender Pearl', type: 368, count: 1 },
        nbTradeUses: 0,
        maximumNbTradeUses: 12,
        disabled: false,
      },
    ],
    close: () => {
      windowClosedCount += 1;
    },
  });
  bot.trade = async (_win, zeroIdx, qty) => {
    tradedCall = { zeroIdx, qty };
  };

  // 1. sleep_in_bed sets spawn bed location
  const sleepRes = await tools.sleep_in_bed.execute({}, { bot });
  assert.equal(sleepRes.ok, true);
  assert.equal(sleepRes.wokeNormally, true);
  assert.equal(sleeping, false);
  assert.ok(mem.getLocation('bed'));

  // 2. activate_block opens oak_door and rejects iron_door
  const doorOk = await tools.activate_block.execute({ x: 1, y: 64, z: 0 }, { bot });
  assert.equal(doorOk.ok, true);
  assert.equal(doorOk.block, 'oak_door');
  const doorIron = await tools.activate_block.execute({ x: 1, y: 64, z: 1 }, { bot });
  assert.equal(doorIron.ok, false);
  assert.equal(doorIron.errorCode, 'REQUIRES_REDSTONE');

  // 3. use_item_on enforces protected zone on lava_bucket, works for obsidian ignition and hoe+seeds
  const lavaBlocked = await tools.use_item_on.execute({ itemName: 'lava_bucket', targetType: 'block', x: 0, y: 64, z: 0 }, { bot });
  assert.equal(lavaBlocked.ok, false);
  assert.equal(lavaBlocked.errorCode, 'PROTECTED_AREA');

  const portalIgnite = await tools.use_item_on.execute({ itemName: 'flint_and_steel', targetType: 'block', targetName: 'obsidian' }, { bot });
  assert.equal(portalIgnite.ok, true);
  assert.equal(portalIgnite.block, 'obsidian');

  const farmRes = await tools.use_item_on.execute(
    { itemName: 'iron_hoe', targetType: 'block', x: 0, y: 63, z: 1, followUpItemName: 'wheat_seeds' },
    { bot }
  );
  assert.equal(farmRes.ok, true);
  assert.equal(farmRes.followUpUsed, 'wheat_seeds');

  // 4. Villager inspection & trading always close window and validate item count
  const tradesRes = await tools.get_villager_trades.execute({}, { bot });
  assert.equal(tradesRes.ok, true);
  assert.equal(tradesRes.trades[0].output.name, 'ender_pearl');

  const tradeTooMany = await tools.trade_with_villager.execute({ tradeIndex: 1, count: 5 }, { bot });
  assert.equal(tradeTooMany.ok, false);
  assert.equal(tradeTooMany.errorCode, 'INSUFFICIENT_ITEMS');

  const tradeOk = await tools.trade_with_villager.execute({ tradeIndex: 1, count: 2 }, { bot });
  assert.equal(tradeOk.ok, true);
  assert.deepEqual(tradedCall, { zeroIdx: 0, qty: 2 });
  assert.equal(windowClosedCount, 3);

  mem.close();
});
