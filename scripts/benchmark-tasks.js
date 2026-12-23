'use strict';

const { performance } = require('node:perf_hooks');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { ToolRegistry } = require('../src/tools/registry');
const { createBuildingTools } = require('../src/tools/building');
const { createFarmingTools } = require('../src/tools/farming');
const { SurvivalRoutine } = require('../src/survival/survival-routine');
const { progressionJob } = require('../src/survival/progression-jobs');
const { recordAdditionTargets, verifyAdditions } = require('../src/planning/addition-verifier');
const { Planner } = require('../src/ai/planner');

function mockTaskManager() {
  return {
    activeTask: null,
    queue: [],
    processing: false,
    _processNext() {},
    emit() {},
    beginEmergency: async () => 'emerg-1',
    endEmergency() {},
  };
}

function mockMemory() {
  const facts = new Map();
  return {
    isProtectedPosition: () => ({ protected: false }),
    getFact: key => facts.get(key) || null,
    rememberFact: ({ key, content }) => facts.set(key, content),
    getChestAt: () => null,
  };
}

function makeRegistryFor(inventory, world, config) {
  const registry = new ToolRegistry({ config });
  const stats = { actions: 0 };
  registry.executeTool = async (name, args) => {
    stats.actions++;
    if (name === 'mine_block') {
      const k = `${args.x},${args.y},${args.z}`;
      const block = world.get(k) || 'air';
      if (block.endsWith('_log')) {
        world.delete(k);
        inventory[block] = (inventory[block] || 0) + 1;
        return { ok: true, minedBlock: block, minedCount: 1, pickupAttempted: true };
      }
      if (block === 'stone') {
        world.delete(k);
        inventory.cobblestone = (inventory.cobblestone || 0) + 1;
        return { ok: true, minedBlock: 'stone', minedCount: 1, pickupAttempted: true };
      }
      if (block === 'iron_ore') {
        world.delete(k);
        inventory.raw_iron = (inventory.raw_iron || 0) + 1;
        return { ok: true, minedBlock: 'iron_ore', minedCount: 1, pickupAttempted: true };
      }
      if (block === 'cobblestone' || block === 'dirt') {
        world.delete(k);
        inventory[block] = (inventory[block] || 0) + 1;
        return { ok: true, minedBlock: block, minedCount: 1, pickupAttempted: true };
      }
      return { ok: false, errorCode: 'BLOCK_NOT_FOUND' };
    }
    if (name === 'place_block') {
      const k = `${args.x},${args.y},${args.z}`;
      if ((inventory[args.blockType] || 0) <= 0) return { ok: false, errorCode: 'MISSING_INGREDIENTS' };
      inventory[args.blockType]--;
      world.set(k, args.blockType);
      return { ok: true, placed: true };
    }
    if (name === 'craft_item') {
      const item = args.itemName;
      const count = args.count || 1;
      if (item === 'oak_planks' && (inventory.oak_log || 0) >= 1) {
        inventory.oak_log--;
        inventory.oak_planks = (inventory.oak_planks || 0) + 4;
        return { ok: true, craftedCount: 4 };
      }
      if (item === 'crafting_table' && (inventory.oak_planks || 0) >= 4) {
        inventory.oak_planks -= 4;
        inventory.crafting_table = (inventory.crafting_table || 0) + 1;
        return { ok: true, craftedCount: 1 };
      }
      if (item === 'stick' && (inventory.oak_planks || 0) >= 2) {
        inventory.oak_planks -= 2;
        inventory.stick = (inventory.stick || 0) + 4;
        return { ok: true, craftedCount: 4 };
      }
      if (item === 'wooden_pickaxe' && (inventory.oak_planks || 0) >= 3 && (inventory.stick || 0) >= 2) {
        inventory.oak_planks -= 3;
        inventory.stick -= 2;
        inventory.wooden_pickaxe = (inventory.wooden_pickaxe || 0) + count;
        return { ok: true, craftedCount: count };
      }
      return { ok: false, errorCode: 'MISSING_INGREDIENTS' };
    }
    return { ok: false, errorCode: 'UNSUPPORTED_TOOL' };
  };
  return { registry, stats };
}

function makeSurvivalBot(world, inventory, { timeOfDay = 2000, position = new Vec3(0, 64, 0) } = {}) {
  const blocksByName = {
    air: { id: 0, name: 'air' },
    grass_block: { id: 1, name: 'grass_block' },
    oak_log: { id: 2, name: 'oak_log' },
    oak_leaves: { id: 3, name: 'oak_leaves' },
    stone: { id: 4, name: 'stone' },
    cobblestone: { id: 5, name: 'cobblestone' },
    iron_ore: { id: 6, name: 'iron_ore' },
    crafting_table: { id: 7, name: 'crafting_table' },
    furnace: { id: 8, name: 'furnace' },
  };
  const itemsByName = {
    oak_planks: { id: 100, name: 'oak_planks' },
    stick: { id: 101, name: 'stick' },
    crafting_table: { id: 102, name: 'crafting_table' },
    wooden_pickaxe: { id: 103, name: 'wooden_pickaxe' },
    bread: { id: 104, name: 'bread' },
  };
  const foodsByName = { bread: { foodPoints: 5, saturation: 6 } };
  const bot = {
    username: 'BenchBot',
    version: '26.1',
    health: 20,
    food: 20,
    time: { timeOfDay, day: 0, isDay: timeOfDay < 12541 },
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: position.clone(), yaw: 0, onGround: true },
    entities: {},
    inventory: {
      slots: [],
      items: () => Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })),
    },
    registry: { blocksByName, itemsByName, foodsByName, entitiesByName: {} },
    blockAt(p) {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      const explicit = world.get(k);
      const name = explicit || (Math.floor(p.y) < 64 ? 'grass_block' : 'air');
      return {
        name,
        position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
        boundingBox: ['air', 'cave_air'].includes(name) ? 'empty' : 'block',
        biome: { name: 'minecraft:forest' },
        skyLight: 15,
        getProperties: () => ({ persistent: 'false' }),
      };
    },
    findBlock({ matching, useExtraInfo, maxDistance = 16 }) {
      const hits = this.findBlocks({ matching, useExtraInfo, maxDistance, count: 1 });
      return hits.length ? this.blockAt(hits[0]) : null;
    },
    findBlocks({ matching, useExtraInfo, maxDistance = 16, count = 48 }) {
      const hits = [];
      for (const [k, name] of world.entries()) {
        const [x, y, z] = k.split(',').map(Number);
        const pos = new Vec3(x, y, z);
        if (pos.distanceTo(bot.entity.position) > maxDistance) continue;
        const blk = bot.blockAt(pos);
        const ok = typeof matching === 'function' ? matching(blk) : blk.name === matching || blocksByName[blk.name]?.id === matching;
        if (!ok) continue;
        if (useExtraInfo && !useExtraInfo(blk)) continue;
        hits.push(pos);
        if (hits.length >= count) break;
      }
      return hits;
    },
    on() {},
    removeListener() {},
  };
  return bot;
}

async function runScenario(id, fn) {
  const start = performance.now();
  try {
    const out = await fn();
    return {
      id,
      ok: Boolean(out.ok),
      elapsedMs: Number((performance.now() - start).toFixed(2)),
      deaths: out.deaths || 0,
      healthLost: out.healthLost || 0,
      modelRequests: out.modelRequests || 0,
      details: out.details || {},
    };
  } catch (err) {
    return {
      id,
      ok: false,
      elapsedMs: Number((performance.now() - start).toFixed(2)),
      deaths: 0,
      healthLost: 0,
      modelRequests: 0,
      error: err.message,
    };
  }
}

async function woodToTools() {
  const config = buildConfig({ SURVIVAL_LOCAL_PROGRESSION_ENABLED: 'true', SURVIVAL_BOOTSTRAP_ENABLED: 'true' });
  const world = new Map([
    ['2,64,0', 'oak_log'],
    ['2,65,0', 'oak_log'],
    ['2,66,0', 'oak_log'],
    ['2,67,0', 'oak_leaves'],
  ]);
  const inventory = {};
  const bot = makeSurvivalBot(world, inventory, { timeOfDay: 2000 });
  const { registry, stats } = makeRegistryFor(inventory, world, config);
  const routine = new SurvivalRoutine({
    config, registry, survivalManager: { _emergencyRunning: false },
    taskManager: mockTaskManager(), memoryManager: mockMemory(), now: () => 10000,
  });
  routine.bot = bot;
  routine.origin = bot.entity.position.clone();
  routine.biome = { name: 'forest', forest: true, underground: false };
  routine.nextHuntStatus = 0;

  for (let i = 0; i < 14; i++) {
    const target = routine.starterTarget(bot, routine.counts(bot));
    const action = target && routine.starterAction(bot, routine.counts(bot), target);
    if (!action) break;
    await routine.run(bot, action, false);
    if ((inventory.wooden_pickaxe || 0) >= 1) break;
  }
  return {
    ok: (inventory.wooden_pickaxe || 0) >= 1 && (inventory.crafting_table || 0) >= 1,
    deaths: 0,
    healthLost: 20 - bot.health,
    modelRequests: 0,
    details: { actions: stats.actions, woodenPickaxe: inventory.wooden_pickaxe || 0, craftingTable: inventory.crafting_table || 0 },
  };
}

async function mineIron() {
  const config = buildConfig({ SURVIVAL_LOCAL_PROGRESSION_ENABLED: 'true', SURVIVAL_BOOTSTRAP_ENABLED: 'true' });
  const world = new Map([['3,64,0', 'iron_ore']]);
  const inventory = { crafting_table: 1, furnace: 1, stone_pickaxe: 1, stone_axe: 1, stone_shovel: 1, bread: 6 };
  const bot = makeSurvivalBot(world, inventory, { timeOfDay: 3000 });
  const { registry, stats } = makeRegistryFor(inventory, world, config);
  const routine = new SurvivalRoutine({
    config, registry, survivalManager: { _emergencyRunning: false },
    taskManager: mockTaskManager(), memoryManager: mockMemory(), now: () => 20000,
  });
  routine.bot = bot;
  routine.origin = bot.entity.position.clone();
  routine.biome = { name: 'plains', forest: false, underground: false };

  const job = progressionJob(routine, bot, routine.counts(bot));
  if (job.action) await routine.run(bot, job.action, false);
  return {
    ok: job.id === 'mine-iron' && (inventory.raw_iron || 0) >= 1,
    deaths: 0,
    healthLost: 20 - bot.health,
    modelRequests: 0,
    details: { job: job.id, actions: stats.actions, rawIron: inventory.raw_iron || 0 },
  };
}

async function smallShelterNight() {
  const config = buildConfig({ SURVIVAL_LOCAL_PROGRESSION_ENABLED: 'true', SURVIVAL_BOOTSTRAP_ENABLED: 'true' });
  const world = new Map();
  const inventory = { cobblestone: 12 };
  const bot = makeSurvivalBot(world, inventory, { timeOfDay: 18000 });
  const { registry, stats } = makeRegistryFor(inventory, world, config);
  const routine = new SurvivalRoutine({
    config, registry, survivalManager: { _emergencyRunning: false },
    taskManager: mockTaskManager(), memoryManager: mockMemory(), now: () => 30000,
  });
  routine.bot = bot;
  routine.origin = bot.entity.position.clone();

  for (let i = 0; i < 12; i++) {
    const action = routine.emergencyHideoutAction(bot, routine.counts(bot), { urgent: false });
    if (action?.hold) break;
    if (!action) break;
    await routine.run(bot, action, false);
  }
  const sealed = routine.emergencyHideoutAction(bot, routine.counts(bot), { urgent: false })?.hold === true;
  const nudgeBlocked = routine.idleNudgeAction(bot, {}) === null && routine.escapeFoliageAction(bot) === null;

  bot.time = { timeOfDay: 1000, day: 1, isDay: true };
  const openAction = routine.emergencyHideoutAction(bot, routine.counts(bot), { urgent: false });
  if (openAction) await routine.run(bot, openAction, false);
  const reopened = routine.emergencyHideout === null;
  return {
    ok: sealed && nudgeBlocked && reopened,
    deaths: 0,
    healthLost: 20 - bot.health,
    modelRequests: 0,
    details: { sealed, nudgeBlocked, reopened, actions: stats.actions },
  };
}

async function upperFloorAddition() {
  const bounds = { minX: -165, maxX: -159, minY: 67, maxY: 78, minZ: -52, maxZ: -44 };
  const config = buildConfig({ OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'test' });
  const world = new Map();
  const key = p => `${p.x},${p.y},${p.z}`;
  for (let x = -165; x <= -159; x++) for (let z = -52; z <= -44; z++) {
    world.set(`${x},67,${z}`, 'cobblestone');
    world.set(`${x},72,${z}`, z >= -46 ? 'oak_planks' : 'cobblestone');
    for (let y = 68; y <= 71; y++) {
      if (x === -165 || x === -159 || z === -52 || z === -44) world.set(`${x},${y},${z}`, 'oak_planks');
    }
  }
  for (const [x, name] of [[-164, 'crafting_table'], [-163, 'furnace'], [-160, 'chest']]) world.set(`${x},68,-45`, name);
  for (const [z, count] of [[-50, 2], [-49, 2], [-48, 4], [-47, 5], [-46, 5]]) {
    for (let x = -164; x < -164 + count; x++) world.set(`${x},71,${z}`, 'oak_planks');
  }
  world.set('-162,68,-44', 'oak_door');
  world.set('-162,69,-44', 'oak_door');
  const fixtures = [...world].filter(([, name]) => ['crafting_table', 'furnace', 'chest', 'oak_door'].includes(name));
  const items = [{ name: 'oak_planks', count: 26 }, { name: 'cobblestone', count: 59 }];
  const bot = {
    version: '1.20.4', health: 20, food: 20, game: { dimension: 'overworld' },
    entity: { position: new Vec3(-161.3, 68, -45.5) }, inventory: { slots: [], items: () => items },
    blockAt(p) { const name = world.get(key(p)) || 'air'; return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' }; },
    equip: async item => { bot.heldItem = item; },
    dig: async block => { world.delete(key(block.position)); },
    placeBlock: async (ref, face) => { world.set(key(ref.position.plus(face)), bot.heldItem.name); },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); }, setGoal: () => {} },
  };
  const registry = new ToolRegistry({ config });
  registry.registerMany(createBuildingTools({ config }));
  const task = { instruction: 'add stairs and an upper floor', progress: {} };

  const preview = await registry.executeTool('add_upper_floor', { ...bounds, previewOnly: true }, { bot, task });
  const previewClean = preview.ok === true && preview.previewOnly === true && !task.progress.additionTargets;
  const result = await registry.executeTool('add_upper_floor', bounds, { bot, task });
  const fixturesIntact = fixtures.every(([pos, name]) => world.get(pos) === name);
  const v = result.verification || {};
  return {
    ok: previewClean && result.ok === true && v.floorVerified === true && v.stairsVerified === true && v.stairHeadroomClear === true && fixturesIntact,
    deaths: 0,
    healthLost: 0,
    modelRequests: 0,
    details: { previewClean, floorVerified: v.floorVerified, stairsVerified: v.stairsVerified, stairLength: v.stairLength, fixturesIntact },
  };
}

async function resumeInterruptedBuild() {
  const world = new Map();
  const config = buildConfig();
  const bot = {
    entity: { position: new Vec3(0, 68, 2) },
    inventory: { slots: [], items: () => [{ name: 'oak_planks', count: 64 }] },
    blockAt(p) {
      const name = world.get(`${p.x},${p.y},${p.z}`) || (p.y === 67 ? 'stone' : 'air');
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    equip: async () => {},
    placeBlock: async (ref, face) => { const p = ref.position.plus(face); world.set(`${p.x},${p.y},${p.z}`, 'oak_planks'); },
    pathfinder: { goto: async goal => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); }, setGoal: () => {} },
  };
  const registry = new ToolRegistry({ config });
  registry.registerMany(createBuildingTools({ config }));
  const operations = [
    { op: 'stairs', block: 'oak_planks', x: 0, y: 68, z: 0, steps: 5, direction: 'east' },
    { op: 'floor', block: 'oak_planks', minX: 4, maxX: 6, minY: 72, maxY: 72, minZ: 1, maxZ: 3 },
  ];
  const task = { instruction: 'add stairs and make an upper floor', progress: { additionBaseY: 67 }, plan: [], currentStep: 0 };
  let index = 0;
  let modelRequests = 0;
  const planner = new Planner({
    config,
    toolCaller: {
      async runCycle({ onToolResult }) {
        modelRequests++;
        const args = { operations: [operations[index++]] };
        const result = await registry.executeTool('edit_structure', args, { bot });
        await onToolResult({ toolCall: { name: 'edit_structure', arguments: args }, result });
        return { status: 'completed', finalText: 'Done', messages: [], executedTools: [{ name: 'edit_structure', result }] };
      },
    },
  });
  const first = await planner.runReasoningCycle({ task, bot });
  const partialIncomplete = verifyAdditions(task, bot).complete === false;
  const second = await planner.runReasoningCycle({ task, bot });
  const v = task.progress.additionVerification || {};
  return {
    ok: first.status === 'budget_exhausted' && partialIncomplete && second.status === 'completed' && v.complete === true && v.floorVerified === true && v.stairsVerified === true,
    deaths: 0,
    healthLost: 0,
    modelRequests,
    details: { firstStatus: first.status, secondStatus: second.status, verifiedCount: v.verifiedCount, expectedCount: v.expectedCount },
  };
}

async function cropFarming() {
  const config = buildConfig();
  const world = new Map([
    ['0,63,0', 'water'],
    ['1,63,0', 'farmland'],
    ['2,63,0', 'farmland'],
    ['1,64,0', 'wheat'],
    ['2,64,0', 'wheat'],
    ['3,63,0', 'dirt'],
  ]);
  const inventory = { wheat_seeds: 2, wooden_hoe: 1 };
  const bot = {
    version: '26.1', health: 20, food: 20, game: { dimension: 'overworld' },
    entity: { position: new Vec3(1, 64, 1) },
    inventory: {
      slots: [],
      items: () => Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
    },
    blockAt(p) {
      const k = `${p.x},${p.y},${p.z}`;
      const name = world.get(k) || (p.y < 63 ? 'stone' : 'air');
      return {
        name,
        position: p,
        boundingBox: ['air', 'wheat'].includes(name) ? 'empty' : 'block',
        getProperties: () => name === 'wheat' ? { age: p.x === 1 ? '7' : '3' } : name === 'farmland' ? { moisture: '7' } : {},
      };
    },
    async equip(item) { bot.heldItem = item; },
    async dig(blk) {
      if (blk.name === 'wheat') {
        world.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
        inventory.wheat = (inventory.wheat || 0) + 1;
        inventory.wheat_seeds = (inventory.wheat_seeds || 0) + 2;
      }
    },
    async activateBlock(blk) {
      if (blk.name === 'dirt' && bot.heldItem?.name === 'wooden_hoe') {
        world.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'farmland');
      }
    },
    async placeBlock(ref, face) {
      const pos = ref.position.plus(face);
      if (bot.heldItem?.name === 'wheat_seeds' && ref.name === 'farmland') {
        inventory.wheat_seeds--;
        world.set(`${pos.x},${pos.y},${pos.z}`, 'wheat');
      }
    },
  };
  const registry = new ToolRegistry({ config });
  registry.registerMany(createFarmingTools());
  const inspect = await registry.executeTool('farm_crops', { action: 'inspect', radius: 4 }, { bot });
  const cycle = await registry.executeTool('farm_crops', { action: 'cycle', radius: 4, maxPlots: 4 }, { bot });
  return {
    ok: inspect.ok && inspect.waterNearby && inspect.matureFound === 1 && inspect.growingCount === 1 &&
      cycle.ok && cycle.harvested === 1 && cycle.replanted === 1 && cycle.tilled === 1 && cycle.planted === 2 &&
      (cycle.itemGains.wheat || 0) >= 1,
    deaths: 0,
    healthLost: 0,
    modelRequests: 0,
    details: { harvested: cycle.harvested, tilled: cycle.tilled, planted: cycle.planted, replanted: cycle.replanted, wheatGain: cycle.itemGains.wheat || 0 },
  };
}

async function crampedHoleRecovery() {
  const config = buildConfig({ SURVIVAL_LOCAL_PROGRESSION_ENABLED: 'true', SURVIVAL_BOOTSTRAP_ENABLED: 'true' });
  const world = new Map();
  const inventory = { crafting_table: 1, cobblestone: 10, stick: 4, black_bed: 1 };
  const bot = makeSurvivalBot(world, inventory, { timeOfDay: 3000, position: new Vec3(10, 64, 10) });
  let clock = 50000;
  const registry = new ToolRegistry({ config });
  registry.executeTool = async (name) => {
    if (name === 'craft_item') return { ok: false, errorCode: 'CRAFTING_TABLE_REQUIRED' };
    if (name === 'go_to_surface') {
      bot.entity.position = new Vec3(10, 70, 10);
      return { ok: true };
    }
    return { ok: false, errorCode: 'UNSUPPORTED_TOOL' };
  };
  const routine = new SurvivalRoutine({
    config, registry, survivalManager: { _emergencyRunning: false },
    taskManager: mockTaskManager(), memoryManager: mockMemory(), now: () => clock,
  });
  routine.bot = bot;
  routine.origin = bot.entity.position.clone();
  routine.biome = { name: 'dripstone_caves', underground: true };
  routine.recentAttempts = [];
  routine.failureWarnings = new Map();
  routine._loopBreaker = { sig: null, count: 0, escapeNeeded: false };

  const craftAction = { key: 'craft:stone_pickaxe', label: 'Craft stone_pickaxe', tool: 'craft_item', args: { itemName: 'stone_pickaxe', count: 1 } };
  for (let i = 0; i < 3; i++) await routine.run(bot, craftAction, false);
  const cooledMs = (routine.failures.get('craft:stone_pickaxe') || 0) - clock;
  const starterBlocked = routine.starterAction(bot, routine.counts(bot), 'stone_pickaxe') === null;
  const escapeTriggered = routine._loopBreaker.escapeNeeded === true;

  await routine.run(bot, { key: 'biome:surface:dig', label: 'Escape', tool: 'go_to_surface', args: { walkOnly: false } }, false);
  const clearedAfterMove = routine._loopBreaker.escapeNeeded === false && routine.ready({ key: 'station:table:unreachable' });
  return {
    ok: cooledMs >= 300000 && starterBlocked && escapeTriggered && clearedAfterMove,
    deaths: 0,
    healthLost: 0,
    modelRequests: 0,
    details: { cooledMs, starterBlocked, escapeTriggered, clearedAfterMove },
  };
}

function formatTable(report) {
  const lines = [
    `Task Benchmark Scoreboard (${report.passed}/${report.total} passed | ${report.totalElapsedMs}ms | deaths=${report.totalDeaths} | healthLost=${report.totalHealthLost} | llmRequests=${report.totalModelRequests})`,
    `${'Scenario'.padEnd(26)} ${'Result'.padEnd(7)} ${'Time'.padEnd(10)} ${'Deaths'.padEnd(7)} ${'HP Lost'.padEnd(8)} ${'LLM'.padEnd(5)} Details`,
    '-'.repeat(100),
  ];
  for (const row of report.scenarios) {
    const details = row.error ? `ERR: ${row.error}` : JSON.stringify(row.details);
    lines.push(`${row.id.padEnd(26)} ${(row.ok ? 'PASS' : 'FAIL').padEnd(7)} ${(row.elapsedMs + 'ms').padEnd(10)} ${String(row.deaths).padEnd(7)} ${String(row.healthLost).padEnd(8)} ${String(row.modelRequests).padEnd(5)} ${details}`);
  }
  return lines.join('\n');
}

async function main() {
  const scenarios = [
    await runScenario('wood_to_tools', woodToTools),
    await runScenario('mine_iron', mineIron),
    await runScenario('small_shelter_night', smallShelterNight),
    await runScenario('upper_floor_addition', upperFloorAddition),
    await runScenario('resume_interrupted_build', resumeInterruptedBuild),
    await runScenario('crop_farming', cropFarming),
    await runScenario('cramped_hole_recovery', crampedHoleRecovery),
  ];
  const report = {
    benchmark: 'offline_task_scoreboard',
    timestamp: new Date().toISOString(),
    passed: scenarios.filter(s => s.ok).length,
    total: scenarios.length,
    totalElapsedMs: Number(scenarios.reduce((sum, s) => sum + s.elapsedMs, 0).toFixed(2)),
    totalDeaths: scenarios.reduce((sum, s) => sum + s.deaths, 0),
    totalHealthLost: scenarios.reduce((sum, s) => sum + s.healthLost, 0),
    totalModelRequests: scenarios.reduce((sum, s) => sum + s.modelRequests, 0),
    scenarios,
  };
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTable(report)}\n`);
  }
  if (report.passed !== report.total) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(err => {
    process.stderr.write(`Task benchmark failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { main };
