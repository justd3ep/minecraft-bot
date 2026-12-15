'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { evaluateSurvivalState } = require('../src/utils/safety');
const { isCreativeMode, ensureCreativeItem, ensureCreativeMaterials } = require('../src/utils/creative');
const { SurvivalManager } = require('../src/survival/survival-manager');
const { ToolRegistry } = require('../src/tools/registry');
const { createInventoryTools } = require('../src/tools/inventory');
const { createCraftingTools } = require('../src/tools/crafting');
const { createBuildingTools } = require('../src/tools/building');
const { createCombatTools } = require('../src/tools/combat');
const { createInteractionTools } = require('../src/tools/interaction');
const { equipBestToolForBlock } = require('../src/tools/mining');
const { createDefaultSmartBrain } = require('../src/brain/sbl-behaviours');
const { ACTIVITIES } = require('../src/brain/smart-brain');

function makeCreativeBot(extra = {}) {
  const slots = new Array(46).fill(null);
  const placed = [];
  const equipped = [];
  const slotWrites = [];

  const placedBlocks = new Map();

  const bot = {
    username: 'DimpyCreative',
    version: '1.21.4',
    health: 4,
    food: 4,
    game: { gameMode: 'creative', dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0), isInWater: true, isInLava: false },
    entities: {
      10: { id: 10, name: 'creeper', type: 'hostile', position: new Vec3(2, 64, 0) },
    },
    registry: {
      itemsByName: {
        oak_planks: { id: 5, name: 'oak_planks', stackSize: 64 },
        diamond_pickaxe: { id: 278, name: 'diamond_pickaxe', stackSize: 1 },
        iron_ingot: { id: 265, name: 'iron_ingot', stackSize: 64 },
        flint_and_steel: { id: 259, name: 'flint_and_steel', stackSize: 1 },
        obsidian: { id: 49, name: 'obsidian', stackSize: 64 },
      },
      blocksByName: {},
    },
    inventory: {
      slots,
      items: () => slots.filter(Boolean),
      emptySlotCount: () => slots.slice(9, 45).filter((x) => !x).length,
    },
    creative: {
      setInventorySlot: async (slot, item) => {
        slotWrites.push({ slot, name: item.name, count: item.count });
        slots[slot] = { ...item, slot };
      },
    },
    recipesFor: () => [],
    equip: async (item, dest) => {
      equipped.push({ name: item.name, dest });
    },
    blockAt: (p) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (placedBlocks.has(key)) return { name: placedBlocks.get(key), boundingBox: 'block', position: p };
      if (p.x === 2 && p.y === 64 && p.z === 2) return { name: 'air', boundingBox: 'empty', position: p };
      if (p.x === 2 && p.y === 63 && p.z === 2) return { name: 'grass_block', boundingBox: 'block', position: p };
      if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'obsidian', boundingBox: 'block', position: p };
      return { name: 'air', boundingBox: 'empty', position: p };
    },
    findBlocks: ({ matching }) => {
      const obs = new Vec3(1, 64, 0);
      return matching(bot.blockAt(obs)) ? [obs] : [];
    },
    lookAt: async () => {},
    activateBlock: async () => {},
    placeBlock: async (ref, vec) => {
      const target = ref.position.plus(vec);
      const heldName = equipped[equipped.length - 1]?.name || 'oak_planks';
      placedBlocks.set(`${target.x},${target.y},${target.z}`, heldName);
      placed.push({ x: target.x, y: target.y, z: target.z, name: heldName });
    },
    ...extra,
  };

  return { bot, slots, placed, equipped, slotWrites };
}

test('Creative helper provisions items sequentially without touching survival mode bots', async () => {
  const { bot, slotWrites } = makeCreativeBot();
  assert.equal(isCreativeMode(bot), true);

  const [itemA, itemB] = await Promise.all([
    ensureCreativeItem(bot, 'oak_planks', 16),
    ensureCreativeMaterials(bot, { obsidian: 10, flint_and_steel: 1 }),
  ]);
  assert.equal(itemA.name, 'oak_planks');
  assert.equal(itemB.provisioned.obsidian, 64);
  assert.equal(new Set(slotWrites.map((s) => s.slot)).size, 3);

  const survivalBot = { game: { gameMode: 'survival' } };
  assert.equal(isCreativeMode(survivalBot), false);
  assert.equal(await ensureCreativeItem(survivalBot, 'oak_planks', 16), null);
});

test('creative provisioning never overwrites a full inventory', async () => {
  const { bot, slotWrites } = makeCreativeBot();
  bot.inventory.slots.fill({ name: 'diamond', count: 1 });
  await assert.rejects(ensureCreativeItem(bot, 'oak_planks'), { code: 'CREATIVE_INVENTORY_FULL' });
  assert.equal(slotWrites.length, 0);
});

test('Creative mode disables survival panic, hunger blocks, and harvest-tool errors', async () => {
  const cfg = buildConfig({ CRITICAL_HEALTH_THRESHOLD: '5', LOW_FOOD_THRESHOLD: '14' });
  const { bot } = makeCreativeBot();

  const survState = evaluateSurvivalState(bot, cfg);
  assert.equal(survState.creative, true);
  assert.equal(survState.isCriticalHealth, false);
  assert.equal(survState.isLowFood, false);
  assert.equal(survState.shouldRetreat, false);

  const survivalManager = new SurvivalManager({ config: cfg });
  assert.equal((await survivalManager.handleCriticalHealth(bot)).reason, 'creative_mode');
  assert.equal((await survivalManager.handleAttacked(bot, { attacker: { id: 10, name: 'creeper' } })).reason, 'creative_mode');

  const smartBrain = createDefaultSmartBrain({ config: cfg, survivalManager });
  smartBrain.attachBot(bot);
  const res = smartBrain.tick(Date.now(), { force: true });
  assert.equal(res.activity, ACTIVITIES.IDLE);

  const reg = new ToolRegistry({ config: cfg, brain: { enabled: true, dead: false, beginAction: () => null, finishAction: () => null, _safe: (fn) => fn() } });
  reg.registerMany(createCombatTools({ config: cfg }));
  const eatRes = await reg.executeTool('eat_food', {}, { bot });
  assert.equal(eatRes.ok, true);
  assert.equal(eatRes.skipped, true);

  // Creative mode can break any block bare-handed even without a pickaxe
  let equippedCalls = 0;
  await equipBestToolForBlock(
    {
      ...bot,
      digTime: () => 0,
      tool: { equipForBlock: async () => { equippedCalls += 1; } },
    },
    { name: 'obsidian', canHarvest: () => false, digTime: () => 0 }
  );
  assert.equal(equippedCalls, 0);
});

test('Building, equipping, crafting, smelting, and interaction tools auto-provision items in Creative Mode', async () => {
  const cfg = buildConfig({});
  const { bot, equipped, placed } = makeCreativeBot();

  const invTools = Object.fromEntries(createInventoryTools({ config: cfg }).map((t) => [t.name, t]));
  const craftTools = Object.fromEntries(createCraftingTools({}).map((t) => [t.name, t]));
  const buildTools = Object.fromEntries(createBuildingTools({ config: cfg }).map((t) => [t.name, t]));
  const interTools = Object.fromEntries(createInteractionTools({ config: cfg }).map((t) => [t.name, t]));

  const eqRes = await invTools.equip_item.execute({ itemName: 'diamond_pickaxe', destination: 'hand' }, { bot });
  assert.equal(eqRes.ok, true);
  assert.equal(equipped.some((e) => e.name === 'diamond_pickaxe'), true);

  const craftRes = await craftTools.craft_item.execute({ itemName: 'oak_planks', count: 16 }, { bot });
  assert.equal(craftRes.ok, true);
  assert.equal(craftRes.creativeProvisioned, true);

  const smeltRes = await craftTools.smelt_item.execute({ outputItem: 'iron_ingot', count: 8 }, { bot });
  assert.equal(smeltRes.ok, true);
  assert.equal(smeltRes.creativeProvisioned, true);

  const placeRes = await buildTools.place_block.execute({ blockType: 'oak_planks', x: 2, y: 64, z: 2 }, { bot });
  assert.equal(placeRes.ok, true);
  assert.deepEqual(placed[0], { x: 2, y: 64, z: 2, name: 'oak_planks' });

  const useRes = await interTools.use_item_on.execute({ itemName: 'flint_and_steel', targetType: 'block', targetName: 'obsidian' }, { bot });
  assert.equal(useRes.ok, true);
  assert.equal(useRes.usedItem, 'flint_and_steel');
});
