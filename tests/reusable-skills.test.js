'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryManager } = require('../src/memory/memory-manager');
const { VoyagerLearner, parseGoalSpec } = require('../src/memory/voyager-learner');
const { LocalThoughtCache } = require('../src/brain/local-thought-cache');
const { evaluateReusableProcedure, observeProcedure } = require('../src/memory/reusable-procedure');
const { retireUnverifiedSkills } = require('../src/memory/skill-cleanup');
const { isPortableWorkflow } = require('../src/memory/portable-workflow');
const { buildConfig } = require('../src/utils/config');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { ToolRegistry } = require('../src/tools/registry');
const { Vec3 } = require('vec3');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const step = (name, args, summary = {}) => ({ name, args, ok: true, summary: { ...summary, learning: { verified: true } } });
function task(id = 'one', changes = {}) {
  return { id, instruction: 'mine 3 iron ore', status: 'completed', progress: {},
    _startSnapshot: { health: 20, food: 10, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { stone_pickaxe: 1 } },
    _endSnapshot: { health: 20, food: 10, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { stone_pickaxe: 1, raw_iron: 3 } },
    _toolHistory: [step('collect_blocks', { blockType: 'iron_ore', count: 3 })], ...changes };
}
function fixture(t) {
  const memoryManager = new MemoryManager(':memory:');
  const config = buildConfig({ BRAIN_WRITE_SKILLS: 'false', AI_LOCAL_FAST_THOUGHTS: 'false' });
  const learner = new VoyagerLearner({ memoryManager, config });
  const cache = new LocalThoughtCache({ memoryManager, config });
  t.after(() => memoryManager.close());
  return { db: memoryManager.db, learner, cache };
}
const evaluate = episode => evaluateReusableProcedure(episode, parseGoalSpec(episode.instruction));

test('promotion needs two distinct verified tasks; duplicate observers and wording do not create skills', t => {
  const f = fixture(t);
  assert.equal(f.learner.recordTaskOutcome(task()).skill, null);
  assert.equal(f.cache.saveFromTask(task()), null);
  assert.equal(f.learner.recordTaskOutcome(task()).skill, null);
  assert.equal(f.learner.getStats().pendingCandidates, 1);
  assert.equal(f.learner.listSkills().length, 0);
  assert.equal(f.cache.findMatch('mine 3 iron ore', { stateSnapshot: task()._startSnapshot }), null);
  const second = task('two', { instruction: 'collect 3 iron ore' });
  assert.ok(f.learner.recordTaskOutcome(second).skill);
  assert.ok(f.cache.saveFromTask(second));
  assert.equal(f.learner.listSkills().length, 1);
  assert.equal(f.learner.listSkills()[0].successCount, 2);
  assert.ok(f.cache.findMatch('mine 3 iron ore', { stateSnapshot: task()._startSnapshot }));
  f.learner.recordTaskOutcome(second); f.cache.saveFromTask(second);
  assert.equal(f.learner.listSkills()[0].successCount, 2);
  assert.equal(f.cache.listThoughts()[0].successCount, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reusable_procedure_evidence').get().n, 2);
});

test('different verified quantities reinforce one parameterized resource procedure', t => {
  const f = fixture(t);
  f.learner.recordTaskOutcome(task());
  const larger = task('larger', { instruction: 'collect 7 iron ore',
    _endSnapshot: { ...task()._endSnapshot, inventoryCounts: { stone_pickaxe: 1, raw_iron: 7 } },
    _toolHistory: [step('collect_blocks', { blockType: 'iron_ore', count: 7 })] });
  assert.ok(f.learner.recordTaskOutcome(larger).skill);
  assert.equal(f.learner.listSkills().length, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reusable_procedures').get().n, 1);
});

test('the real action journal verifies checklist children and detects hidden context changes', async t => {
  const memoryManager = new MemoryManager(':memory:');
  const config = buildConfig({ BRAIN_WRITE_SKILLS: 'false' });
  const brain = new ExperienceBrain({ memoryManager, config });
  t.after(() => { brain.close(); memoryManager.close(); });
  const inventory = { stone_pickaxe: 1 };
  const bot = Object.assign(new EventEmitter(), { health: 20, food: 20,
    game: { gameMode: 'survival', dimension: 'overworld' }, entity: { position: new Vec3(0,64,0) },
    inventory: { slots: [], items: () => Object.entries(inventory).map(([name,count]) => ({ name,count })) } });
  brain.attachBot(bot);
  const registry = new ToolRegistry({ config, brain });
  registry.register({ name: 'collect_blocks', parameters: { type: 'object', properties: {} },
    execute: async ({ count }) => { inventory.raw_iron = (inventory.raw_iron || 0) + count; return { ok: true, minedCount: count, blockType: 'iron_ore' }; } });
  registry.register({ name: 'run_checklist', parameters: { type: 'object', properties: {} },
    execute: async (args, context) => { const result = await registry.executeTool('collect_blocks', args, context); return { ok: result.ok }; } });
  for (const id of ['journal1','journal2']) {
    const episode = task(id, { _startSnapshot: { ...task()._startSnapshot, inventoryCounts: { ...inventory } } });
    const result = await registry.executeTool('run_checklist', { blockType: 'iron_ore', count: 3 }, { bot, task: episode });
    episode._toolHistory = [{ name: 'run_checklist', args: {}, ok: true, summary: { learning: result.learning } }];
    episode._endSnapshot = { ...task()._endSnapshot, inventoryCounts: { ...inventory } };
    const outcome = brain.voyager.recordTaskOutcome(episode);
    assert.equal(Boolean(outcome.skill), id === 'journal2', JSON.stringify({ outcome, scopeMatch: brain.scope === brain.voyager.scope, events: memoryManager.db.prepare('SELECT kind,tool_name,safe_success,outcome_json,scope=? AS scope_match FROM brain_experiences WHERE task_id=?').all(brain.voyager.scope, id) }));
  }
  const changed = task('journal3');
  await registry.executeTool('collect_blocks', { blockType: 'iron_ore', count: 3 }, { bot, task: changed });
  memoryManager.db.prepare("UPDATE brain_experiences SET game_mode='creative' WHERE task_id='journal3'").run();
  assert.equal(brain.voyager.recordTaskOutcome(changed).candidate.accepted, false);
});

test('chat, preference, stale project, coordinate-stripped and falsely labeled episodes cannot become skills', () => {
  for (const episode of [
    task('chat', { instruction: 'hello', _toolHistory: [step('send_chat', { message: 'hello' })] }),
    task('preference', { instruction: 'remember my nickname', _toolHistory: [step('remember_fact', { key: 'name', content: 'x' })] }),
    task('project', { instruction: 'build a house', _toolHistory: [step('continue_project', { projectId: 'old' })] }),
    task('move', { _toolHistory: [step('move_to', { range: 2 })] }),
    task('mine', { _toolHistory: [step('mine_block', {})] }),
    task('wrong', { instruction: 'gather diamonds', _toolHistory: [step('collect_blocks', { blockType: 'iron_ore', count: 3 })] }),
    task('zero', { instruction: 'craft 1 iron_pickaxe', _toolHistory: [step('craft_item', { itemName: 'iron_pickaxe', count: 1 })] }),
    task('incidental', { _toolHistory: [step('craft_item', { itemName: 'stick', count: 4 })] }),
    task('mode', { _startSnapshot: { ...task()._startSnapshot, gameMode: 'creative' }, _endSnapshot: { ...task()._endSnapshot, gameMode: 'creative' } }),
    task('changed', { _endSnapshot: { ...task()._endSnapshot, gameMode: 'creative' } }),
    task('hurt', { _experienceHealthLoss: 1 }),
    task('unverified', { _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'iron_ore', count: 3 } }] }),
    task('partial', { _toolHistory: [step('collect_blocks', { blockType: 'iron_ore', count: 3 }, { partial: true })] }),
    task('retry', { _toolHistory: [{ ...step('collect_blocks', { blockType: 'iron_ore', count: 3 }), ok: false }, ...task()._toolHistory] }),
    task('repeated', { _toolHistory: [...task()._toolHistory, ...task()._toolHistory] }),
    task('truncated', { _toolHistoryTruncated: true }),
  ]) assert.equal(evaluate(episode).accepted, false, episode.id);
});

test('portable schemas reject missing parameters, arbitrary IDs, wrong types and invalid ranges', () => {
  for (const [tool, args] of [
    ['smelt_item', { inputItem: 'raw_iron' }], ['equip_item', {}], ['collect_blocks', { blockType: '' }],
    ['craft_item', { itemName: 'stick', count: -1 }], ['craft_item', { itemName: 'stick', count: '4' }],
    ['collect_blocks', { blockType: 'iron_ore', x: 5 }], ['collect_blocks', { blockType: 'iron_ore', maxDistance: 500 }],
    ['equip_item', { itemName: 'iron_pickaxe', destination: 'anywhere' }], ['attack_entity', { entityId: 1 }],
  ]) assert.equal(isPortableWorkflow([{ tool, args }]), false, tool + JSON.stringify(args));
});

test('complete long procedures are preserved; overlong procedures are rejected without truncation', () => {
  const names = ['oak_planks','stick','crafting_table','wooden_pickaxe','wooden_axe','stone_pickaxe','stone_axe','furnace','iron_pickaxe'];
  const episode = task('long', { instruction: 'craft 1 iron_pickaxe',
    _endSnapshot: { ...task()._endSnapshot, inventoryCounts: { iron_pickaxe: 1 } },
    _toolHistory: names.map(itemName => step('craft_item', { itemName, count: 1 })) });
  assert.equal(evaluate(episode).steps.length, 9);
  episode._toolHistory.push(...['iron_axe','iron_shovel','shield','bucket'].map(itemName => step('craft_item', { itemName, count: 1 })));
  assert.equal(evaluate(episode).accepted, false);
});

test('same procedure stays separate by mode/dimension and changed recipe cannot inherit proof', t => {
  const f = fixture(t), a = task();
  observeProcedure(f.db, f.learner.scope, a, parseGoalSpec(a.instruction));
  const b = task('two', { _startSnapshot: { ...a._startSnapshot, dimension: 'the_nether' }, _endSnapshot: { ...a._endSnapshot, dimension: 'the_nether' } });
  assert.equal(observeProcedure(f.db, f.learner.scope, b, parseGoalSpec(b.instruction)).promoted, false);
  const c = task('three', { _toolHistory: [step('collect_blocks', { blockType: 'deepslate_iron_ore', count: 3 })] });
  assert.equal(observeProcedure(f.db, f.learner.scope, c, parseGoalSpec(c.instruction)).promoted, false);
});

test('legacy cleanup archives exact records, removes retrieval tokens, and is idempotent', t => {
  const f = fixture(t);
  f.db.prepare(`INSERT INTO voyager_skills(scope,skill_name,description,steps_json,updated_at) VALUES (?,'gather_diamonds','bad',?,?)`)
    .run(f.learner.scope, JSON.stringify([{ tool: 'creative_get_item', args: { itemName: 'iron_ingot' } }]), new Date().toISOString());
  f.db.prepare('INSERT INTO voyager_skill_tokens(scope,token,skill_name) VALUES (?,?,?)').run(f.learner.scope, 'diamonds', 'gather_diamonds');
  assert.equal(f.learner.retrieveSkills('diamonds').length, 0);
  assert.equal(f.learner.listSkills().length, 0);
  assert.equal(retireUnverifiedSkills(f.db).retired, 1);
  assert.equal(retireUnverifiedSkills(f.db, { apply: true }).retired, 1);
  assert.equal(retireUnverifiedSkills(f.db, { apply: true }).retired, 0);
  const original = JSON.parse(f.db.prepare('SELECT record_json FROM retired_skill_records').get().record_json);
  assert.equal(JSON.parse(original.steps_json)[0].args.itemName, 'iron_ingot');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM voyager_skill_tokens').get().n, 0);
  f.learner.recordTaskOutcome(task()); f.learner.recordTaskOutcome(task('second'));
  assert.equal(retireUnverifiedSkills(f.db).retired, 0, 'valid promoted procedure survives cleanup');
});

test('multi-step recipes retain proven quantities instead of scaling every intermediate action', t => {
  const f = fixture(t);
  const episode = task('recipe-one', { instruction: 'craft 1 stone_pickaxe',
    _endSnapshot: { ...task()._endSnapshot, inventoryCounts: { stone_pickaxe: 2 } },
    _toolHistory: [step('craft_item', { itemName: 'stick', count: 4 }), step('craft_item', { itemName: 'stone_pickaxe', count: 1 })] });
  f.cache.saveFromTask(episode); f.cache.saveFromTask({ ...episode, id: 'recipe-two' });
  assert.ok(f.cache.findMatch('craft 1 stone_pickaxe', { stateSnapshot: episode._startSnapshot }));
  assert.equal(f.cache.findMatch('craft 5 stone_pickaxe', { stateSnapshot: episode._startSnapshot }), null);
});

test('successful replay evidence counts once and two failures disable the cached procedure', t => {
  const f = fixture(t);
  f.cache.saveFromTask(task()); f.cache.saveFromTask(task('two'));
  const snap = task()._startSnapshot;
  assert.equal(f.cache.recordOutcome('gather:iron', { ok: true }), null, 'no anonymous reinforcement');
  const key = f.cache.listThoughts()[0].thoughtKey;
  f.cache.recordOutcome(key, { ok: false, taskId: 'failed1' });
  f.cache.recordOutcome(key, { ok: false, taskId: 'failed1' });
  assert.equal(f.cache.listThoughts()[0].failCount, 1);
  f.cache.recordOutcome(key, { ok: false, taskId: 'failed2' });
  assert.equal(f.cache.findMatch('mine 3 iron ore', { stateSnapshot: snap }), null);
});

test('crafting, smelting, eating and equipping require their specific observed outcomes', () => {
  const base = task();
  const craft = task('craft', { instruction: 'craft 1 iron_pickaxe',
    _toolHistory: [step('craft_item', { itemName: 'iron_pickaxe', count: 1 })],
    _endSnapshot: { ...base._endSnapshot, inventoryCounts: { iron_pickaxe: 1 } } });
  const smelt = task('smelt', { instruction: 'smelt 3 glass',
    _toolHistory: [step('smelt_item', { outputItem: 'glass', count: 3 })],
    _endSnapshot: { ...base._endSnapshot, inventoryCounts: { glass: 3 } } });
  const eat = task('eat', { instruction: 'eat food', _toolHistory: [step('eat_food', {})],
    _endSnapshot: { ...base._endSnapshot, food: 18 } });
  const equip = task('equip', { instruction: 'equip iron_pickaxe',
    _toolHistory: [step('equip_item', { itemName: 'iron_pickaxe', destination: 'hand' })],
    _endSnapshot: { ...base._endSnapshot, equipped: { hand: 'iron_pickaxe' } } });
  for (const episode of [craft,smelt,eat,equip]) {
    assert.equal(evaluate(episode).accepted, true, episode.id);
    assert.equal(evaluate({ ...episode, _endSnapshot: episode._startSnapshot }).accepted, false, episode.id + ' no change');
  }
});

test('chat and zero-progress observations do not generate gameplay files or enter learned gameplay advice', async t => {
  const memoryManager = new MemoryManager(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-no-chat-skills-'));
  const config = buildConfig({ BRAIN_WRITE_SKILLS: 'true', BRAIN_SKILLS_DIR: path.join(dir, 'brain-skills') });
  const brain = new ExperienceBrain({ memoryManager, config });
  t.after(() => { brain.close(); memoryManager.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bot = Object.assign(new EventEmitter(), { health: 20, food: 20, game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0,64,0) }, inventory: { slots: [], items: () => [] } });
  brain.attachBot(bot);
  const registry = new ToolRegistry({ config, brain });
  registry.register({ name: 'send_chat', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) });
  const episode = task('chat-noise', { instruction: 'teach mining in chat' });
  await registry.executeTool('send_chat', { message: 'I am mining iron!' }, { bot, task: episode });
  assert.equal(brain.getRelevantContext({ query: 'teach mining iron chat', stateSnapshot: { gameMode: 'survival' } }).lessons.length, 0);
  assert.equal(brain.listSkills().length, 0);
  assert.equal(fs.readdirSync(brain.skillsDir).length, 0);
});
