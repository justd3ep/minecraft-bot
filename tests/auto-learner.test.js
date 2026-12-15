'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { AutoLearner } = require('../src/memory/auto-learner');

test('deterministically verified upper floors learn locally without another AI reflection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-local-floor-review-'));
  try {
    let requests = 0;
    const learner = new AutoLearner(path.join(tmpDir, 'learnings.md'), { llmReflectEnabled: true,
      openrouter: { chatCompletion: async () => { requests++; return { content: '{}' }; } } });
    const review = await learner.observeTaskCompletion({ status: 'completed', instruction: 'add stairs and another floor',
      progress: { efficiency: { localUpperFloorAttempted: true }, additionVerification: { complete: true, features: { stairs: true, floor: true } } },
      _toolHistory: [{ name: 'add_upper_floor', args: {}, ok: true }],
    });
    assert.equal(review.verified, 'verified');
    assert.equal(requests, 0);
    const reloaded = new AutoLearner(path.join(tmpDir, 'learnings.md'));
    assert.ok(reloaded.getRelevantLearnings('add stairs and another floor', 10).some(t => t.includes('add_upper_floor')));
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('mixed repair request cannot teach a verified shortcut from moving and scanning', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-repair-review-'));
  const mdPath = path.join(tmpDir, 'learnings.md');
  let reflections = 0;
  try {
    const learner = new AutoLearner(mdPath, { llmReflectEnabled: true, openrouter: {
      chatCompletion: async () => { reflections++; return { content: '{}' }; },
    } });
    const instruction = 'check the incompleted house and start fixing this';
    const task = { status: 'completed', instruction, progress: { structureVerification: { isIntact: false } },
      _toolHistory: [
        { name: 'move_to', ok: true, args: { x: -165, y: 68, z: -52 } },
        { name: 'scan_structure', ok: true },
        { name: 'run_checklist', ok: true },
      ],
    };
    const review = await learner.observeTaskCompletion(task);
    assert.equal(review.verified, 'warning');
    assert.equal(review.actionTools.some(t => t.name === 'run_checklist'), false);
    assert.match(review.checkNote, /not been verified/);
    assert.equal(reflections, 0);
    assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /fastest path/);
    assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /\[VERIFIED\]/);

    // Legacy false shortcuts must not re-enter prompts after restart.
    fs.appendFileSync(mdPath, `\n## Fast Shortcuts & Workflows\n- [2026-12-13] For "${instruction}": fastest path was move_to({}) -> run_checklist({}).\n`);
    const reloaded = new AutoLearner(mdPath, { llmReflectEnabled: false });
    assert.ok(!reloaded.getRelevantLearnings(instruction, 20).some(t => t.includes('fastest path')));

    task.progress.structureVerification = { isIntact: true };
    task.progress.constructionChanged = true;
    task._toolHistory.push({ name: 'edit_structure', ok: true, args: { operations: [] } });
    const repairedReview = reloaded.observeTaskCompletion(task);
    assert.equal(repairedReview.verified, 'verified');
    assert.match(fs.readFileSync(mdPath, 'utf8'), /fastest path was move_to.*edit_structure/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AutoLearner writes survival lessons and fast shortcuts to Markdown, deduplicates, and retrieves selectively', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autolearn-'));
  const mdPath = path.join(tmpDir, 'learnings.md');

  const learner = new AutoLearner(mdPath);
  assert.ok(fs.existsSync(mdPath), 'Should initialize learnings.md on creation');

  const emitted = [];
  learner.on('learned', (entry) => emitted.push(entry));

  // Record survival emergency twice -> should deduplicate and bump (seen 2x)
  learner.observeSurvivalEvent({
    type: 'survival_emergency',
    health: 4,
    food: 10,
    position: { x: 12, y: -30, z: -8 },
    attacker: 'skeleton',
    actionTaken: 'fleeing and eating',
  });
  learner.observeSurvivalEvent({
    type: 'survival_emergency',
    health: 3,
    food: 8,
    position: { x: 12, y: -30, z: -8 },
    attacker: 'skeleton',
    actionTaken: 'fleeing and eating',
  });

  assert.ok(emitted.length >= 2);
  assert.equal(emitted[1].reinforced, true);

  // Record fast task completion workflow (verifies transient dandelion noise & bare open_chest store are filtered)
  learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'mine 4 diamonds',
    createdAt: new Date(Date.now() - 4200).toISOString(),
    _toolHistory: [
      { name: 'get_inventory', args: {}, ok: true },
      { name: 'collect_blocks', args: { blockType: 'diamond_ore', count: 4 }, ok: true },
      { name: 'place_block', args: { blockType: 'dandelion' }, ok: true },
    ],
  });
  learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'store armor into chest',
    createdAt: new Date(Date.now() - 1500).toISOString(),
    _toolHistory: [{ name: 'open_chest', args: {}, ok: true }],
  });

  // Record tool tier failure fix
  learner.observeToolOutcome({
    instruction: 'mine 4 diamonds',
    toolName: 'collect_blocks',
    args: { blockType: 'diamond_ore' },
    result: { ok: false, errorCode: 'INSUFFICIENT_TOOL_TIER', error: 'Need iron_pickaxe' },
  });

  const mdContent = fs.readFileSync(mdPath, 'utf8');
  assert.match(mdContent, /## Survival Lessons/);
  assert.match(mdContent, /\(seen 2x\)/);
  assert.match(mdContent, /## Fast Shortcuts & Workflows/);
  assert.match(mdContent, /collect_blocks/);
  assert.doesNotMatch(mdContent, /dandelion/);
  assert.doesNotMatch(mdContent, /For "store armor into chest"/);
  assert.match(mdContent, /\[WARNING\] "store armor into chest"/);

  // Simulate user hand-editing learnings.md on disk -> AutoLearner picks it up automatically
  fs.appendFileSync(mdPath, '\n## World & Player Notes\n- [2026-12-13] Keep diamonds in base chest.\n');
  // Reload from disk cleanly via fresh instance (persisted across restart)
  const reloaded = new AutoLearner(mdPath);
  const relevantForDiamonds = reloaded.getRelevantLearnings('mine 8 diamonds', 4);
  assert.ok(relevantForDiamonds.some((l) => l.includes('collect_blocks')));
  assert.ok(relevantForDiamonds.some((l) => l.includes('skeleton') || l.includes('iron_pickaxe')));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AutoLearner checks, summarizes, learns recovered fixes, and runs LLM reflection on completed tasks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autolearn-review-'));
  const mdPath = path.join(tmpDir, 'learnings.md');

  const fakeOpenRouter = {
    async chatCompletion() {
      return {
        content: JSON.stringify({
          summary: 'Crafted iron pickaxe first and mined 8 iron ore into inventory.',
          check: 'Verified: +8 raw_iron in inventory and iron_pickaxe present.',
          lessons: [
            {
              category: 'shortcuts',
              key: 'iron mining prerequisite',
              text: 'Always verify or craft a stone_pickaxe before calling collect_blocks on iron_ore.',
            },
          ],
        }),
      };
    },
  };

  const learner = new AutoLearner(mdPath, {
    llmReflectEnabled: true,
    openrouter: fakeOpenRouter,
  });

  const reviews = [];
  learner.on('task_reviewed', (r) => reviews.push(r));

  await learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'mine 8 iron ore',
    createdAt: new Date(Date.now() - 6500).toISOString(),
    resultSummary: 'Collected 8 raw iron.',
    _startSnapshot: {
      position: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 20,
      inventoryCounts: { cobblestone: 3, stick: 2 },
      equipped: {},
    },
    _endSnapshot: {
      position: { x: 4, y: 50, z: -3 },
      health: 20,
      food: 18,
      inventoryCounts: { stone_pickaxe: 1, raw_iron: 8, stick: 0, cobblestone: 0 },
      equipped: {},
    },
    _toolHistory: [
      {
        name: 'collect_blocks',
        args: { blockType: 'iron_ore', count: 8 },
        ok: false,
        errorCode: 'INSUFFICIENT_TOOL_TIER',
        error: 'Need stone_pickaxe or higher',
      },
      {
        name: 'craft_item',
        args: { itemName: 'stone_pickaxe', count: 1 },
        ok: true,
        summary: { crafted: 'stone_pickaxe' },
      },
      {
        name: 'collect_blocks',
        args: { blockType: 'iron_ore', count: 8 },
        ok: true,
        summary: { collected: 8 },
      },
    ],
  });

  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].source, 'local');
  assert.equal(reviews[0].verified, 'verified_after_recovery');
  assert.match(reviews[0].summary, /\+8 raw_iron/);
  assert.equal(reviews[1].source, 'ai');
  assert.match(reviews[1].summary, /mined 8 iron ore/);

  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /## Task Summaries & Checks/);
  assert.match(md, /\[AI REVIEW\] Crafted iron pickaxe first/);
  assert.match(md, /When "collect_blocks" failed \(INSUFFICIENT_TOOL_TIER\), fixed it by running craft_item/);
  assert.match(md, /Always verify or craft a stone_pickaxe before calling collect_blocks on iron_ore\./);

  // Also test failed task learning
  learner.observeTaskFailure({
    status: 'failed',
    instruction: 'smelt 16 gold ore',
    errorCode: 'NO_FUEL',
    errorMessage: 'No furnace fuel available',
    _toolHistory: [{ name: 'smelt_item', ok: false, errorCode: 'NO_FUEL', error: 'Need coal or planks' }],
  });
  assert.match(fs.readFileSync(mdPath, 'utf8'), /Task "smelt 16 gold ore" failed/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AutoLearner prevents API error loops, blind self-retry rules, death spam, and deduplicates across reloads', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autolearn-loops-'));
  const mdPath = path.join(tmpDir, 'learnings.md');

  const learner = new AutoLearner(mdPath, { llmReflectEnabled: false });

  // 1. API / BAD_REQUEST failures must never be recorded into learnings.md
  const apiRes = learner.observeTaskFailure({
    status: 'failed',
    instruction: 'mine 30 diamond',
    errorCode: 'BAD_REQUEST',
    errorMessage: 'Nous API rejected request (400): Additional info: missing tags',
    _toolHistory: [],
  });
  assert.equal(apiRes, null);
  assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /missing tags/);

  // 2. Mid-task self-retry (collect_blocks -> send_chat -> collect_blocks) must not teach retrying the same tool
  const review = learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'collect 8 birch_log',
    createdAt: new Date(Date.now() - 3000).toISOString(),
    _toolHistory: [
      { name: 'collect_blocks', args: { blockType: 'birch_log', count: 8 }, ok: false, errorCode: 'NO_REACHABLE_BLOCKS' },
      { name: 'send_chat', args: { message: 'trying again' }, ok: true },
      { name: 'collect_blocks', args: { blockType: 'birch_log', count: 8 }, ok: true },
    ],
  });
  assert.equal(review.recoveredFailures.length, 0);
  assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /When "collect_blocks" failed .* fixed it by running collect_blocks/);

  // 3. Anti-loop tool outcomes are learned directly
  learner.observeToolOutcome({
    instruction: 'collect 8 birch_log',
    toolName: 'collect_blocks',
    args: { blockType: 'birch_log' },
    result: { ok: false, errorCode: 'NO_REACHABLE_BLOCKS', error: 'No reachable birch_log' },
  });
  assert.match(fs.readFileSync(mdPath, 'utf8'), /explore_area/);

  // 4. Nearby deaths in same 16x16 region deduplicate and do not crowd out shortcuts/fixes
  learner.observeSurvivalEvent({ type: 'bot_death', position: { x: -4, y: 65, z: 9 } });
  learner.observeSurvivalEvent({ type: 'bot_death', position: { x: -6, y: 66, z: 6 } });
  learner.observeSurvivalEvent({ type: 'bot_death', position: { x: -60, y: 64, z: 80 } });

  // Reload from disk -> semantic deduplication still matches the same region & shortcut
  const reloaded = new AutoLearner(mdPath, { llmReflectEnabled: false });
  reloaded.observeSurvivalEvent({ type: 'bot_death', position: { x: -5, y: 65, z: 8 } });
  const sections = reloaded.getAllSections().sections;
  assert.equal(sections.survival.length, 2, 'Expected 2 regional death entries, not 4');
  assert.equal(sections.survival.find((s) => s.text.includes('(-5, 65, 8)')).count, 3);

  const forBirch = reloaded.getRelevantLearnings('collect 8 birch_log', 4);
  assert.equal(forBirch.filter((l) => l.includes('Died near')).length, 1);
  assert.ok(forBirch.some((l) => l.includes('explore_area')));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AutoLearner keeps learning strict: blocks noisy shortcuts, coordinate-locked fixes, and task-limit spam', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-autolearn-strict-'));
  const mdPath = path.join(tmpDir, 'learnings.md');

  const learner = new AutoLearner(mdPath, { llmReflectEnabled: false });

  // 1. TASK_REQUEST_LIMIT and NO_PROGRESS aborts must not pollute learnings.md
  assert.equal(
    learner.observeTaskFailure({
      status: 'failed',
      instruction: 'finish your bunker bro',
      errorCode: 'TASK_REQUEST_LIMIT',
      errorMessage: 'Stopped at the task limit of 40 AI requests.',
    }),
    null
  );

  // 2. Recovered / heavy-damage runs must not be promoted to Fast Shortcuts, and TOOL_TIMEOUT -> mine_block(x,y,z) must be ignored
  const noisyReview = learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'mine 10 diamond',
    createdAt: new Date(Date.now() - 5000).toISOString(),
    _startSnapshot: { health: 20, inventoryCounts: {}, equipped: {} },
    _endSnapshot: { health: 12, inventoryCounts: { diamond: 10 }, equipped: {} },
    _toolHistory: [
      { name: 'collect_blocks', args: { blockType: 'diamond_ore' }, ok: false, errorCode: 'TOOL_TIMEOUT' },
      { name: 'mine_block', args: { blockType: 'deepslate_diamond_ore', x: -17, y: -53, z: -3 }, ok: true },
    ],
  });
  assert.equal(noisyReview.recoveredFailures.length, 0);
  assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /fastest path/);
  assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /-53/);

  // 3. Clean verified workflow strips ephemeral x/y/z coordinates from shortcuts and suppresses summaries in prompt retrieval
  learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'collect 8 oak_log',
    createdAt: new Date(Date.now() - 2000).toISOString(),
    _startSnapshot: { health: 20, inventoryCounts: {}, equipped: {} },
    _endSnapshot: { health: 20, inventoryCounts: { oak_log: 8 }, equipped: {} },
    _toolHistory: [
      { name: 'move_to', args: { x: 100, y: 64, z: -40, range: 3 }, ok: true },
      { name: 'collect_blocks', args: { blockType: 'oak_log', count: 8 }, ok: true },
    ],
  });
  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /For "collect 8 oak_log": fastest path was move_to\(\{"range":3\}\) -> collect_blocks\(\{"blockType":"oak_log","count":8\}\)/);
  assert.doesNotMatch(md, /"x":100/);
  const retrieved = learner.getRelevantLearnings('collect 8 oak_log', 6);
  assert.equal(retrieved.some((line) => line.startsWith('[summaries]')), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
