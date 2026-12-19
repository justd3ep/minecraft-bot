'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { DailyJournal, dayFor } = require('../src/memory/daily-journal');
const { ToolRegistry } = require('../src/tools/registry');
const { TerminalPrompt } = require('../src/cli/terminal-prompt');

function fixture(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-daily-journal-'));
  const config = buildConfig({ MC_HOST: 'journal.local', MC_USERNAME: 'Learner', OPENROUTER_API_KEY: 'journal-secret-test-key',
    BRAIN_SKILLS_DIR: path.join(dir, 'brain-skills'), VOYAGER_SKILLS_DIR: path.join(dir, 'voyager-skills'), ...env });
  const memory = new MemoryManager(path.join(dir, 'memory.db'));
  let clock = new Date(2026, 11, 18, 12).getTime();
  const brain = new ExperienceBrain({ memoryManager: memory, config, now: () => clock });
  memory.experienceBrain = brain;
  const inventory = { stone_pickaxe: 1 };
  const bot = Object.assign(new EventEmitter(), { health: 20, food: 20, game: { gameMode: 'survival', dimension: 'overworld' },
    entity: { position: new Vec3(0,64,0) }, inventory: { slots: [], items: () => Object.entries(inventory).map(([name,count]) => ({ name,count })) } });
  brain.attachBot(bot);
  const registry = new ToolRegistry({ config, brain });
  registry.register({ name: 'collect_blocks', parameters: { type: 'object', properties: {} },
    execute: async ({ count }) => { inventory.raw_iron = (inventory.raw_iron || 0) + count; return { ok: true, blockType: 'iron_ore', minedCount: count }; } });
  const snapshot = () => ({ health: bot.health, food: bot.food, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { ...inventory } });
  async function work(id, progress = {}) {
    const task = { id, instruction: 'mine 3 iron ore', status: 'completed', progress, _startSnapshot: snapshot() };
    const result = await registry.executeTool('collect_blocks', { blockType: 'iron_ore', count: 3 }, { bot, task });
    task._toolHistory = [{ name: 'collect_blocks', args: { blockType: 'iron_ore', count: 3 }, ok: result.ok, summary: { ...result } }];
    task._endSnapshot = snapshot();
    brain.recordTaskOutcome(task);
    return task;
  }
  t.after(() => { brain.detachBot(); memory.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, memory, brain, bot, registry, snapshot, work, day: () => dayFor(clock), nextDay: () => { clock += 86400000; } };
}

test('after real work the daily journal records observed changes without promoting a one-off skill', async t => {
  const f = fixture(t);
  const task = await f.work('first');
  let journal = f.brain.journal.getDay(f.brain.scope);
  assert.equal(journal.entries.length, 1);
  assert.equal(journal.entries[0].outcome, 'verified');
  assert.equal(journal.entries[0].inventoryDelta.raw_iron, 3);
  assert.equal(journal.entries[0].skillUpdate.status, 'candidate');
  assert.equal(f.brain.voyager.listSkills().length, 0);
  assert.ok(journal.filePath);
  const content = fs.readFileSync(journal.filePath, 'utf8');
  assert.match(content, /raw\\_iron: \+3/);
  assert.match(content, /Another distinct verified episode/);
  f.nextDay();
  f.brain.recordTaskOutcome(task);
  journal = f.brain.journal.getDay(f.brain.scope, journal.day);
  assert.equal(journal.entries.length, 1, 'duplicate finalizers do not duplicate entries across midnight');
  assert.equal(f.brain.journal.getDay(f.brain.scope).entries.length, 0);
});

test('verified skill files are promoted and refreshed after later work; failures pause reuse without adding fake skills', async t => {
  const f = fixture(t);
  await f.work('one'); await f.work('two');
  let skill = f.brain.voyager.listSkills()[0];
  assert.equal(skill.successCount, 2);
  const json = () => JSON.parse(fs.readFileSync(skill.skillPath,'utf8'));
  assert.equal(json().learningEvidence.verifiedEpisodes, 2);
  const markdown = path.join(path.dirname(skill.skillPath), skill.name, 'SKILL.md');
  assert.match(fs.readFileSync(markdown,'utf8'), /Verified episodes: 2/);
  const thought = f.brain.localThoughts.listThoughts()[0];
  const progress = { localBrainUsed: true, localThoughtKey: thought.thoughtKey, localThoughtScope: f.brain.scope,
    procedureFingerprint: skill.preconditions.procedureFingerprint };
  await f.work('three', { ...progress });
  assert.equal(json().learningEvidence.verifiedEpisodes, 3);
  assert.match(fs.readFileSync(markdown,'utf8'), /Verified episodes: 3/);
  for (const id of ['failed-one','failed-two']) {
    f.brain.localThoughts.recordOutcome(thought.thoughtKey, { ok: false, taskId: id });
    const task = { id, instruction: 'mine 3 iron ore', status: 'failed', progress: { ...progress, localBrainUsed: false },
      _startSnapshot: f.snapshot(), _endSnapshot: f.snapshot(), errorMessage: 'Ore was unreachable.',
      _toolHistory: [{ name: 'collect_blocks', args: { blockType: 'iron_ore', count: 3 }, ok: false, errorCode: 'NO_REACHABLE_BLOCKS' }] };
    f.brain.recordTaskOutcome(task);
    f.brain.recordTaskOutcome(task);
  }
  assert.equal(f.brain.voyager.listSkills().length, 1);
  assert.equal(json().learningEvidence.failures, 2);
  assert.equal(json().learningEvidence.status, 'paused after repeated failures');
  assert.match(fs.readFileSync(markdown,'utf8'), /paused after repeated failures/);
  assert.equal(f.brain.journal.getDay(f.brain.scope).entries.at(-1).skillUpdate.status, 'paused');
  assert.equal(f.brain.journal.getDay(f.brain.scope).entries.length, 5);
});

test('journal persists through reopening, separates scopes and days, and redacts/escapes untrusted text', async t => {
  const f = fixture(t);
  await f.work('initial');
  const task = { id: 'failed', instruction: 'mine iron <script>\n# pretend success journal-secret-test-key', status: 'failed', progress: {},
    _startSnapshot: f.snapshot(), _endSnapshot: f.snapshot(),
    errorMessage: 'Failure journal-secret-test-key', _experienceHealthLoss: 2,
    _toolHistory: [{ name: 'collect_blocks', ok: false, errorCode: 'NO_REACHABLE_BLOCKS', error: 'journal-secret-test-key' }] };
  f.brain.recordTaskOutcome(task);
  const first = f.brain.journal.getDay(f.brain.scope);
  const content = fs.readFileSync(first.filePath,'utf8');
  assert.doesNotMatch(content, /journal-secret-test-key|<script>/);
  assert.match(content, /&lt;script&gt;/);
  assert.equal(first.entries[1].healthLost, 2);
  assert.equal(first.entries[1].outcome, 'failed');
  const other = new MemoryManager(path.join(f.dir,'memory.db'));
  try {
    const reopened = new DailyJournal({ db: other.db, config: f.config });
    assert.equal(reopened.getDay(f.brain.scope, first.day).entries.length, 2);
    assert.equal(reopened.getDay('different.local:25565/Other',first.day).entries.length, 0);
    for (const date of ['../../secret','2026-99-99','2026-02-30']) assert.throws(() => reopened.getDay(f.brain.scope,date), /YYYY-MM-DD/);
  } finally { other.close(); }
  f.nextDay(); await f.work('tomorrow');
  assert.equal(f.brain.journal.getDay(f.brain.scope).entries.length, 1);
  assert.notEqual(f.brain.journal.getDay(f.brain.scope).filePath, first.filePath);
});

test('reported completion without actual work is unverified; pure chat is skipped; CLI reads without model requests', async t => {
  const f = fixture(t);
  f.brain.recordTaskOutcome({ id: 'false-complete', instruction: 'mine 3 iron ore', status: 'completed', progress: {},
    _startSnapshot: f.snapshot(), _endSnapshot: f.snapshot(), _toolHistory: [] });
  f.brain.recordTaskOutcome({ id: 'chat', instruction: 'hello', status: 'completed', progress: {},
    _toolHistory: [{ name: 'send_chat', args: { message: 'hello' }, ok: true }] });
  const journal = f.brain.journal.getDay(f.brain.scope);
  assert.equal(journal.entries.length, 1);
  assert.equal(journal.entries[0].outcome, 'unverified');
  const output = new PassThrough(); let printed = '';
  output.on('data', chunk => { printed += chunk.toString(); });
  const cli = new TerminalPrompt({ config: f.config, experienceBrain: f.brain, input: new PassThrough(), output });
  assert.equal((await cli.handleLine(`/journal ${f.day()}`)).command, 'journal');
  assert.match(printed, /1 task\(s\)|unverified/);
  assert.match(printed, /Journal file:/);
  await cli.handleLine('/journal 2026-99-99');
  assert.match(printed, /YYYY-MM-DD/);
});

test('journal export failure preserves SQLite evidence and journal can be disabled', async t => {
  const f = fixture(t);
  const blocker = path.join(f.dir,'not-a-directory'); fs.writeFileSync(blocker,'blocked');
  f.brain.journal.dir = blocker;
  await f.work('saved-despite-export-failure');
  assert.equal(f.brain.journal.getDay(f.brain.scope).entries.length, 1);
  assert.equal(f.brain.journal.getDay(f.brain.scope).filePath, null);
  const disabled = new DailyJournal({ db: f.memory.db, config: { learning: { dailyJournalEnabled: false } } });
  assert.equal(disabled.record({ scope: f.brain.scope, task: { id: 'disabled', status: 'completed' } }), null);
});
