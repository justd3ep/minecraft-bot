'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const AStar = require('mineflayer-pathfinder/lib/astar');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { LocalThoughtCache } = require('../src/brain/local-thought-cache');
const { ToolRegistry } = require('../src/tools/registry');
const { Planner } = require('../src/ai/planner');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { createLearnedRiskCost, attachLearnedRiskCost } = require('../src/bot/learned-navigation-risk');
const { SurvivalRoutine } = require('../src/survival/survival-routine');
const { auditLearningHistory } = require('../src/memory/learning-audit');

function fixture(t) {
  const config = buildConfig({ MC_HOST: 'first.local', MC_USERNAME: 'Learner', BRAIN_WRITE_SKILLS: 'false', AI_LOCAL_FAST_THOUGHTS: 'false', AI_DECISION_INTERVAL_MS: '0' });
  const memory = new MemoryManager(':memory:');
  const items = {};
  const bot = Object.assign(new EventEmitter(), { health: 20, food: 20, game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) }, entities: {},
    inventory: { slots: [], items: () => Object.entries(items).map(([name, count]) => ({ name, count })) },
    pathfinder: { setGoal() {} }, clearControlStates() {}, stopDigging() {} });
  let clock = Date.now();
  const brain = new ExperienceBrain({ memoryManager: memory, config, now: () => clock });
  memory.experienceBrain = brain; brain.attachBot(bot);
  const registry = new ToolRegistry({ config, brain });
  t.after(() => { brain.close(); memory.close(); });
  return { config, memory, brain, bot, items, registry, now: () => clock, advance: n => { clock += n; } };
}

function recipeTask(id = 'recipe') {
  return { id, instruction: 'mine 3 iron ore', status: 'completed', progress: {},
    _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { stone_pickaxe: 1 } },
    _endSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { stone_pickaxe: 1, raw_iron: 3 } },
    _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'iron_ore', count: 3 }, summary: { minedCount: 3, learning: { verified: true } } }] };
}

test('moving to a table cannot reward or report a zero-output craft as successful', async t => {
  const f = fixture(t);
  f.registry.register({ name: 'craft_item', parameters: { type: 'object', properties: {} }, execute: async () => {
    f.bot.entity.position.x += 2;
    return { ok: true, craftedItem: 'wooden_pickaxe', craftedGain: 0 };
  } });
  const result = await f.registry.executeTool('craft_item', {}, { bot: f.bot });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'CRAFT_OUTPUT_UNVERIFIED');
  assert.ok(result.learning.reward <= 0);
  assert.equal(f.brain.getStats().safe_actions, 0);
});

test('a real output gain is rewarded and observations cannot farm movement rewards', async t => {
  const f = fixture(t);
  f.registry.register({ name: 'craft_item', parameters: { type: 'object', properties: {} }, execute: async () => {
    f.items.stick = 4; return { ok: true, craftedItem: 'stick', craftedGain: 4 };
  } });
  const crafted = await f.registry.executeTool('craft_item', {}, { bot: f.bot });
  assert.equal(crafted.learning.verified, true);
  assert.equal(crafted.learning.reward, 1);
  f.registry.register({ name: 'get_inventory', parameters: { type: 'object', properties: {} }, execute: async () => {
    f.bot.entity.position.x += 2;
    return { ok: true, equipped: { hand: null, head: null } };
  } });
  const inspected = await f.registry.executeTool('get_inventory', {}, { bot: f.bot });
  assert.equal(inspected.learning.reward, 0);
  assert.equal(inspected.learning.verified, false);
  assert.equal(f.brain.getStats().safe_actions, 1);
  assert.equal(f.memory.db.prepare("SELECT COUNT(*) AS n FROM brain_action_values WHERE tool_name='get_inventory'").get().n, 0);
});

test('verified meat from a hunt earns safe success credit but wool alone does not', async t => {
  const f = fixture(t);
  let collectMeat = false;
  f.registry.register({ name: 'hunt_food', parameters: { type: 'object' }, execute: async () => {
    f.items.white_wool = (f.items.white_wool || 0) + 1;
    if (collectMeat) f.items.mutton = 2;
    return { ok: true, hunted: ['sheep'] };
  } });
  const missesFood = await f.registry.executeTool('hunt_food', {}, { bot: f.bot });
  assert.equal(missesFood.learning.verified, false);
  assert.equal(missesFood.learning.reward, 0);

  collectMeat = true;
  const verified = await f.registry.executeTool('hunt_food', {}, { bot: f.bot });
  assert.equal(verified.learning.verified, true);
  assert.equal(verified.learning.reward, 1);
  assert.equal(f.brain.getStats().safe_actions, 1);
});

test('survival exploration prefers a safe goal outside a remembered death location', t => {
  const f = fixture(t);
  f.bot.blockAt = p => p.y < 64 ? { name: 'grass_block', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };
  f.bot.entity.position = new Vec3(20, 64, 2);
  f.bot.health = 0;
  f.bot.emit('death');
  f.bot.entity.position = new Vec3(12, 64, 2);
  f.bot.health = 20;
  f.bot.emit('respawn');
  const routine = new SurvivalRoutine({ config: f.config, memoryManager: f.memory, taskManager: {}, survivalManager: {}, now: f.now });
  routine.attach(f.bot);
  clearInterval(routine.timer);
  t.after(() => routine.detach());
  assert.deepEqual(routine.exploreAction(f.bot).args, { x: 12, y: 64, z: 10, range: 2, walkOnly: true });
});

test('repeated failures change execution: retry pauses until state changes or cooldown passes', async t => {
  const f = fixture(t); let executed = 0;
  f.registry.register({ name: 'craft_item', parameters: { type: 'object', properties: { itemName: { type: 'string' }, count: { type: 'integer' } } },
    execute: async () => { executed++; return { ok: false, errorCode: 'MISSING_INGREDIENTS' }; } });
  const invoke = args => f.registry.executeTool('craft_item', args, { bot: f.bot });
  await invoke({ itemName: 'stick', count: 4 }); await invoke({ count: 4, itemName: 'stick' });
  const blocked = await invoke({ itemName: 'stick', count: 4 });
  assert.equal(executed, 2);
  assert.equal(blocked.errorCode, 'LEARNED_RETRY_BLOCKED');
  assert.equal(blocked.learning.experienceIds.length, 2);
  assert.equal(f.brain.getStats().feedback.retryBlocks, 1);
  f.items.oak_planks = 2;
  await invoke({ itemName: 'stick', count: 4 });
  assert.equal(executed, 3);
  f.bot.emit('blockUpdate'); await invoke({ itemName: 'stick', count: 4 });
  assert.equal(executed, 4);
  f.advance(31000); await invoke({ itemName: 'stick', count: 4 });
  assert.equal(executed, 5);
});

test('historical false successes are audited without deleting evidence; repairs are idempotent', async t => {
  const f = fixture(t);
  const token = f.brain.beginAction('craft_item', { itemName: 'stick' }, { bot: f.bot });
  const receipt = f.brain.finishAction(token, { ok: true, craftedItem: 'stick', craftedGain: 0 }, { bot: f.bot });
  const db = f.memory.db;
  db.prepare('UPDATE brain_experiences SET outcome_json=?,safe_success=1,reward=1 WHERE id=?')
    .run(JSON.stringify({ ok: true, craftedItem: 'stick', craftedGain: 0 }), receipt.experienceId);
  db.prepare('UPDATE brain_action_values SET safe_successes=1,failures=0,total_reward=1,q_value=5').run();
  db.prepare('UPDATE brain_metrics SET safe_actions=1,total_reward=1').run();
  assert.equal(auditLearningHistory(db).candidates, 1);
  assert.equal(db.prepare('SELECT safe_success FROM brain_experiences').get().safe_success, 1);
  const report = auditLearningHistory(db, { apply: true });
  assert.equal(report.positiveRewardsRemoved, 1);
  const row = db.prepare('SELECT * FROM brain_experiences WHERE id=?').get(receipt.experienceId);
  assert.equal(row.safe_success, 0); assert.equal(row.reward, 0);
  assert.equal(JSON.parse(row.outcome_json).learningAudit.originalOutcome.ok, true);
  assert.equal(f.brain.getStats().safe_actions, 0);
  assert.ok(db.prepare('SELECT q_value FROM brain_action_values').get().q_value <= 0);
  assert.equal(auditLearningHistory(db, { apply: true }).candidates, 0);
});

test('recorded damage changes the actual A* route, with height, world and age isolation', t => {
  const f = fixture(t);
  const risk = createLearnedRiskCost(f.bot, { memoryManager: f.memory, config: f.config, now: f.now });
  const node = (x, z, cost = 1) => ({ x, y: 64, z, cost, hash: `${x},${z}` });
  const route = () => new AStar(node(0, 1), { getNeighbors(p) {
    return [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => node(p.x+dx,p.z+dz))
      .filter(p => p.x >= 0 && p.x <= 34 && p.z >= -2 && p.z <= 2)
      .map(p => ({ ...p, cost: 1 + risk({ position: p }) }));
  } }, { heuristic: p => Math.abs(34-p.x)+Math.abs(1-p.z), isEnd: p => p.x===34 && p.z===1 }, 1000, 1000).compute();
  assert.ok(route().path.some(p => p.x===20 && p.z===1));
  f.bot.entity.position = new Vec3(20,64,1); f.brain.observeState(f.bot);
  f.bot.health = 10; f.brain.observeState(f.bot);
  assert.ok(risk({ position: new Vec3(20,64,1) }) > 0);
  const learned = route(); assert.equal(learned.status, 'success');
  assert.ok(!learned.path.some(p => p.x>=16 && p.x<=31 && p.z>=0));
  assert.equal(risk({ position: new Vec3(20,100,1) }), 0);
  f.bot.game.dimension = 'the_nether'; assert.equal(risk({ position: new Vec3(20,64,1) }), 0);
  f.bot.game.dimension = 'overworld'; f.bot.game.gameMode = 'creative'; assert.equal(risk({ position: new Vec3(20,64,1) }), 0);
  f.bot.game.gameMode = 'survival';
  const foreign = createLearnedRiskCost(f.bot, { memoryManager: f.memory, config: buildConfig({ MC_HOST: 'another.local' }), now: f.now });
  assert.equal(foreign({ position: new Vec3(20,64,1) }), 0);
  f.advance(86400001); assert.equal(risk({ position: new Vec3(20,64,1) }), 0);
});

test('attachLearnedRiskCost keeps exclusionAreasStep empty until active risk exists', t => {
  const f = fixture(t);
  const movements = { exclusionAreasStep: [] };
  const hook = attachLearnedRiskCost(f.bot, movements, { memoryManager: f.memory, config: f.config, now: f.now });
  assert.equal(movements.exclusionAreasStep.length, 0);
  f.bot.entity.position = new Vec3(20, 64, 1); f.brain.observeState(f.bot);
  f.bot.health = 10; f.brain.observeState(f.bot);
  hook.sync();
  assert.equal(movements.exclusionAreasStep.length, 1);
  f.advance(86400001);
  hook.sync();
  assert.equal(movements.exclusionAreasStep.length, 0);
});

test('portable Voyager recipes can transfer, while modes, legacy and coordinate-bound recipes cannot', t => {
  const f = fixture(t); const task = recipeTask();
  f.brain.voyager.recordTaskOutcome(task);
  f.brain.voyager.recordTaskOutcome(recipeTask('second-recipe'));
  const oldScope = f.brain.voyager.scope; f.brain.voyager.scope = 'another.local:25565/Other';
  const shared = f.brain.voyager.retrieveSkills('mine iron');
  assert.equal(shared.length, 1); assert.equal(shared[0].shared, true);
  assert.equal(f.brain.voyager.getPromptContext({ query: 'mine iron', stateSnapshot: { gameMode: 'creative' } }), null);
  f.memory.db.prepare('UPDATE voyager_skills SET preconditions_json=? WHERE scope=?').run(JSON.stringify({ gameMode: 'survival' }), oldScope);
  assert.equal(f.brain.voyager.retrieveSkills('mine iron').length, 0);
});

test('a verified shared procedure executes with zero model requests and credits its source', async t => {
  const f = fixture(t); const task = recipeTask();
  f.brain.localThoughts.saveFromTask(task); f.brain.localThoughts.saveFromTask({ ...task, id: 'second-recipe' });
  const sourceScope = f.brain.localThoughts.scope;
  const config = buildConfig({ MC_HOST: 'second.local', MC_USERNAME: 'Other', BRAIN_WRITE_SKILLS: 'false', AI_LOCAL_FAST_THOUGHTS: 'false', AI_DECISION_INTERVAL_MS: '0' });
  const brain = new ExperienceBrain({ memoryManager: f.memory, config });
  f.memory.experienceBrain = brain;
  t.after(() => brain.close());
  f.items.stone_pickaxe = 1;
  const registry = new ToolRegistry({ config, brain });
  registry.register({ name: 'collect_blocks', category: 'mining', parameters: { type: 'object', properties: { blockType: { type: 'string' }, count: { type: 'number' } } },
    execute: async ({ count }) => { f.items.raw_iron = (f.items.raw_iron || 0) + count; return { ok: true, minedCount: count, collectedGain: count }; } });
  const planner = new Planner({ config, memoryManager: f.memory, toolCaller: { registry, async runCycle() { assert.fail('a verified replay must not request the model'); } } });
  const executor = new TaskExecutor({ config, planner, memoryManager: f.memory, recovery: new RecoveryEngine({ config, registry }) });
  const result = await executor.executeTask({ id: 'shared-replay', instruction: 'mine 7 iron ore', status: 'pending', plan: [], progress: {} },
    { getBot: () => f.bot, abortController: new AbortController() });
  assert.equal(result.status, 'completed'); assert.equal(f.items.raw_iron, 7);
  assert.equal(result.progress.localThoughtScope, sourceScope);
  const source = f.memory.db.prepare('SELECT success_count FROM brain_thought_processes WHERE scope=?').get(sourceScope);
  assert.equal(source.success_count, 3);
});

test('verified fast procedures need repeated evidence, and damage cannot be hidden by later healing', t => {
  const f = fixture(t);
  const task = { id: 'first-fast-eat', instruction: 'eat food', status: 'completed', progress: { localBrainUsed: true, localThoughtKey: 'fast:eat' },
    _startSnapshot: { health: 20, food: 10, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { cooked_beef: 1 } },
    _endSnapshot: { health: 20, food: 20, inventoryCounts: {} },
    _toolHistory: [{ name: 'eat_food', ok: true, args: {}, summary: { ate: 'cooked_beef', learning: { verified: true } } }] };
  assert.equal(f.brain.localThoughts.saveFromTask(task), null);
  assert.ok(f.brain.localThoughts.saveFromTask({ ...task, id: 'second-fast-eat' }));
  assert.equal(f.brain.localThoughts.getStats().total, 1);
  const dangerous = recipeTask('healed'); dangerous._experienceHealthLoss = 1;
  assert.equal(f.brain.voyager.recordTaskOutcome(dangerous).skill, null);
  assert.equal(f.brain.localThoughts.saveFromTask(dangerous), null);
});
