'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CraftingPlanner, FUEL_ITEMS, SMELTING_SOURCES } = require('../src/planning/crafting-planner');
const { Vec3 } = require('vec3');
const { BlueprintEngine } = require('../src/planning/blueprint-engine');
const { listSkillGenerators, blockStateToSurvivalItem } = require('../src/builder/skill-adapter');

test('CraftingPlanner calculates iron armor dependencies including smelting, furnace, and fuel', () => {
  const planner = new CraftingPlanner('1.20.4');
  const plan = planner.planItems(
    [
      { item: 'iron_helmet', count: 1 },
      { item: 'iron_chestplate', count: 1 },
      { item: 'iron_leggings', count: 1 },
      { item: 'iron_boots', count: 1 },
    ],
    { oak_log: 2 } // Has only 2 logs, no iron, no furnace, no coal
  );

  // Full iron armor = 5 + 8 + 7 + 4 = 24 iron ingots
  assert.equal(plan.canCraftNow, false);
  assert.equal(plan.requiresFurnace, true);
  assert.equal(plan.requiresCraftingTable, true);
  assert.equal(plan.missingRawMaterials.raw_iron, 24);
  assert.equal(plan.missingRawMaterials.cobblestone, 8); // For furnace
  assert.equal(plan.missingRawMaterials.coal, 3); // ceil(24 / 8) = 3 coal
  assert.ok(plan.smeltingSteps.some((s) => s.output === 'iron_ingot' && s.count === 24));
  assert.ok(plan.craftingSteps.some((s) => s.item === 'furnace'));
  assert.ok(plan.craftingSteps.some((s) => s.item === 'crafting_table'));
});

test('CraftingPlanner allows crafting iron_pickaxe immediately when ingots and sticks exist', () => {
  const planner = new CraftingPlanner('1.20.4');
  const plan = planner.planItems(
    [{ item: 'iron_pickaxe', count: 1 }],
    { iron_ingot: 3, stick: 2, crafting_table: 1 }
  );

  assert.equal(plan.canCraftNow, true);
  assert.equal(plan.requiresFurnace, false);
  assert.deepEqual(plan.missingRawMaterials, {});
  assert.equal(plan.craftingSteps[0].item, 'iron_pickaxe');
});

test('BlueprintEngine generates 10x10 wooden house with utilities and computes exact materials', () => {
  const bp = BlueprintEngine.generateBlueprint({
    template: 'wooden_house',
    width: 10,
    length: 10,
    height: 4,
    includeDoor: true,
    includeWindows: true,
    includeRoof: true,
    includeCraftingTable: true,
    includeFurnace: true,
    includeChest: true,
  });

  assert.equal(bp.dimensions.width, 10);
  assert.equal(bp.dimensions.length, 10);

  const req = BlueprintEngine.calculateMaterialRequirements(bp);
  assert.equal(req.materials.cobblestone, 100); // 10x10 floor
  assert.equal(req.materials.crafting_table, 1);
  assert.equal(req.materials.furnace, 1);
  assert.equal(req.materials.chest, 1);
  assert.equal(req.materials.oak_door, 1);
  assert.ok(req.materials.oak_planks > 100);
  assert.ok(req.materials.glass_pane > 0);

  const check = BlueprintEngine.checkInventoryMaterials(bp, {
    cobblestone: 100,
    crafting_table: 1,
  });
  assert.equal(check.hasAllMaterials, false);
  assert.equal(check.missing.cobblestone, undefined);
  assert.equal(check.missing.furnace, 1);
  assert.ok(check.missing.oak_planks > 100);
});

test('Integrated minecraft-builder-skill provides 23 generators with lint, facing, and survival item mapping', async () => {
  const gens = await listSkillGenerators();
  assert.equal(gens.length, 23);
  const names = new Set(gens.map((g) => g.name));
  for (const expected of ['house', 'castle', 'tower', 'bridge', 'windmill', 'lighthouse', 'fountain', 'tree', 'text']) {
    assert.ok(names.has(expected), `Expected generator "${expected}"`);
  }

  // Test survival item mapping (wall_torch -> torch, upper door half skipped)
  assert.deepEqual(blockStateToSurvivalItem('wall_torch', { facing: 'north' }), {
    item: 'torch',
    skipPlacement: false,
  });
  assert.deepEqual(blockStateToSurvivalItem('oak_door', { half: 'upper' }), {
    item: null,
    skipPlacement: true,
  });

  // Test procedural house + tower + bridge blueprints with friendly alias mapping
  const houseBp = await BlueprintEngine.resolveBlueprint(
    {
      template: 'house',
      width: 9,
      length: 9,
      roofStyle: 'hip',
      facing: 'east',
      seed: 7,
    },
    '1.21.11'
  );
  assert.equal(houseBp.source, 'minecraft-builder-skill');
  assert.equal(houseBp.lint.ok, true);
  assert.ok(houseBp.blocks.length > 100);

  const req = BlueprintEngine.calculateMaterialRequirements(houseBp);
  assert.ok(req.totalBlocks > 100);
  // Ensure wall_torch mapped to torch in material requirements
  assert.equal(req.materials.wall_torch, undefined);

  const towerBp = await BlueprintEngine.resolveBlueprint({ template: 'tower', radius: 4, height: 14 }, '1.21.11');
  assert.ok(towerBp.blocks.length > 80);

  const bridgeBp = await BlueprintEngine.resolveBlueprint({ template: 'bridge', length: 12 }, '1.21.11');
  assert.ok(bridgeBp.blocks.length > 40);
});

test('CraftingPlanner includes all wood fuels/charcoal logs and inspectBuildArea detects flowing_lava/flowing_water hazards', () => {
  assert.ok(SMELTING_SOURCES.charcoal.includes('cherry_log'));
  assert.ok(FUEL_ITEMS.some((f) => f.name === 'cherry_planks'));
  assert.ok(FUEL_ITEMS.some((f) => f.name === 'birch_log'));

  const mockBot = {
    blockAt: (p) => {
      if (p.x === 1 && p.y === 64 && p.z === 1) {
        return { name: 'flowing_lava', boundingBox: 'empty' };
      }
      if (p.y === 63) {
        return { name: 'grass_block', boundingBox: 'block' };
      }
      return { name: 'air', boundingBox: 'empty' };
    },
  };
  const area = BlueprintEngine.inspectBuildArea(
    mockBot,
    new Vec3(0, 64, 0),
    { dimensions: { width: 3, height: 2, length: 3 }, blocks: [] }
  );
  assert.equal(area.hazardCount, 1);
  assert.equal(area.suitable, false);
});
