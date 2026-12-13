'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { AutoLearner } = require('../src/memory/auto-learner');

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

  // Verify unrelated eat_food(rotten_flesh) after mine_block failure is NEVER paired as a recovery fix
  const badReview = await learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'mine stone',
    createdAt: new Date(Date.now() - 3000).toISOString(),
    _toolHistory: [
      { name: 'mine_block', args: { x: 1, y: 70, z: 1 }, ok: false, errorCode: 'BLOCK_NOT_FOUND', error: 'missing' },
      { name: 'eat_food', args: { foodName: 'rotten_flesh' }, ok: true },
      { name: 'mine_block', args: { x: 2, y: 64, z: 1 }, ok: true },
    ],
  });
  const mdAfter = fs.readFileSync(mdPath, 'utf8');
  assert.doesNotMatch(mdAfter, /fixed it by running eat_food/);
  assert.equal(badReview.recoveredFailures.some((r) => r.fixTool === 'eat_food'), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
