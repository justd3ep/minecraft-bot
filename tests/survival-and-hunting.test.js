'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { checkCombatPermission } = require('../src/utils/safety');
const { equipBestWeaponAndShield } = require('../src/tools/combat');
const { SurvivalManager } = require('../src/survival/survival-manager');

test('equipBestWeaponAndShield falls back to crafted tools (pickaxe, shovel) when no sword or axe exists', async () => {
  const equipped = [];
  const mockBot = {
    inventory: {
      items: () => [
        { name: 'cobblestone', count: 32 },
        { name: 'iron_pickaxe', count: 1 },
        { name: 'stone_shovel', count: 1 },
        { name: 'shield', count: 1 },
      ],
    },
    async equip(item, dest) {
      equipped.push({ name: item.name, dest });
    },
  };

  const gear = await equipBestWeaponAndShield(mockBot);
  assert.equal(gear.equippedWeapon, 'iron_pickaxe');
  assert.equal(gear.equippedShield, true);
  assert.deepEqual(equipped, [
    { name: 'iron_pickaxe', dest: 'hand' },
    { name: 'shield', dest: 'off-hand' },
  ]);
});

test('checkCombatPermission allows hunting sheep, cow, and goat for food when forFood=true', () => {
  const cfg = buildConfig({ ALLOW_FOOD_HUNTING: 'true' });

  assert.equal(checkCombatPermission({ type: 'animal', name: 'sheep' }, cfg).allowed, false);
  assert.equal(checkCombatPermission({ type: 'animal', name: 'sheep' }, cfg, { forFood: true }).allowed, true);
  assert.equal(checkCombatPermission({ type: 'animal', name: 'goat' }, cfg, { forFood: true }).allowed, true);
});

test('SurvivalManager hunts food mobs when critical health + starving with empty food inventory', async () => {
  const cfg = buildConfig({
    CRITICAL_HEALTH_THRESHOLD: '5',
    LOW_FOOD_THRESHOLD: '14',
    ALLOW_FOOD_HUNTING: 'true',
  });

  const executed = [];
  const learned = [];

  const mockBot = {
    health: 4,
    food: 8,
    entity: { position: new Vec3(0, 64, 0) },
    entities: {}, // No immediate hostiles nearby
    inventory: { items: () => [] },
    registry: { foodsByName: { cooked_beef: { foodPoints: 8 } } },
  };

  const mockRegistry = {
    async executeTool(name, args) {
      executed.push({ name, args });
      if (name === 'hunt_food') {
        return { ok: true, hunted: ['sheep'], weaponUsed: 'iron_pickaxe', ate: 'mutton' };
      }
      return { ok: true };
    },
  };

  const mockLearner = {
    observeSurvivalEvent(ev) {
      learned.push(ev);
    },
  };

  const sm = new SurvivalManager({
    config: cfg,
    registry: mockRegistry,
    autoLearner: mockLearner,
  });

  const res = await sm.handleCriticalHealth(mockBot);
  assert.equal(res.ok, true);
  assert.equal(res.action, 'hunt_and_eat');
  assert.equal(executed[0].name, 'hunt_food');
  assert.equal(learned.length, 1);
  assert.match(learned[0].actionTaken, /iron_pickaxe/);
});

test('SurvivalManager flees and eats first when hostiles are close and food exists in inventory', async () => {
  const cfg = buildConfig({ CRITICAL_HEALTH_THRESHOLD: '5' });
  const executed = [];

  const mockBot = {
    health: 4,
    food: 10,
    entity: { position: new Vec3(0, 64, 0) },
    entities: {
      101: { id: 101, name: 'zombie', type: 'hostile', position: new Vec3(3, 64, 0) },
    },
    inventory: {
      items: () => [{ name: 'cooked_beef', count: 4 }],
    },
    registry: {
      foodsByName: { cooked_beef: { foodPoints: 8 } },
    },
  };

  const mockRegistry = {
    async executeTool(name) {
      executed.push(name);
      if (name === 'flee') mockBot.entity.position = new Vec3(24, 64, 0);
      if (name === 'eat_food') return { ok: true, ate: 'cooked_beef' };
      return { ok: true };
    },
  };

  const sm = new SurvivalManager({ config: cfg, registry: mockRegistry });
  const res = await sm.handleCriticalHealth(mockBot);
  assert.equal(res.action, 'flee_and_eat');
  assert.deepEqual(executed, ['flee', 'eat_food']);
});
