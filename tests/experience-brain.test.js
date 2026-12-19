'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { PassThrough } = require('stream');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { ToolRegistry } = require('../src/tools/registry');
const { createSystemTools } = require('../src/tools/system');
const { TerminalPrompt } = require('../src/cli/terminal-prompt');
const { createApplication } = require('../src/index');

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-experience-brain-'));
  const config = buildConfig({ MC_HOST: options.host || 'test.local', MC_USERNAME: 'Learner',
    OPENROUTER_API_KEY: 'sk-or-v1-brain-test-secret', BRAIN_SKILLS_DIR: path.join(dir, 'skills'),
    ...options.env });
  const memory = new MemoryManager(path.join(dir, 'brain.db'));
  const task = { id: 'experience-task', instruction: 'collect diamonds safely', progress: {}, status: 'running' };
  const state = { diamonds: 0, damage: 0, dying: false };
  const bot = new EventEmitter();
  Object.assign(bot, { username: 'Learner', health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    entity: { position: new Vec3(8, 64, 8) }, inventory: { slots: [], items: () => state.diamonds ? [{ name: 'diamond', count: state.diamonds }] : [] } });
  const warnings = [];
  const brain = new ExperienceBrain({ memoryManager: memory, config, getTask: () => task,
    logger: { warn: message => warnings.push(message) } });
  memory.experienceBrain = brain;
  brain.attachBot(bot);
  const registry = new ToolRegistry({ config, brain });
  registry.register({ name: 'collect_blocks', category: 'mining', parameters: { type: 'object', properties: {
    blockType: { type: 'string' }, count: { type: 'integer' },
  } }, execute: async ({ count = 1 }) => {
    state.diamonds += count;
    if (state.damage) { bot.health = Math.max(0, bot.health - state.damage); bot.emit('health'); }
    if (state.dying) { bot.health = 0; bot.emit('health'); bot.emit('death'); bot.emit('death'); }
    return { ok: true, blockType: 'diamond_ore', minedCount: count, collectedGain: count };
  } });
  const mine = count => registry.executeTool('collect_blocks', { blockType: 'diamond_ore', count }, { bot, task });
  const close = () => { brain.detachBot(); memory.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { dir, config, memory, brain, bot, registry, state, task, warnings, mine, close };
}

test('safe mining learns persistent Q-values and skill files, and reuses the DB after restart', async () => {
  const s = setup();
  try {
    for (let i = 0; i < 3; i++) {
      const result = await s.mine(1);
      assert.equal(result.learning.diamondsEarned, 1);
      assert.equal(result.learning.reward, 11);
    }
    const stats = s.brain.getStats();
    assert.equal(stats.actions, 3);
    assert.equal(stats.diamonds, 3);
    assert.equal(stats.total_reward, 33);
    assert.equal(stats.health_lost, 0);
    const values = s.memory.db.prepare("SELECT * FROM brain_action_values WHERE tool_name='collect_blocks'").all();
    assert.equal(values.length, 1);
    assert.equal(values[0].visits, 3);
    assert.equal(values[0].safe_successes, 3);
    assert.ok(values[0].q_value > 0);
    assert.match(fs.readFileSync(values[0].skill_path, 'utf8'), /PREFERRED/);
    assert.equal(fs.readdirSync(s.brain.skillsDir).length, 1, 'reinforce one skill instead of creating one file per repeat');

    s.task.status = 'completed';
    s.task.progress.review = { verified: 'verified' };
    s.brain.recordTaskOutcome(s.task);
    const rewardAfterCompletion = s.brain.getStats().total_reward;
    s.brain.recordTaskOutcome(s.task);
    assert.equal(s.brain.getStats().total_reward, rewardAfterCompletion, 'completion events are idempotent');
    s.brain.detachBot(); s.memory.close();
    const reopened = new MemoryManager(path.join(s.dir, 'brain.db'));
    try {
      const brain = new ExperienceBrain({ memoryManager: reopened, config: s.config });
      reopened.experienceBrain = brain;
      const ctx = reopened.getRelevantContext({ query: 'collect diamonds safely', position: new Vec3(8, 64, 8) });
      assert.equal(brain.getStats().diamonds, 3);
      assert.ok(ctx.experienceBrain.lessons.some(l => l.tool === 'collect_blocks' && l.safeSuccesses === 3));
      assert.ok(ctx.experienceBrain.lessons.some(l => l.exampleWorkflow.some(step => step.tool === 'collect_blocks')));
      const curve = brain.getLearningCurve();
      assert.equal(curve.reduce((sum, b) => sum + b.reward, 0), rewardAfterCompletion);
    } finally { reopened.close(); }
    assert.deepEqual(s.warnings, []);
  } finally { s.close(); }
});

test('any health loss dominates a large diamond gain and is counted once', async () => {
  const s = setup();
  try {
    s.state.damage = 2;
    const result = await s.mine(64);
    s.bot.emit('health'); s.brain.observeState(s.bot);
    const stats = s.brain.getStats();
    assert.equal(result.learning.reward, 0, 'resource bonus is suppressed after damage');
    assert.equal(result.learning.healthLost, 2);
    assert.equal(stats.health_lost, 2);
    assert.equal(stats.total_reward, -200);
    assert.equal(stats.diamonds, 64);
    assert.equal(stats.safe_actions, 0);
    const skill = s.brain.listSkills().find(p => p.tool_name === 'collect_blocks');
    assert.ok(skill.q_value <= 0);
    assert.match(fs.readFileSync(skill.skill_path, 'utf8'), /CAUTION/);
    const context = s.brain.getRelevantContext({ query: 'diamonds', position: s.bot.entity.position });
    assert.ok(context.nearbyHazards.some(h => h.health_lost === 2));
    assert.match(context.lessons[0].recommendation, /harm/);
    assert.deepEqual(s.warnings, []);
  } finally { s.close(); }
});

test('death has a catastrophic penalty, deduplicates notifications, and resets on respawn', async () => {
  const s = setup();
  try {
    s.state.dying = true;
    const result = await s.mine(1);
    assert.equal(result.learning.deaths, 1);
    assert.equal(s.brain.getStats().deaths, 1);
    assert.equal(s.brain.getStats().health_lost, 20);
    assert.ok(s.brain.getStats().total_reward <= -13000);
    const key = s.memory.db.prepare("SELECT * FROM brain_action_values WHERE tool_name='collect_blocks'").get();
    assert.equal(key.deaths, 1);
    s.bot.health = 20; s.bot.emit('respawn');
    s.state.dying = false;
    s.bot.health = 0; s.bot.emit('health'); s.bot.emit('death');
    assert.equal(s.brain.getStats().deaths, 2);
    assert.equal(s.brain.getStats().health_lost, 40);
  } finally { s.close(); }
});

test('death-before-health packets still count remaining health exactly once', () => {
  const s = setup();
  try {
    s.bot.emit('death');
    s.bot.health = 0; s.bot.emit('health'); s.bot.emit('death');
    assert.equal(s.brain.getStats().health_lost, 20);
    assert.equal(s.brain.getStats().deaths, 1);
    assert.equal(s.brain.getStats().total_reward, -13000);
  } finally { s.close(); }
});

test('hazards are stored where damage occurred, even when a long action started elsewhere', async () => {
  const s = setup();
  try {
    const original = s.registry.get('collect_blocks').execute;
    s.registry.get('collect_blocks').execute = args => {
      s.bot.entity.position = new Vec3(100, 64, 100);
      return original(args);
    };
    s.state.damage = 1;
    await s.mine(1);
    const distant = s.brain.getRelevantContext({ query: 'diamonds', position: new Vec3(100, 64, 100) });
    const start = s.brain.getRelevantContext({ query: 'diamonds', position: new Vec3(8, 64, 8) });
    assert.ok(distant.nearbyHazards.some(h => h.cell_x === 6 && h.cell_z === 6));
    assert.equal(start.nearbyHazards.length, 0);
  } finally { s.close(); }
});

test('nested checklist executions log every tool without duplicating diamond rewards', async () => {
  const s = setup();
  try {
    s.registry.registerMany(createSystemTools({ config: s.config, getRegistry: () => s.registry }));
    await s.registry.executeTool('run_checklist', { steps: [
      { title: 'Mine diamonds', tool: 'collect_blocks', args: { blockType: 'diamond_ore', count: 2 } },
    ] }, { bot: s.bot, task: s.task });
    assert.equal(s.brain.getStats().diamonds, 2);
    assert.equal(s.brain.getStats().total_reward, 21);
    assert.equal(s.brain.getStats().actions, 1);
    assert.equal(s.memory.db.prepare("SELECT COUNT(*) AS n FROM brain_experiences WHERE kind='wrapper'").get().n, 1);
    assert.equal(s.memory.db.prepare("SELECT COUNT(*) AS n FROM brain_experiences WHERE kind='action'").get().n, 1);
  } finally { s.close(); }
});

test('inventory transfers and dropped/recollected diamonds cannot farm diamond rewards', async () => {
  const s = setup();
  try {
    for (const name of ['retrieve_items', 'drop_items', 'collect_items']) {
      s.registry.register({ name, category: 'storage', parameters: { type: 'object' }, execute: async () => {
        s.state.diamonds = name === 'drop_items' ? 0 : 64;
        return { ok: true, withdrawn: name === 'retrieve_items' ? 64 : undefined };
      } });
      await s.registry.executeTool(name, {}, { bot: s.bot, task: s.task });
    }
    assert.equal(s.brain.getStats().diamonds, 0);
    assert.equal(s.brain.getStats().total_reward, 0);
    s.state.diamonds = 0;
    await s.mine(1);
    assert.equal(s.brain.getStats().diamonds, 1, 'mining still earns reward after storage transfers');
  } finally { s.close(); }
});

test('critical health blocks dangerous work but allows local survival tools', async () => {
  const s = setup();
  try {
    s.bot.health = 4; s.bot.emit('health');
    const result = await s.mine(1);
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'SURVIVAL_EMERGENCY');
    assert.equal(s.state.diamonds, 0);
    s.registry.register({ name: 'eat_food', category: 'combat', parameters: { type: 'object' }, execute: async () => ({ ok: true, ate: 'bread' }) });
    assert.equal((await s.registry.executeTool('eat_food', {}, { bot: s.bot })).ok, true);
  } finally { s.close(); }
});

test('brain learning does not leak credentials and scopes memories to the current server/player', async () => {
  const s = setup();
  try {
    s.task.instruction = 'mine diamonds sk-or-v1-brain-test-secret';
    await s.mine(1);
    const raw = JSON.stringify(s.memory.db.prepare('SELECT * FROM brain_experiences').all()) +
      s.brain.listSkills().map(skill => fs.readFileSync(skill.skill_path, 'utf8')).join('');
    assert.doesNotMatch(raw, /sk-or-v1-brain-test-secret/);
    assert.match(raw, /REDACTED/);
    const other = new ExperienceBrain({ memoryManager: s.memory, config: { ...s.config,
      minecraft: { ...s.config.minecraft, host: 'different.local' } } });
    assert.equal(other.getStats().events, 0);
    assert.equal(other.getRelevantContext({ query: 'diamonds' }).lessons.length, 0);
  } finally { s.close(); }
});

test('terminal brain commands expose real learning metrics, curve, and generated skills without an API call', async () => {
  const s = setup();
  try {
    await s.mine(1);
    const input = new PassThrough(), output = new PassThrough();
    let text = ''; output.on('data', data => { text += data; });
    const cli = new TerminalPrompt({ config: s.config, experienceBrain: s.brain, input, output });
    assert.equal((await cli.handleLine('/brain')).command, 'brain');
    await cli.handleLine('/brain curve'); await cli.handleLine('/brain skills');
    assert.match(text, /diamonds earned 1/);
    assert.match(text, /50-experience batches/);
    assert.match(text, /SKILL.md/);
    assert.deepEqual(s.warnings, []);
  } finally { s.close(); }
});

test('shutdown flushes unfinished action evidence and late finalizers cannot duplicate it', () => {
  const s = setup();
  try {
    const token = s.brain.beginAction('collect_blocks', { blockType: 'diamond_ore' }, { bot: s.bot, task: s.task });
    s.brain.close();
    const before = s.brain.getStats();
    assert.equal(before.actions, 1);
    assert.equal(before.total_reward, 0, 'normal cancellation is not harmful gameplay');
    const receipt = s.brain.finishAction(token, { ok: true, minedCount: 1 }, { bot: s.bot });
    assert.equal(receipt.reward, 0);
    assert.deepEqual(s.brain.getStats(), before);
  } finally { s.close(); }
});

test('application wiring learns locally and feeds experience back into real planner prompts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-brain-app-'));
  let app;
  try {
    const config = buildConfig({ MC_HOST: 'test.local', OPENROUTER_API_KEY: 'sk-or-v1-app-brain-secret', OPENROUTER_MODEL: 'test',
      AUTO_LEARN_LLM_REFLECT: 'true', EXPERIENCE_BRAIN_ENABLED: 'true', BRAIN_LOCAL_ONLY: 'true',
      SQLITE_DB_PATH: path.join(dir, 'memory.db'), LEARNINGS_MD_PATH: path.join(dir, 'learnings.md'),
      BRAIN_SKILLS_DIR: path.join(dir, 'learned-skills'), SKILLS_DIR: path.join(dir, 'builtin-skills'),
      LOG_DIR: path.join(dir, 'logs'), TERMINAL_PROMPT: 'false' });
    app = await createApplication(config);
    assert.equal(app.registry.brain, app.experienceBrain);
    assert.equal(app.autoLearner.llmReflectEnabled, false);
    const bot = new EventEmitter(); let diamonds = 0;
    Object.assign(bot, { username: 'Learner', health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
      entity: { position: new Vec3(1, 64, 1) }, inventory: { slots: [], items: () => diamonds ? [{ name: 'diamond', count: diamonds }] : [] } });
    app.connectionManager.emit('bot_ready', { bot, isReconnect: false });
    app.registry.register({ name: 'collect_blocks', category: 'mining', parameters: { type: 'object' }, execute: async () => {
      diamonds++; return { ok: true, blockType: 'diamond_ore', minedCount: 1 };
    } });
    const task = { id: 'app-brain-task', instruction: 'mine a diamond', status: 'completed', progress: {},
      _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'diamond_ore' } }] };
    await app.registry.executeTool('collect_blocks', { blockType: 'diamond_ore' }, { bot, task });
    app.taskManager.emit('task_completed', task);
    assert.equal(app.experienceBrain.getStats().diamonds, 1);
    assert.equal(app.openrouter.getUsageStats().session.requests, 0, 'learning must not invoke an extra API reflection');
    let prompt = '';
    app.openrouter.chatCompletion = async ({ messages }) => {
      prompt = messages.map(m => m.content).join('\n');
      return { content: 'Safe mining earned a diamond.', toolCalls: [], rawAssistantMessage: { role: 'assistant', content: 'Safe mining earned a diamond.' } };
    };
    await app.planner.runReasoningCycle({ task: { id: 'ask-brain', instruction: 'what did you learn about diamonds', plan: [], currentStep: 0 }, bot });
    assert.match(prompt, /experienceBrain/);
    assert.match(prompt, /"tool":\s*"collect_blocks"/);
    await app.shutdown();
    assert.equal(app.memoryManager.db.open, false);
  } finally {
    app?.logger?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('brain persists concrete error reasons, migrates legacy DBs, and surfaces cautions on vague prompts', async () => {
  const s = setup();
  try {
    s.registry.register({
      name: 'place_block',
      category: 'building',
      parameters: { type: 'object', properties: { blockType: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } } },
      execute: async () => ({
        ok: false,
        errorCode: 'DOOR_SUPPORT_INVALID',
        error: 'Cannot place spruce_door: block below is cobblestone_stairs instead of full solid block.',
      }),
    });

    await s.registry.executeTool('place_block', { blockType: 'spruce_door', x: 96, y: 73, z: 160 }, { bot: s.bot, task: s.task });
    s.task.status = 'failed';
    s.task.errorCode = 'NO_PROGRESS';
    s.brain.recordTaskOutcome(s.task);

    // Even when the follow-up prompt is vague ("make this"), concrete failure cautions surface with lastError
    const ctx = s.brain.getRelevantContext({ query: 'make this', position: new Vec3(8, 64, 8) });
    assert.ok(ctx.lessons.some(l => l.lastError && /DOOR_SUPPORT_INVALID/.test(l.lastError) && /DOOR_SUPPORT_INVALID/.test(l.recommendation)));
    assert.ok(ctx.lessons.some(l => l.tool === 'workflow' && l.lastError && /DOOR_SUPPORT_INVALID/.test(l.lastError)));

    const valueRow = s.memory.db.prepare("SELECT last_error FROM brain_action_values WHERE tool_name='place_block'").get();
    assert.match(valueRow.last_error, /DOOR_SUPPORT_INVALID/);
  } finally {
    s.close();
  }
});

test('ExperienceBrain separates Creative vs Survival rewards, stats, curve, context recommendations, and migrates game_mode', async () => {
  const s = setup();
  try {
    // 1. Survival mine earns +11 (+1 progress + 10 diamond)
    const survRes = await s.mine(1);
    assert.equal(survRes.learning.reward, 11);
    assert.equal(survRes.learning.diamondsEarned, 1);

    // 2. Switch to Creative: mining diamonds must NOT grant diamond reward, and creative failure penalty is softer (-1)
    s.bot.game.gameMode = 'creative';
    s.bot.emit('game');
    const creativeTask = { id: 'creative-task', instruction: 'build stone house', progress: { executionContext: { gameMode: 'creative', dimension: 'overworld', scope: s.brain.scope } }, status: 'running' };
    const creaMine = await s.registry.executeTool('collect_blocks', { blockType: 'diamond_ore', count: 2 }, { bot: s.bot, task: creativeTask });
    assert.equal(creaMine.learning.diamondsEarned, 0);
    assert.equal(creaMine.learning.reward, 0, 'Creative mining diamond gain earns no resource progress reward');

    s.registry.register({
      name: 'place_block',
      category: 'building',
      parameters: { type: 'object', properties: { blockType: { type: 'string' } } },
      execute: async () => ({ ok: true, placedBlock: 'stone_bricks' }),
    });
    const buildAct = await s.registry.executeTool('place_block', { blockType: 'stone_bricks' }, { bot: s.bot, task: creativeTask });
    assert.equal(buildAct.learning.reward, 1);
    creativeTask.status = 'completed';
    creativeTask.progress.buildVerification = { verifiedCount: 1, totalPlanned: 1 };
    creativeTask.progress.review = { verified: 'verified' };
    s.brain.recordTaskOutcome(creativeTask);

    const survStats = s.brain.getStats('survival');
    const creaStats = s.brain.getStats('creative');
    assert.equal(survStats.diamonds, 1);
    assert.equal(creaStats.diamonds, 0);
    assert.equal(survStats.total_reward, 11);
    assert.equal(creaStats.total_reward, 3); // 1 (place_block) + 2 (creative verifiedTaskBonus)

    const creaCurve = s.brain.getLearningCurve(10, { gameMode: 'creative' });
    const survCurve = s.brain.getLearningCurve(10, { gameMode: 'survival' });
    assert.equal(creaCurve.reduce((sum, b) => sum + b.diamonds, 0), 0);
    assert.equal(survCurve.reduce((sum, b) => sum + b.diamonds, 0), 1);

    // 3. Creative context highlights unlimited materials and isolates survival lessons
    const creaCtx = s.brain.getRelevantContext({ query: 'collect diamonds and place_block', stateSnapshot: { gameMode: 'creative' }, dimension: 'overworld' });
    assert.equal(creaCtx.gameMode, 'creative');
    assert.equal(creaCtx.materialsMatter, false);
    assert.match(creaCtx.safetyPriority, /Creative mode: materials are unlimited/i);
    assert.ok(creaCtx.lessons.some((l) => l.tool === 'collect_blocks' && /creative mode: unlimited materials/i.test(l.recommendation)));

    // 4. Legacy DB without game_mode column migrates cleanly upon reopen
    const Database = require('better-sqlite3');
    const { openDatabase } = require('../src/memory/database');
    const legacyPath = path.join(s.dir, 'legacy-brain.db');
    const legacy = new Database(legacyPath);
    legacy.exec(`CREATE TABLE brain_experiences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      scope_index INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      task_id TEXT,
      instruction TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      context_key TEXT NOT NULL,
      action_key TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT '{}',
      before_json TEXT NOT NULL DEFAULT '{}',
      after_json TEXT NOT NULL DEFAULT '{}',
      outcome_json TEXT NOT NULL DEFAULT '{}',
      reward REAL NOT NULL DEFAULT 0,
      diamonds INTEGER NOT NULL DEFAULT 0,
      health_loss REAL NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      is_action INTEGER NOT NULL DEFAULT 0,
      safe_success INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );`);
    legacy.close();
    const migrated = openDatabase(legacyPath);
    try {
      const cols = migrated.prepare('PRAGMA table_info(brain_experiences)').all().map((c) => c.name);
      assert.ok(cols.includes('game_mode'), 'Migration must add missing game_mode column');
    } finally {
      migrated.close();
    }
  } finally {
    s.close();
  }
});

test('TaskExecutor passes dimension and stateSnapshot during decomposition context lookup', async () => {
  const { TaskExecutor } = require('../src/planning/executor');
  const s = setup();
  try {
    let seenLookup = null;
    const origGetCtx = s.memory.getRelevantContext.bind(s.memory);
    s.memory.getRelevantContext = (opts) => {
      seenLookup = opts;
      return origGetCtx(opts);
    };
    s.bot.game.gameMode = 'creative';
    s.bot.game.dimension = 'the_nether';
    const planner = {
      async decomposeObjective() {
        return [{ index: 0, title: 'Finish goal', type: 'build', status: 'in_progress' }];
      },
      async runReasoningCycle({ messages }) {
        return { status: 'completed', finalText: 'Done', messages, executedTools: [] };
      },
    };
    const task = { id: 'exec-ctx-task', instruction: 'build a nether portal frame', status: 'pending', plan: [], progress: {} };
    const executor = new TaskExecutor({ config: s.config, memoryManager: s.memory, planner });
    await executor.executeTask(task, { getBot: () => s.bot, abortController: new AbortController() });
    assert.ok(seenLookup, 'getRelevantContext must be called during planning');
    assert.equal(seenLookup.dimension, 'the_nether');
    assert.equal(seenLookup.stateSnapshot?.gameMode, 'creative');
  } finally {
    s.close();
  }
});
