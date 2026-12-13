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

  // Record fast task completion workflow
  learner.observeTaskCompletion({
    status: 'completed',
    instruction: 'mine 4 diamonds',
    createdAt: new Date(Date.now() - 4200).toISOString(),
    _toolHistory: [
      { name: 'get_inventory', args: {}, ok: true },
      { name: 'collect_blocks', args: { blockType: 'diamond_ore', count: 4 }, ok: true },
    ],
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

  // Simulate user hand-editing learnings.md on disk -> AutoLearner picks it up automatically
  fs.appendFileSync(mdPath, '\n## World & Player Notes\n- [2026-12-13] Keep diamonds in base chest.\n');
  // Reload from disk cleanly via fresh instance (persisted across restart)
  const reloaded = new AutoLearner(mdPath);
  const relevantForDiamonds = reloaded.getRelevantLearnings('mine 8 diamonds', 4);
  assert.ok(relevantForDiamonds.some((l) => l.includes('collect_blocks')));
  assert.ok(relevantForDiamonds.some((l) => l.includes('skeleton') || l.includes('iron_pickaxe')));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
