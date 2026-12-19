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
    assert.deepEqual(reloaded.getRelevantLearnings('add stairs and another floor', 10), [], 'world-bound floor work does not become an automatic reusable shortcut');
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
    assert.doesNotMatch(fs.readFileSync(mdPath, 'utf8'), /fastest path/, 'repair history belongs in the journal');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

