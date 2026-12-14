'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { attachBotEvents } = require('../src/bot/events');
const {
  MEMORY_TYPES,
  ACTIVITIES,
  ExtendedSensor,
  ExtendedBehaviour,
  FirstApplicableBehaviour,
  SequentialBehaviour,
  SmartBrain,
} = require('../src/brain/smart-brain');
const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');

test('SmartBrain manages expirable working memory, sensor scanRate, and priority behaviour groups', () => {
  let fakeNow = 1000;
  const brain = new SmartBrain({
    config: buildConfig(),
    minTickIntervalMs: 50,
    now: () => fakeNow,
  });

  // Expirable working memory
  brain.setMemory(MEMORY_TYPES.NEARBY_ITEMS, [{ id: 1 }], 500);
  assert.equal(brain.hasMemory(MEMORY_TYPES.NEARBY_ITEMS), true);
  fakeNow += 600;
  brain.forgetOutdatedMemories(fakeNow);
  assert.equal(brain.hasMemory(MEMORY_TYPES.NEARBY_ITEMS), false);

  // Unreachable target working memory
  brain.markUnreachableTarget(new Vec3(-15, 74, 19), 'PATH_TIMEOUT', 10000);
  assert.equal(brain.isTargetUnreachable(new Vec3(-15, 74, 19)), true);

  // Sensor scanRate respects interval
  let scans = 0;
  brain.addSensor(
    new ExtendedSensor({
      name: 'RateSensor',
      scanRateMs: 1000,
      sense: () => {
        scans += 1;
      },
    })
  );

  // FirstApplicableBehaviour runs first valid branch cleanly with cooldown
  const log = [];
  const first = new ExtendedBehaviour({
    name: 'First',
    cooldownMs: 2000,
    runForMs: 100,
    startCondition: () => log.length === 0,
    whenStarting: () => log.push('first'),
  });
  const second = new ExtendedBehaviour({
    name: 'Second',
    startCondition: () => true,
    whenStarting: () => log.push('second'),
  });
  brain.addActivity(ACTIVITIES.IDLE, new FirstApplicableBehaviour([first, second]), 10);

  const bot = { entity: { position: new Vec3(0, 64, 0) }, health: 20 };
  brain.attachBot(bot);

  brain.tick(fakeNow);
  assert.equal(scans, 1);
  assert.deepEqual(log, ['first']);

  fakeNow += 150;
  brain.tick(fakeNow);
  assert.equal(scans, 1, 'scanRateMs=1000 should suppress immediate second scan');
  assert.deepEqual(log, ['first', 'second']);

  // SequentialBehaviour steps through children in order and resets on resetIf
  const seqTrace = [];
  let shouldReset = false;
  const seq = new SequentialBehaviour(
    [
      new ExtendedBehaviour({
        name: 'Step1',
        runForMs: 50,
        whenStarting: () => seqTrace.push('step1'),
      }),
      new ExtendedBehaviour({
        name: 'Step2',
        runForMs: 50,
        whenStarting: () => seqTrace.push('step2'),
      }),
    ],
    { resetIf: () => shouldReset }
  );
  seq.tick({ brain }, 5000);
  assert.deepEqual(seqTrace, ['step1']);
  seq.tick({ brain }, 5060);
  assert.deepEqual(seqTrace, ['step1', 'step2']);
  shouldReset = true;
  seq.tick({ brain }, 5070);
  assert.equal(seq.isRunning(), false);
});

test('SmartBrainLib high-priority reflexes float in water, block projectiles with shield, and evade creepers', async () => {
  let fakeNow = 10000;
  const cfg = buildConfig({ LOW_HEALTH_THRESHOLD: '8', CRITICAL_HEALTH_THRESHOLD: '5' });
  let emergencyCalls = 0;
  const fakeSurvivalManager = {
    handleCriticalHealth: async () => {
      emergencyCalls += 1;
      return { ok: true };
    },
    handleAttacked: async () => {},
  };

  const smartBrain = createDefaultSmartBrain({
    config: cfg,
    survivalManager: fakeSurvivalManager,
    now: () => fakeNow,
  });

  const controlStates = {};
  const equipped = [];
  let shieldActive = false;
  const shieldItem = { name: 'shield', count: 1, slot: 9 };

  const bot = {
    username: 'DimpyKhurana',
    health: 20,
    food: 20,
    entity: {
      position: new Vec3(0, 64, 0),
      isInWater: true,
      isInLava: false,
    },
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [shieldItem],
    },
    entities: {
      101: {
        id: 101,
        name: 'arrow',
        type: 'projectile',
        position: new Vec3(4, 65, 0),
        velocity: new Vec3(-1, 0, 0),
      },
    },
    blockAt: () => ({ name: 'water', boundingBox: 'empty' }),
    setControlState: (state, val) => {
      controlStates[state] = val;
    },
    clearControlStates: () => {},
    equip: async (item, dest) => {
      equipped.push({ item: item.name, dest });
      if (dest === 'off-hand') bot.inventory.slots[45] = item;
    },
    activateItem: (offHand) => {
      if (offHand) shieldActive = true;
    },
    deactivateItem: () => {
      shieldActive = false;
    },
    lookAt: async () => {},
  };

  smartBrain.attachBot(bot);
  const res1 = smartBrain.tick(fakeNow, { force: true });
  await new Promise((r) => setTimeout(r, 15));

  // CORE FloatToSurfaceOfFluid jumps while in water AND DEFEND BlockWithShield raises shield against arrow!
  assert.equal(res1.activity, ACTIVITIES.DEFEND);
  assert.equal(controlStates.jump, true);
  assert.equal(equipped.some((e) => e.item === 'shield' && e.dest === 'off-hand'), true);
  assert.equal(shieldActive, true);

  // When creeper gets within 4.5 blocks AND health drops critical, SURVIVAL overrides DEFEND!
  bot.entity.isInWater = false;
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
  bot.health = 4;
  bot.entities = {
    202: { id: 202, name: 'creeper', type: 'hostile', position: new Vec3(3, 64, 0) },
  };
  fakeNow += 500;
  const res2 = smartBrain.tick(fakeNow, { force: true });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(res2.activity, ACTIVITIES.SURVIVAL);
  assert.equal(controlStates.jump, false);
  assert.equal(shieldActive, false);
  assert.equal(emergencyCalls, 1);
});

test('ExperienceBrain hosts SmartBrainLib summary and attachBotEvents does not falsely blame distant neutral enderman', () => {
  const cfg = buildConfig({ SMART_BRAIN_ENABLED: 'true' });
  const mem = new MemoryManager(':memory:');
  const smartBrain = createDefaultSmartBrain({ config: cfg });
  const expBrain = new ExperienceBrain({ memoryManager: mem, config: cfg, smartBrain });

  const bot = Object.assign(new EventEmitter(), {
    username: 'DimpyKhurana',
    health: 20,
    food: 20,
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0), isInWater: false, isInLava: false },
    inventory: { slots: new Array(46).fill(null), items: () => [] },
    entities: {
      301: { id: 301, name: 'enderman', type: 'hostile', position: new Vec3(12, 64, 0) },
    },
    nearestEntity(pred) {
      return Object.values(this.entities).find((e) => pred(e)) || null;
    },
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
  });

  const hurts = [];
  const emitter = Object.assign(new EventEmitter(), {});
  emitter.on('bot_hurt', (e) => hurts.push(e));

  attachBotEvents(bot, { config: cfg, logger: { debug: () => {}, warn: () => {}, info: () => {} }, memoryManager: mem, emitter });
  expBrain.attachBot(bot);

  // Neutral enderman 12 blocks away should NOT be blamed when bot takes fall/environment damage
  bot.emit('entityHurt', bot.entity);
  assert.equal(hurts.length, 1);
  assert.equal(hurts[0].attacker, null);

  // Physics tick drives SmartBrain inside ExperienceBrain
  bot.emit('physicsTick');
  const stats = expBrain.getStats();
  assert.ok(stats.smartBrain);
  assert.equal(stats.smartBrain.enabled, true);
  assert.ok(stats.smartBrain.ticks >= 1);

  expBrain.detachBot();
  mem.close();
});
