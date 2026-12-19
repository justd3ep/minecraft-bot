'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { SkillLoader } = require('../src/skills/skill-loader');
const { TaskManager } = require('../src/planning/task-manager');
const { Planner } = require('../src/ai/planner');
const { SurvivalStarter } = require('../src/survival/survival-starter');
const { findBestFoodInInventory, attachBotEvents } = require('../src/bot/events');

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, mode = 'survival', env = {}) {
  const config = buildConfig(env);
  const bot = Object.assign(new EventEmitter(), { entity: { position: new Vec3(0, 64, 0) }, game: { gameMode: mode, dimension: 'overworld' }, health: 20, pathfinder: { setGoal() {} } });
  const connection = Object.assign(new EventEmitter(), { getBot: () => bot });
  const executions = [];
  const taskManager = new TaskManager({ config, connectionManager: connection, executor: {
    async executeTask(task, { abortController }) {
      executions.push(task);
      task.status = 'running';
      await new Promise(resolve => {
        if (abortController.signal.aborted) resolve();
        else abortController.signal.addEventListener('abort', resolve, { once: true });
      });
      return { ...task, status: task._pauseRequested ? 'paused' : 'cancelled' };
    },
  } });
  const skillLoader = new SkillLoader('./skills');
  const starter = new SurvivalStarter({ config, taskManager, skillLoader });
  t.after(() => { starter.detach(); taskManager.cancelAllTasks('Test finished'); });
  return { config, bot, taskManager, skillLoader, starter, executions };
}

test('Survival spawn automatically starts one real Markdown-pinned task', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot);
  await flush();
  assert.equal(f.executions.length, 1);
  assert.equal(f.executions[0].requestedBy, 'survival-starter');
  assert.deepEqual(f.executions[0].progress.requiredSkillIds, ['early-survival']);
  assert.match(f.executions[0].instruction, /cook food/);
  assert.match(f.executions[0].instruction, /furnace before smelting/);
  f.bot.emit('game');
  f.bot.emit('game');
  f.bot.emit('spawn'); // duplicate spawn without a death
  await flush();
  assert.equal(f.executions.length, 1);
});

test('Creative and other non-survival spawns never enqueue the starter', async t => {
  for (const mode of ['creative', 'adventure', 'spectator', 1, 2, 3]) {
    const f = fixture(t, mode);
    f.starter.attach(f.bot);
    await flush();
    assert.equal(f.executions.length, 0);
  }
});

test('unknown initial mode waits for the server game packet instead of assuming Survival', async t => {
  const f = fixture(t);
  delete f.bot.game.gameMode;
  f.starter.attach(f.bot);
  await flush();
  assert.equal(f.executions.length, 0);
  f.bot.game.gameMode = 0;
  f.bot.emit('game');
  await flush();
  assert.equal(f.executions.length, 1);
});

test('changing Survival to Creative cancels the old starter and does not restart it', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot);
  await flush();
  f.bot.game.gameMode = 'creative';
  f.bot.emit('game');
  await flush();
  assert.equal(f.taskManager.activeTask, null);
  assert.equal(f.executions.length, 1);
});

test('entering Survival from Creative starts the playbook once', async t => {
  const f = fixture(t, 'creative');
  f.starter.attach(f.bot);
  await flush();
  f.bot.game.gameMode = 'survival';
  f.bot.emit('game');
  await flush();
  assert.equal(f.executions.length, 1);
});

test('Creative to Survival preserves the human building objective instead of starting a separate starter', async t => {
  const f = fixture(t, 'creative');
  let release;
  const drain = new Promise(resolve => { release = resolve; });
  f.taskManager.executor.executeTask = async (task, { abortController }) => {
    f.executions.push(task);
    await new Promise(resolve => abortController.signal.addEventListener('abort', resolve, { once: true }));
    await drain;
    return { ...task, status: 'cancelled' };
  };
  f.starter.attach(f.bot);
  f.taskManager.enqueueTask({ instruction: 'build this castle', requestedBy: 'player' });
  await flush();
  f.bot.game.gameMode = 'survival';
  f.bot.emit('game');
  await flush();
  assert.equal(f.executions.length, 1);
  release();
  await flush();
  await flush();
  assert.equal(f.executions.length, 2);
  assert.equal(f.executions[1].requestedBy, 'player');
  assert.equal(f.executions[1].id, f.executions[0].id);
  assert.equal(f.executions[1].instruction, 'build this castle');
});

test('a human objective queued during spawn takes priority over automatic startup', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot);
  f.taskManager.enqueueTask({ instruction: 'follow me', requestedBy: 'player' });
  await flush();
  assert.equal(f.executions.length, 1);
  assert.equal(f.executions[0].instruction, 'follow me');
});

test('reconnecting does not create a replacement starter or override resumed work', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot, { isReconnect: true });
  await flush();
  assert.equal(f.executions.length, 0);
});

test('a reconnect with a late mode packet still preserves reconnect recovery', async t => {
  const f = fixture(t);
  delete f.bot.game.gameMode;
  f.starter.attach(f.bot, { isReconnect: true });
  await flush();
  f.bot.game.gameMode = 'survival';
  f.bot.emit('game');
  await flush();
  assert.equal(f.executions.length, 0);
});

test('death cancels the old life; respawn starts one new task after cancellation drains', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot);
  await flush();
  const oldId = f.executions[0].id;
  f.bot.emit('death');
  f.bot.emit('spawn');
  await flush();
  await flush();
  assert.equal(f.executions.length, 2);
  assert.notEqual(f.executions[1].id, oldId);
  f.bot.emit('game');
  await flush();
  assert.equal(f.executions.length, 2);
});

test('disabled automatic startup, disabled skills, or a missing playbook cause no model task', async t => {
  for (const env of [{ SURVIVAL_AUTO_START_ENABLED: 'false' }, { SKILLS_ENABLED: 'false' }, { BOT_ROLE: 'worker' }]) {
    const f = fixture(t, 'survival', env);
    f.starter.attach(f.bot);
    await flush();
    assert.equal(f.executions.length, 0);
  }
  const f = fixture(t);
  f.skillLoader.getSkill = () => null;
  f.starter.attach(f.bot);
  await flush();
  assert.equal(f.executions.length, 0);
});

test('stop before the deferred spawn launch prevents the automatic objective', async t => {
  const f = fixture(t);
  f.taskManager.survivalRoutine = { suspended: false, suspend() { this.suspended = true; } };
  f.starter.attach(f.bot);
  f.taskManager.cancelAllTasks('Stopped by player');
  await flush();
  assert.equal(f.executions.length, 0);
});

test('the Markdown supplies the checklist and is present in both initial and continued model prompts', async t => {
  const f = fixture(t);
  f.starter.attach(f.bot);
  await flush();
  const task = f.executions[0];
  const sent = [];
  const planner = new Planner({
    config: f.config,
    skillLoader: f.skillLoader,
    toolCaller: { async runCycle(args) { sent.push(args); return { status: 'completed', messages: args.messages, executedTools: [], finalText: 'done' }; } },
  });
  const plan = await planner.decomposeObjective({ instruction: task.instruction, requiredSkillIds: task.progress.requiredSkillIds });
  assert.equal(plan.length, 10);
  assert.match(plan[0].title, /birch_log/);
  assert.match(plan[3].title, /FURNACE_REQUIRED/);
  assert.match(plan[4].title, /NO_FOOD_MOBS_FOUND/);
  assert.match(plan.at(-1).title, /diamonds/);
  assert.match(task.instruction, /20 cooked food items/);
  assert.match(task.instruction, /Stop after verified diamond collection/);
  task.plan = plan;
  task.currentStep = 0;
  const state = { gameMode: 'survival', isDay: true, inventoryCounts: { wooden_pickaxe: 1 } };
  await planner.runReasoningCycle({ task, bot: f.bot, stateSnapshot: state, conversationHistory: [] });
  assert.equal(task.plan[task.currentStep].milestone, 'stone');
  assert.equal(task.plan[0].status, 'done');
  const kit = { ...state, inventoryCounts: { diamond_pickaxe: 1, iron_axe: 1, stone_shovel: 1, cooked_mutton: 20 },
    equipped: { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' } };
  await planner.runReasoningCycle({ task, bot: f.bot, stateSnapshot: kit, conversationHistory: [{ role: 'user', content: 'older truncated conversation' }] });
  assert.equal(task.plan[task.currentStep].milestone, 'diamond');
  for (const request of sent) {
    assert.ok(request.systemPrompt.includes('deepslate_iron_ore -> raw_iron'));
    assert.ok(request.systemPrompt.includes('craft furnace, verify it, then retry once'));
    assert.ok(!request.messages.some(m => m.content?.includes('# Survival Starter Pack')));
  }
});

test('a pinned starter cannot replay a generic cached mining objective instead of reading the skill', async t => {
  const f = fixture(t);
  const planner = new Planner({ config: f.config, skillLoader: f.skillLoader });
  planner.matchLocalThoughtProcess = () => { assert.fail('generic cache must not override a pinned workflow'); };
  assert.equal(await planner.runLocalThoughtProcess({ task: { progress: { requiredSkillIds: ['early-survival'] } } }), null);
});

test('one failed spawn task does not automatically reset its model budget', async t => {
  const f = fixture(t);
  f.taskManager._maybeAutoRerun({ instruction: 'survival starter pack', requestedBy: 'survival-starter', errorCode: 'NO_PATH', rerunAttempt: 0 });
  assert.equal(f.taskManager.rerunTimer, null);
});

test('raw meat is withheld while cooking is possible, but cooked inventory food remains edible', () => {
  const bot = { registry: { foodsByName: { beef: { foodPoints: 3 }, cooked_beef: { foodPoints: 8 } } }, inventory: { items: () => [{ name: 'beef', count: 2 }] } };
  assert.equal(findBestFoodInInventory(bot, { allowRaw: false }), null);
  assert.equal(findBestFoodInInventory(bot).name, 'beef');
  bot.inventory.items = () => [{ name: 'beef', count: 2 }, { name: 'cooked_beef', count: 1 }];
  assert.equal(findBestFoodInInventory(bot, { allowRaw: false }).name, 'cooked_beef');
});

test('automatic eating respects starter cooking and still eats raw meat at emergency hunger', async t => {
  const f = fixture(t);
  const eaten = [];
  Object.assign(f.bot, {
    food: 14, _survivalStarterActive: true,
    registry: { foodsByName: { beef: { foodPoints: 3 } } },
    inventory: { items: () => [{ name: 'beef', count: 2 }] },
    async equip() {}, async consume() { eaten.push('beef'); },
  });
  attachBotEvents(f.bot, { config: f.config, emitter: new EventEmitter(), logger: { debug() {}, warn() {} } });
  // Each attachment owns its throttle; a fresh attachment simulates the next check.
  f.bot.emit('physicsTick');
  await flush();
  assert.equal(eaten.length, 0);
  f.bot.removeAllListeners('physicsTick');
  f.bot.food = 8;
  attachBotEvents(f.bot, { config: f.config, emitter: new EventEmitter(), logger: { debug() {}, warn() {} } });
  f.bot.emit('physicsTick');
  await flush();
  assert.equal(eaten.length, 1);
});
