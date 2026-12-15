'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { SkillLoader } = require('../src/skills/skill-loader');

test('repair request loads complete conservative repair guidance first', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  assert.equal(loader.listSkills().filter(skill => skill.enabled).length, 19);
  const selected = loader.getRelevantSkills('fix this house', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.equal(selected[0].name, 'structure-repair');
  assert.match(selected[0].body, /REPAIR_DESIGN_UNVERIFIED/);
  assert.match(selected[0].body, /intact-looking scan alone/);
  assert.doesNotMatch(selected[0].body, /\.\.\.$/);
});

test('building and equipment skills provide complete examples', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const build = loader.getRelevantSkills('build a medieval house', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.deepEqual(build.map(skill => skill.name), ['builder-generators', 'build-design-and-architecture']);
  assert.match(build[0].body, /remainingBlocks=0/);
  const armor = loader.getRelevantSkills('equip iron chestplate', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.match(armor[0].body, /iron_chestplate.*torso/);
});

test('finishing request selects exact build verification guidance', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const selected = loader.getRelevantSkills('finish the house', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.equal(selected[0].name, 'build-verification-and-finishing');
  assert.match(selected[0].body, /exactBlueprintDiff/);
  assert.match(selected[0].body, /Do not describe the whole build as finished/);
  assert.doesNotMatch(selected[0].body, /\.\.\.$/);
});

test('undo request selects preview and verified rollback guidance', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const selected = loader.getRelevantSkills('undo the last house build', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.equal(selected[0].name, 'build-undo-and-recovery');
  assert.match(selected[0].body, /previewOnly=true/);
  assert.match(selected[0].body, /failedCount=0/);
  assert.equal(loader.getRelevantSkills('fix this house', { maxSkills: 2 })[0].name, 'structure-repair');
});

test('schematic verification and selection rank by the requested action', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const selectedNames = query => loader.getRelevantSkills(query, { maxSkills: 2, maxCharsPerSkill: 1700 })
    .map(skill => skill.name);
  assert.equal(selectedNames('verify the schematic')[0], 'build-verification-and-finishing');
  assert.equal(selectedNames('find a schematic for a castle')[0], 'schematic-selection-and-compatibility');
  assert.equal(selectedNames('choose a schematic for a cottage')[0], 'schematic-selection-and-compatibility');
  assert.deepEqual(selectedNames('build a medieval house'), ['builder-generators', 'build-design-and-architecture']);
  assert.equal(selectedNames('fix this house')[0], 'structure-repair');
});

test('generic description words do not activate unrelated skills', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  assert.deepEqual(loader.getRelevantSkills('stop', { maxSkills: 2 }), []);
  assert.ok(!loader.getRelevantSkills('trade with villager', { maxSkills: 2 })
    .some(skill => skill.name === 'combat-and-survival'));
});

test('trading request selects villager trade and inventory checks', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const selected = loader.getRelevantSkills('trade 8 emeralds with a villager', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.equal(selected[0].name, 'villager-trading');
  assert.match(selected[0].body, /1-based `index`/);
  assert.match(selected[0].body, /executedCount/);
  assert.ok(!selected.some(skill => skill.name === 'following-and-escort'));
});

test('following request selects arrival and continuous follow guidance', () => {
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  const selected = loader.getRelevantSkills('follow me', { maxSkills: 2, maxCharsPerSkill: 1700 });
  assert.equal(selected[0].name, 'following-and-escort');
  assert.match(selected[0].body, /mode="arrived"/);
  assert.match(selected[0].body, /mode="following"/);
});

test('skill tool-call examples refer to registered tool names', () => {
  const toolSource = fs.readdirSync(path.join(__dirname, '..', 'src', 'tools'))
    .filter(file => file.endsWith('.js'))
    .map(file => fs.readFileSync(path.join(__dirname, '..', 'src', 'tools', file), 'utf8'))
    .join('\n');
  const toolNames = new Set([...toolSource.matchAll(/name:\s*'([a-z_]+)'/g)].map(match => match[1]));
  const loader = new SkillLoader(path.join(__dirname, '..', 'skills'));
  for (const skill of loader._skills) {
    for (const match of skill.body.matchAll(/`([a-z_]+)\(/g)) {
      assert.ok(toolNames.has(match[1]), `${skill.name} refers to unknown tool ${match[1]}`);
    }
  }
});
