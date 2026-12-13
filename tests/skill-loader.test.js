'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { SkillLoader } = require('../src/skills/skill-loader');
const { Planner } = require('../src/ai/planner');

test('SkillLoader loads flat .md and subdir SKILL.md files, hot-reloads changes, and matches triggers selectively', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-skills-test-'));

  fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Ignored readme');
  fs.writeFileSync(
    path.join(tmpDir, 'nether-portal.md'),
    [
      '---',
      'name: nether-portal',
      'description: Build an obsidian nether portal safely',
      'triggers: [nether, portal, obsidian]',
      '---',
      '# Portal Steps',
      '1. Gather 10 obsidian and flint_and_steel.',
    ].join('\n')
  );

  const subDir = path.join(tmpDir, 'farming');
  fs.mkdirSync(subDir);
  fs.writeFileSync(
    path.join(subDir, 'SKILL.md'),
    [
      '---',
      'name: wheat-farming',
      'description: Plant and harvest wheat crops',
      'triggers:',
      '  - wheat',
      '  - farm',
      '---',
      'Keep water within 4 blocks of farmland.',
    ].join('\n')
  );

  const loader = new SkillLoader(tmpDir);
  const skills = loader.listSkills();
  assert.equal(skills.length, 2);
  assert.ok(skills.some((s) => s.name === 'nether-portal'));
  assert.ok(skills.some((s) => s.name === 'wheat-farming'));

  const portalMatch = loader.getRelevantSkills('build a nether portal now');
  assert.equal(portalMatch.length, 1);
  assert.equal(portalMatch[0].name, 'nether-portal');

  // Hot-reload when a new skill file is dropped in
  fs.writeFileSync(
    path.join(tmpDir, 'base-rules.md'),
    '---\nname: base-rules\nalways: true\n---\nAlways light chests with torches.'
  );
  const afterDrop = loader.getRelevantSkills('mine 16 iron ore');
  assert.ok(afterDrop.some((s) => s.name === 'base-rules'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SkillLoader loads repository starter skills/ and Planner injects matched skill into prompt + onThought', async () => {
  const repoSkillsDir = path.join(__dirname, '..', 'skills');
  const loader = new SkillLoader(repoSkillsDir);
  const list = loader.listSkills();
  assert.ok(list.length >= 4, 'Expected built-in starter skills in skills/');

  let capturedMessages = null;
  const mockToolCaller = {
    async runCycle({ messages }) {
      capturedMessages = messages;
      return { status: 'completed', finalText: 'Done.', executedTools: [], messages };
    },
  };
  const thoughts = [];
  const planner = new Planner({
    openrouter: {},
    toolCaller: mockToolCaller,
    skillLoader: loader,
    config: { minecraft: { username: 'AI_Bot' }, ai: { maxToolCallsPerCycle: 5 }, safety: { lowFoodThreshold: 14, criticalHealthThreshold: 5 } },
  });

  await planner.runReasoningCycle({
    task: { instruction: 'remove worn armor and equip shield in off-hand', plan: [], currentStep: 0 },
    bot: { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [], slots: [] }, players: {}, entities: {} },
    stateSnapshot: { position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventoryCounts: {}, equipped: { torso: 'iron_chestplate' } },
    conversationHistory: [],
    onThought: async (t) => thoughts.push(t),
  });

  assert.ok(capturedMessages[0].content.includes('MATCHED SKILLS (from skills/):'));
  assert.ok(capturedMessages[0].content.includes('armor-and-offhand'));
  assert.ok(thoughts.some((t) => t.kind === 'skill' && t.thought.includes('armor-and-offhand')));
});

test('SkillLoader.saveSkillRule writes directly to Markdown skill file, emits skill_updated, and deduplicates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-skills-save-'));
  const loader = new SkillLoader(tmpDir);
  const events = [];
  loader.on('skill_updated', (ev) => events.push(ev));

  const saved = loader.saveSkillRule({
    skillName: 'mining-and-ores',
    rule: 'Use an axe for wood and a pickaxe for stone.',
    triggers: ['axe', 'pickaxe', 'wood', 'stone'],
  });
  assert.equal(saved.skillName, 'mining-and-ores');
  assert.ok(fs.existsSync(saved.filePath));
  assert.equal(events.length, 1);

  // Saving the exact same rule twice should not duplicate the bullet
  loader.saveSkillRule({
    skillName: 'mining-and-ores',
    rule: 'Use an axe for wood and a pickaxe for stone.',
  });
  const content = fs.readFileSync(saved.filePath, 'utf8');
  assert.equal(content.match(/Use an axe for wood/g).length, 1);
  assert.ok(loader.getSkill('mining-and-ores').body.includes('Use an axe for wood'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
