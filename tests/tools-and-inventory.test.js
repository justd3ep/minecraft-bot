'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolRegistry } = require('../src/tools/registry');
const { summarizeInventory, countItem, getEquippedSlots, createInventoryTools } = require('../src/tools/inventory');
const { createStorageTools } = require('../src/tools/storage');
const { equipBestWeaponAndShield } = require('../src/tools/combat');
const { buildCompactPromptState } = require('../src/bot/events');
const { checkDropPermission, checkCombatPermission, isPlayerAuthorized } = require('../src/utils/safety');
const { buildConfig } = require('../src/utils/config');
const { stopPathfinder } = require('../src/bot/plugins');
const { createMiningTools, equipBestToolForBlock } = require('../src/tools/mining');
const {
  findConnectedVein,
  flatStrategyLayers,
  tunnelLikeStrategyLayers,
} = require('../src/planning/veinminer-pattern');
const { createCraftingTools } = require('../src/tools/crafting');
const { createCombatTools } = require('../src/tools/combat');
const { createPerceptionTools } = require('../src/tools/perception');
const { createBuildingTools } = require('../src/tools/building');
const { createMovementTools } = require('../src/tools/movement');
const { Planner } = require('../src/ai/planner');
const { ToolCaller } = require('../src/ai/tool-caller');
const { SkillLoader } = require('../src/skills/skill-loader');
const path = require('path');
const mcData26 = require('minecraft-data')('26.1');
const Block26 = require('prismarine-block')('26.1');
const { MemoryManager } = require('../src/memory/memory-manager');
const { goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');

test('ToolRegistry validates JSON Schema arguments, enforces timeouts, and rejects unknown tools', async () => {
  const cfg = buildConfig({ TOOL_EXECUTION_TIMEOUT_MS: '500' });
  const registry = new ToolRegistry({ config: cfg });

  registry.register({
    name: 'move_to',
    category: 'movement',
    description: 'Move to coords',
    requiresBot: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
      additionalProperties: false,
    },
    async execute({ x, y, z }) {
      return { ok: true, target: { x, y, z } };
    },
  });

  registry.register({
    name: 'slow_tool',
    category: 'system',
    requiresBot: false,
    timeoutMs: 60,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true };
    },
  });

  // Valid call
  const validRes = await registry.executeTool('move_to', { x: 10, y: 64, z: -5 }, {});
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.target, { x: 10, y: 64, z: -5 });

  // Invalid missing field
  const badArgsRes = await registry.executeTool('move_to', { x: 10, y: 64 }, {});
  assert.equal(badArgsRes.ok, false);
  assert.equal(badArgsRes.errorCode, 'INVALID_ARGUMENTS');

  // Unknown extra field
  const extraFieldRes = await registry.executeTool('move_to', { x: 1, y: 2, z: 3, hack: true }, {});
  assert.equal(extraFieldRes.ok, false);
  assert.equal(extraFieldRes.errorCode, 'INVALID_ARGUMENTS');

  // Unknown tool
  const unknownRes = await registry.executeTool('exec_shell', { cmd: 'whoami' }, {});
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.errorCode, 'UNKNOWN_TOOL');

  // Execution timeout
  const timeoutRes = await registry.executeTool('slow_tool', {}, {});
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.errorCode, 'TOOL_TIMEOUT');
});

test('Inventory calculations accurately tally items, slots, and equipped gear', () => {
  const mockBot = {
    heldItem: { name: 'iron_pickaxe', count: 1 },
    inventory: {
      slots: (() => {
        const s = new Array(46).fill(null);
        s[5] = { name: 'iron_helmet', count: 1 };
        s[45] = { name: 'shield', count: 1 };
        return s;
      })(),
      items: () => [
        { name: 'oak_log', displayName: 'Oak Log', count: 12, slot: 9 },
        { name: 'oak_log', displayName: 'Oak Log', count: 4, slot: 10 },
        { name: 'cobblestone', displayName: 'Cobblestone', count: 32, slot: 11 },
        { name: 'iron_pickaxe', displayName: 'Iron Pickaxe', count: 1, slot: 36 },
      ],
    },
  };

  const summary = summarizeInventory(mockBot);
  assert.equal(summary.counts.oak_log, 16);
  assert.equal(summary.counts.cobblestone, 32);
  assert.equal(summary.totalStacks, 4);
  assert.equal(summary.emptySlots, 32);
  assert.equal(summary.isFull, false);
  assert.equal(countItem(mockBot, 'Oak Log'), 16);

  const eq = getEquippedSlots(mockBot);
  assert.equal(eq.hand.name, 'iron_pickaxe');
  assert.equal(eq.head.name, 'iron_helmet');
  assert.equal(eq.offHand.name, 'shield');
});

test('Safety policies enforce drop protection, PvP disabled, and player authorization', () => {
  const cfg = buildConfig({
    AUTHORIZED_PLAYERS: 'OwnerSteve, BuilderAlex',
    ALLOW_ALL_PLAYERS: 'false',
    ALLOW_PVP: 'false',
    ALLOW_DROP_ITEMS: 'true',
  });

  assert.equal(isPlayerAuthorized('OwnerSteve', cfg), true);
  assert.equal(isPlayerAuthorized('builderalex', cfg), true);
  assert.equal(isPlayerAuthorized('RandomGriefer', cfg), false);
  assert.equal(isPlayerAuthorized('AI_Bot', cfg), false);

  assert.equal(checkDropPermission('diamond_pickaxe', cfg).allowed, false);
  assert.equal(checkDropPermission('dirt', cfg).allowed, true);

  assert.equal(checkCombatPermission({ type: 'player', username: 'OwnerSteve' }, cfg).allowed, false);
  assert.equal(checkCombatPermission({ type: 'hostile', name: 'zombie' }, cfg).allowed, true);
  assert.equal(checkCombatPermission({ type: 'animal', name: 'cow' }, cfg).allowed, false);

  const hostPortCfg = buildConfig({ MC_HOST: 'example.aternos.me:24491', MC_PORT: '' });
  assert.equal(hostPortCfg.minecraft.host, 'example.aternos.me');
  assert.equal(hostPortCfg.minecraft.port, 24491);
});

test('stopPathfinder uses setGoal(null) instead of stop() to avoid poisoning next goto()', () => {
  let setGoalArg = 'unset';
  let stopCalled = false;
  let controlsCleared = false;
  const mockBot = {
    pathfinder: {
      setGoal: (g) => {
        setGoalArg = g;
      },
      stop: () => {
        stopCalled = true;
      },
    },
    clearControlStates: () => {
      controlsCleared = true;
    },
  };

  stopPathfinder(mockBot);
  assert.equal(setGoalArg, null);
  assert.equal(stopCalled, false);
  assert.equal(controlsCleared, true);
});

test('unequip_item, drop_items, and store_items handle equipped armor slots (5..8) and off-hand (45)', async () => {
  const cfg = buildConfig({ ALLOW_DROP_ITEMS: 'true' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    ...createInventoryTools({ config: cfg }),
    ...createStorageTools({ config: cfg, memoryManager: null }),
  ]);

  const slots = new Array(46).fill(null);
  const helm = { name: 'iron_helmet', type: 101, count: 1, slot: 5 };
  const chest = { name: 'iron_chestplate', type: 102, count: 1, slot: 6 };
  const shield = { name: 'shield', type: 103, count: 1, slot: 45 };
  slots[5] = helm;
  slots[6] = chest;
  slots[45] = shield;

  const invItems = [];
  const tossedStacks = [];
  const depositedItems = [];
  const slotToIdx = { head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 };

  const chestBlock = { name: 'chest', position: new Vec3(2, 64, 2) };
  const mockBot = {
    username: 'AI_Bot',
    health: 20,
    food: 20,
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: 'overworld' },
    currentWindow: null,
    heldItem: null,
    registry: { blocksByName: { chest: { id: 54 } } },
    findBlock: () => chestBlock,
    pathfinder: { goto: async () => {} },
    players: {},
    entities: {},
    inventory: {
      slots,
      items: () => invItems,
    },
    unequip: async (dest) => {
      assert.equal(mockBot.currentWindow, null, 'unequip must run before chest window is open');
      const idx = slotToIdx[dest];
      const item = slots[idx];
      if (!item) return;
      slots[idx] = null;
      const movedSlot = 9 + invItems.length;
      invItems.push({ ...item, slot: movedSlot });
    },
    tossStack: async (item) => {
      tossedStacks.push(item.name);
      slots[item.slot] = null;
    },
    openContainer: async () => {
      mockBot.currentWindow = { id: 1 };
      return {
        containerItems: () => [],
        deposit: async (type, _meta, count) => {
          const idx = invItems.findIndex((i) => i.type === type);
          assert.ok(idx >= 0, 'Item should be in main inventory before deposit');
          depositedItems.push({ name: invItems[idx].name, count });
          invItems.splice(idx, 1);
        },
        close: () => {
          mockBot.currentWindow = null;
        },
      };
    },
  };

  // Compact prompt state exposes equipped armor and offHand
  const compact = buildCompactPromptState(mockBot, cfg);
  assert.equal(compact.equipped.head, 'iron_helmet');
  assert.equal(compact.equipped.torso, 'iron_chestplate');
  assert.equal(compact.equipped.offHand, 'shield');

  // Drop helmet directly from head gear slot via drop_items
  const dropHelmRes = await registry.executeTool('drop_items', { itemName: 'iron_helmet' }, { bot: mockBot });
  assert.equal(dropHelmRes.ok, true);
  assert.equal(dropHelmRes.droppedCount, 1);
  assert.deepEqual(tossedStacks, ['iron_helmet']);
  assert.equal(slots[5], null);

  // Store remaining equipped armor ('armor') -> auto-unequips torso BEFORE opening chest & deposits it
  const storeArmorRes = await registry.executeTool('store_items', { itemName: 'armor' }, { bot: mockBot });
  assert.equal(storeArmorRes.ok, true);
  assert.equal(storeArmorRes.deposited.iron_chestplate, 1);
  assert.equal(slots[6], null);

  // Unequip off-hand shield via unequip_item
  const unequipOffRes = await registry.executeTool('unequip_item', { destination: 'off-hand' }, { bot: mockBot });
  assert.equal(unequipOffRes.ok, true);
  assert.equal(unequipOffRes.unequipped[0].name, 'shield');
  assert.equal(slots[45], null);
  assert.equal(invItems.some((i) => i.name === 'shield'), true);
});

test('equipBestWeaponAndShield supports off-hand shield and swaps totem_of_undying at low health', async () => {
  const slots = new Array(46).fill(null);
  const sword = { name: 'iron_sword', count: 1, slot: 9 };
  const shield = { name: 'shield', count: 1, slot: 10 };
  const totem = { name: 'totem_of_undying', count: 1, slot: 11 };
  const equippedCalls = [];
  const mockBot = {
    health: 20,
    inventory: {
      slots,
      items: () => [sword, shield, totem],
    },
    equip: async (item, dest) => {
      equippedCalls.push({ name: item.name, dest });
      if (dest === 'off-hand') slots[45] = item;
    },
  };

  const fullHpGear = await equipBestWeaponAndShield(mockBot);
  assert.equal(fullHpGear.equippedWeapon, 'iron_sword');
  assert.equal(fullHpGear.equippedShield, true);
  assert.equal(fullHpGear.offHand, 'shield');

  // At critical/low health (health <= 8), off-hand prefers totem_of_undying over shield
  mockBot.health = 5;
  const lowHpGear = await equipBestWeaponAndShield(mockBot);
  assert.equal(lowHpGear.offHand, 'totem_of_undying');
  assert.ok(equippedCalls.some((c) => c.name === 'totem_of_undying' && c.dest === 'off-hand'));
});

test('collect_blocks prioritizes ground-level logs over high canopy logs, uses GoalNear, and skips unreachable trees across calls', async () => {
  const cfg = buildConfig({ MAX_MINING_DURATION_MS: '10000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg, memoryManager: null }));

  const canopyPos = new Vec3(-12, 75, 44);
  const groundPos = new Vec3(10, 70, 10);
  const blockMap = new Map([
    [`${canopyPos.x},${canopyPos.y},${canopyPos.z}`, { name: 'birch_log', type: 17, position: canopyPos, boundingBox: 'block' }],
    [`${groundPos.x},${groundPos.y},${groundPos.z}`, { name: 'birch_log', type: 17, position: groundPos, boundingBox: 'block' }],
  ]);

  const gotoGoals = [];
  const dugCoords = [];
  const mockBot = {
    username: 'TestBot',
    health: 20,
    food: 20,
    entity: { position: new Vec3(-10, 70, 40) }, // Closer in XZ to canopyPos (dist ~6.7) than groundPos (dist ~36)
    game: { dimension: 'overworld' },
    registry: { blocksByName: { birch_log: { id: 17 } } },
    entities: {},
    inventory: { slots: new Array(46).fill(null), items: () => [] },
    blockAt: (p) => {
      if (!p) return null;
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      return blockMap.get(key) || { name: 'air', type: 0, position: p, boundingBox: 'empty' };
    },
    findBlocks: () =>
      Array.from(blockMap.values()).map((b) => b.position.clone()),
    lookAt: async () => {},
    clearControlStates: () => {},
    pathfinder: {
      setGoal: () => {},
      goto: async (goal) => {
        gotoGoals.push(goal);
        assert.ok(goal instanceof goals.GoalNear, 'moveWithinDigReach should use GoalNear instead of GoalLookAtBlock');
        if (Math.round(goal.y) === 75) {
          throw new Error('Took to long to decide path to goal!');
        }
        mockBot.entity.position = new Vec3(goal.x, goal.y, goal.z);
      },
    },
    dig: async (blk) => {
      dugCoords.push(`${blk.position.x},${blk.position.y},${blk.position.z}`);
      blockMap.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
    },
  };

  // First call: groundPos (dy=0) should be mined first even though canopyPos (dy=+5) is closer
  const firstRes = await registry.executeTool(
    'collect_blocks',
    { blockType: 'birch_log', count: 1, maxDistance: 48 },
    { bot: mockBot }
  );
  assert.equal(firstRes.ok, true);
  assert.deepEqual(dugCoords, ['10,70,10']);

  // Second call: only canopyPos remains; it fails and gets cached as unreachable
  const secondRes = await registry.executeTool(
    'collect_blocks',
    { blockType: 'birch_log', count: 1, maxDistance: 48 },
    { bot: mockBot }
  );
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.errorCode, 'NO_REACHABLE_BLOCKS');
  const attemptsAfterSecond = gotoGoals.length;

  // Third call immediately after: canopyPos is skipped without re-invoking pathfinder
  const thirdRes = await registry.executeTool(
    'collect_blocks',
    { blockType: 'birch_log', count: 1, maxDistance: 48 },
    { bot: mockBot }
  );
  assert.equal(thirdRes.ok, false);
  assert.equal(thirdRes.errorCode, 'NO_REACHABLE_BLOCKS');
  assert.equal(gotoGoals.length, attemptsAfterSecond);
});

test('mine_block clears obstructing block in front before digging target and refuses digging through protected walls', async () => {
  const cfg = buildConfig({ ALLOW_PLAYER_STRUCTURE_BREAKING: 'false' });
  const mem = new MemoryManager(':memory:');
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg, memoryManager: mem }));

  // Wall block at (2, 65, 0) directly in front of target ore at (3, 65, 0) from bot at (0, 64, 0)
  const frontPos = new Vec3(2, 65, 0);
  const targetPos = new Vec3(3, 65, 0);
  const blockMap = new Map([
    ['2,65,0', { name: 'dirt', type: 3, position: frontPos, boundingBox: 'block' }],
    ['3,65,0', { name: 'iron_ore', type: 15, position: targetPos, boundingBox: 'block' }],
  ]);

  const dugOrder = [];
  const mockBot = {
    username: 'TestBot',
    health: 20,
    food: 20,
    entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    registry: { blocksByName: { dirt: { id: 3 }, iron_ore: { id: 15 } } },
    entities: {},
    inventory: { slots: new Array(46).fill(null), items: () => [] },
    blockAt: (p) => {
      if (!p) return null;
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      return blockMap.get(key) || { name: 'air', type: 0, position: p, boundingBox: 'empty' };
    },
    lookAt: async () => {},
    clearControlStates: () => {},
    pathfinder: { setGoal: () => {}, goto: async () => {} },
    dig: async (blk) => {
      const k = `${blk.position.x},${blk.position.y},${blk.position.z}`;
      dugOrder.push(k);
      blockMap.delete(k);
    },
  };

  const res = await registry.executeTool('mine_block', { x: 3, y: 65, z: 0 }, { bot: mockBot });
  assert.equal(res.ok, true);
  assert.deepEqual(dugOrder, ['2,65,0', '3,65,0'], 'Must break front block before breaking target behind it');

  // Now put a protected chest/wall block at (2, 65, 0) in front of another target at (3, 65, 0)
  blockMap.set('2,65,0', { name: 'cobblestone', type: 4, position: frontPos, boundingBox: 'block' });
  blockMap.set('3,65,0', { name: 'iron_ore', type: 15, position: targetPos, boundingBox: 'block' });
  mem.addProtectedZone({ name: 'house', min: frontPos, max: frontPos, reason: 'player house' });

  const dugBeforeProtected = dugOrder.length;
  const blockedRes = await registry.executeTool('mine_block', { x: 3, y: 65, z: 0 }, { bot: mockBot });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.errorCode, 'DIG_FAILED');
  assert.equal(dugOrder.length, dugBeforeProtected, 'Must not dig through or break protected wall');
  mem.close();
});

test('equipBestToolForBlock never breaks wood or leaves with a sword and selects proper axe/pickaxe', async () => {
  const mkItem = (name, slot) => ({ name, type: mcData26.itemsByName[name].id, count: 1, slot });
  const sword = mkItem('iron_sword', 36);
  const pick = mkItem('stone_pickaxe', 9);
  const axe = mkItem('iron_axe', 10);

  const slots = new Array(46).fill(null);
  slots[36] = sword;
  slots[9] = pick;
  const invItems = [sword, pick];

  const actions = [];
  const bot = {
    heldItem: sword,
    entity: { effects: {} },
    game: { gameMode: 'survival' },
    getEquipmentDestSlot: () => 36,
    inventory: {
      slots,
      items: () => invItems,
      emptySlotCount: () => 34,
    },
    equip: async (item, dest) => {
      actions.push(`equip:${item.name}:${dest}`);
      bot.heldItem = item;
      slots[36] = item;
    },
    unequip: async (dest) => {
      actions.push(`unequip:${dest}`);
      bot.heldItem = null;
      slots[36] = null;
    },
  };

  const birchLog = new Block26(mcData26.blocksByName.birch_log.id, 0, 0);
  const oakLeaves = new Block26(mcData26.blocksByName.oak_leaves.id, 0, 0);
  const stone = new Block26(mcData26.blocksByName.stone.id, 0, 0);

  // 1. Holding sword + no axe -> unequips sword to bare hand for birch_log
  await equipBestToolForBlock(bot, birchLog, { requireHarvest: true });
  assert.equal(bot.heldItem, null);
  assert.deepEqual(actions, ['unequip:hand']);

  // 2. Holding sword -> unequips sword for oak_leaves as well
  bot.heldItem = sword;
  slots[36] = sword;
  await equipBestToolForBlock(bot, oakLeaves, { requireHarvest: true });
  assert.equal(bot.heldItem, null);

  // 3. Stone -> equips stone_pickaxe
  await equipBestToolForBlock(bot, stone, { requireHarvest: true });
  assert.equal(bot.heldItem.name, 'stone_pickaxe');

  // 4. Add iron_axe -> birch_log equips iron_axe instead of sword or pickaxe
  invItems.push(axe);
  slots[10] = axe;
  bot.heldItem = sword;
  slots[36] = sword;
  await equipBestToolForBlock(bot, birchLog, { requireHarvest: true });
  assert.equal(bot.heldItem.name, 'iron_axe');

  // 5. Stone with no pickaxe -> throws INSUFFICIENT_TOOL_TIER error
  const noPickBot = {
    ...bot,
    heldItem: sword,
    inventory: { slots: [sword], items: () => [sword], emptySlotCount: () => 35 },
  };
  await assert.rejects(
    () => equipBestToolForBlock(noPickBot, stone, { requireHarvest: true }),
    /harvestable tool/i
  );
});

test('craft_item clamps craftable iterations cleanly, eat_food guards full hunger, and SkillLoader loads all 19 skills with stem matching', async () => {
  const cfg = buildConfig();
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    ...createCraftingTools({ memoryManager: null }),
    ...createCombatTools({ config: cfg, memoryManager: null }),
  ]);

  const oakLogId = mcData26.itemsByName.oak_log.id;
  const oakPlanksId = mcData26.itemsByName.oak_planks.id;
  const invItems = [{ name: 'oak_log', type: oakLogId, count: 2, slot: 9 }];
  const craftCalls = [];

  const mockBot = {
    version: '26.1',
    food: 20,
    health: 20,
    entity: { position: new Vec3(0, 64, 0) },
    registry: mcData26,
    inventory: { slots: new Array(46).fill(null), items: () => invItems },
    recipesFor: () => [
      {
        result: { id: oakPlanksId, count: 4 },
        delta: [{ id: oakLogId, count: -1 }, { id: oakPlanksId, count: 4 }],
      },
    ],
    craft: async (_recipe, iterations) => {
      craftCalls.push(iterations);
      invItems[0].count -= iterations;
      invItems.push({ name: 'oak_planks', type: oakPlanksId, count: iterations * 4, slot: 10 });
    },
  };

  // Requested 64 planks when only 2 logs exist -> clamps to 2 iterations (8 planks) instead of throwing missing ingredient
  const craftRes = await registry.executeTool('craft_item', { itemName: 'oak_planks', count: 64 }, { bot: mockBot });
  assert.equal(craftRes.ok, true);
  assert.deepEqual(craftCalls, [2]);
  assert.equal(craftRes.craftedGain, 8);
  assert.equal(craftRes.partial, true);

  // Full hunger returns FOOD_FULL cleanly without calling consume()
  const eatRes = await registry.executeTool('eat_food', {}, { bot: mockBot });
  assert.equal(eatRes.ok, false);
  assert.equal(eatRes.errorCode, 'FOOD_FULL');

  // The planner's 1700-character allowance fits each skill and preserves matching.
  const loader = new SkillLoader(path.resolve(__dirname, '../skills'));
  const skills = loader.listSkills();
  assert.equal(skills.length, 19);
  for (const s of skills) {
    assert.ok(s.bodyLength <= 1700, `Skill ${s.id} bodyLength (${s.bodyLength}) exceeds 1700`);
  }
  const minedMatches = loader.getRelevantSkills('mining for diamonds', { maxSkills: 3, maxCharsPerSkill: 1700 });
  assert.ok(minedMatches.some((s) => s.id === 'mining-and-ores'));
  const storeMatches = loader.getRelevantSkills('storing armor inside chest', { maxSkills: 3, maxCharsPerSkill: 1700 });
  assert.ok(storeMatches.some((s) => s.id === 'storage-and-base-logistics'));
  const repairMatches = loader.getRelevantSkills('fix damaged house roof hole', { maxSkills: 3, maxCharsPerSkill: 1700 });
  assert.ok(repairMatches.some((s) => s.id === 'structure-repair'));
});

test('Veinminer pattern traversal finishes connected ore/tree veins first and excavate_pattern handles stairs/tunnels', async () => {
  // 1. Test findConnectedVein 3D layered BFS with diagonal connectivity and gap stopping
  const veinSet = new Set([
    '0,64,0',
    '1,65,0',   // diagonal neighbor (radius 1)
    '1,65,1',   // layer 2
    '10,64,10', // disconnected separate vein
  ]);
  const veinHits = findConnectedVein({
    origin: new Vec3(0, 64, 0),
    targetNames: new Set(['iron_ore']),
    getBlockName: (p) => (veinSet.has(`${p.x},${p.y},${p.z}`) ? 'iron_ore' : 'stone'),
    searchRadius: 1,
    maxChain: 16,
  });
  assert.deepEqual(
    veinHits.map((h) => `${h.pos.x},${h.pos.y},${h.pos.z}`),
    ['0,64,0', '1,65,0', '1,65,1'],
    'Must collect connected 3D vein in BFS layers without leaking to disconnected (10,64,10)'
  );

  // 2. Test StairsStrategy and FlatStrategy geometry
  const stairsLayers = [...tunnelLikeStrategyLayers({
    origin: new Vec3(0, 64, -1),
    heading: 'north',
    width: 1,
    height: 3,
    depthLimit: 3,
    stairsStep: -1,
  })];
  assert.equal(stairsLayers.length, 3);
  assert.equal(stairsLayers[0][0].y, 64);
  assert.equal(stairsLayers[1][0].y, 63);
  assert.equal(stairsLayers[2][0].y, 62);
  assert.equal(stairsLayers[2][0].z, -3);

  const flatLayers = [...flatStrategyLayers({
    origin: new Vec3(0, 64, 0),
    surface: 'up',
    maxChain: 9,
  })];
  assert.equal(flatLayers[0].length, 1);
  assert.equal(flatLayers[1].length, 8);

  // 3. Test collect_blocks completes connected vein A before jumping to closer-to-origin vein B,
  //    and excavate_pattern digs a safe staircase/tunnel stopping before hazards
  const cfg = buildConfig({ MAX_MINING_DURATION_MS: '10000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg, memoryManager: null }));

  const worldBlocks = new Map([
    ['0,64,2', { name: 'oak_log', type: 17, position: new Vec3(0, 64, 2), boundingBox: 'block' }],
    ['0,65,2', { name: 'oak_log', type: 17, position: new Vec3(0, 65, 2), boundingBox: 'block' }],
    ['0,66,2', { name: 'oak_log', type: 17, position: new Vec3(0, 66, 2), boundingBox: 'block' }],
    ['3,64,0', { name: 'oak_log', type: 17, position: new Vec3(3, 64, 0), boundingBox: 'block' }],
    ['3,65,0', { name: 'oak_log', type: 17, position: new Vec3(3, 65, 0), boundingBox: 'block' }],
  ]);

  const minedSeq = [];
  const mockBot = {
    username: 'VeinBot',
    health: 20,
    food: 20,
    entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    registry: { blocksByName: { oak_log: { id: 17 }, stone: { id: 1 } } },
    entities: {},
    inventory: { slots: new Array(46).fill(null), items: () => [] },
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (worldBlocks.has(k)) return worldBlocks.get(k);
      if (Math.floor(p.y) < 64) {
        return { name: 'stone', type: 1, position: p.floored(), boundingBox: 'block' };
      }
      return { name: 'air', type: 0, position: p.floored(), boundingBox: 'empty' };
    },
    findBlocks: () =>
      Array.from(worldBlocks.values())
        .map((b) => b.position.clone())
        .sort((a, b) => mockBot.entity.position.distanceTo(a) - mockBot.entity.position.distanceTo(b)),
    lookAt: async () => {},
    clearControlStates: () => {},
    pathfinder: {
      setGoal: () => {},
      goto: async (g) => {
        mockBot.entity.position = new Vec3(g.x, g.y, g.z);
      },
    },
    dig: async (blk) => {
      const k = `${blk.position.x},${blk.position.y},${blk.position.z}`;
      minedSeq.push(k);
      worldBlocks.delete(k);
    },
  };

  const res = await registry.executeTool(
    'collect_blocks',
    { blockType: 'oak_log', count: 3, maxDistance: 32 },
    { bot: mockBot }
  );
  assert.equal(res.ok, true);
  assert.deepEqual(
    minedSeq,
    ['0,64,2', '0,65,2', '0,66,2'],
    'Should finish all 3 logs of the first connected tree vein before jumping to the second tree'
  );

  // Test excavate_pattern stairs_down
  const stairBlocks = new Map();
  for (let z = -1; z >= -3; z--) {
    const floorY = 64 + z; // 63, 62, 61
    for (let y = floorY; y <= floorY + 2; y++) {
      stairBlocks.set(`0,${y},${z}`, { name: 'stone', type: 1, position: new Vec3(0, y, z), boundingBox: 'block' });
    }
  }
  const stairBot = {
    ...mockBot,
    entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
    blockAt: (p) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      const k = `${x},${y},${z}`;
      if (stairBlocks.has(k)) return stairBlocks.get(k);
      // Solid stone ground beneath each staircase step (y < 64 + z for z <= 0)
      const isGround = z <= 0 && y < 64 + z;
      return {
        name: isGround ? 'stone' : 'air',
        type: isGround ? 1 : 0,
        position: p.floored(),
        boundingBox: isGround ? 'block' : 'empty',
      };
    },
    dig: async (blk) => {
      stairBlocks.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
    },
    pathfinder: {
      setGoal: () => {},
      goto: async (g) => {
        stairBot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5);
      },
    },
  };

  const stairRes = await registry.executeTool(
    'excavate_pattern',
    { pattern: 'stairs_down', direction: 'north', depth: 3, width: 1, height: 3 },
    { bot: stairBot }
  );
  assert.equal(stairRes.ok, true);
  assert.equal(stairRes.stepsAdvanced, 3);
  assert.equal(stairRes.minedCount, 9);
  assert.equal(stairBot.entity.position.y, 61);
});

test('scan_structure detects damaged walls, partial roof, and doorway debris; edit_structure repairs house in batch', async () => {
  const cfg = buildConfig({
    TOOL_EXECUTION_TIMEOUT_MS: '5000',
    MAX_BUILD_BLOCKS: '400',
  });
  const mem = new MemoryManager(':memory:');
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    ...createPerceptionTools({ config: cfg, memoryManager: mem }),
    ...createBuildingTools({ config: cfg, memoryManager: mem }),
  ]);

  // Build a damaged 7x7 house (-165..-159, y=68..71, z=-58..-52):
  // intact front wall on z=-52 (corner logs + planks + oak_door), chest inside,
  // blown-out back/east/west walls, partial roof (back row only), doorway cobblestone, interior grass, plus a wild tree outside.
  const world = new Map();
  const setBlk = (x, y, z, name) => world.set(`${x},${y},${z}`, name);

  // Front wall z=-52 with door at x=-162 (y=68..69) and lintel (y=70..71)
  for (let y = 68; y <= 70; y++) {
    setBlk(-165, y, -52, y === 68 ? 'oak_log' : 'oak_planks');
    setBlk(-164, y, -52, 'oak_planks');
    setBlk(-163, y, -52, 'oak_planks');
    setBlk(-162, y, -52, y <= 69 ? 'oak_door' : 'oak_planks');
    setBlk(-161, y, -52, 'oak_planks');
    setBlk(-160, y, -52, 'oak_planks');
    setBlk(-159, y, -52, y === 68 ? 'oak_log' : 'oak_planks');
  }
  // West wall partial (missing middle)
  setBlk(-165, 68, -53, 'oak_planks');
  setBlk(-165, 68, -58, 'oak_log');
  setBlk(-165, 69, -58, 'oak_planks');
  // East wall partial
  setBlk(-159, 68, -53, 'oak_planks');
  setBlk(-159, 68, -58, 'oak_log');
  // Partial roof only on back row z=-58
  for (let x = -165; x <= -159; x++) {
    setBlk(x, 71, -58, 'oak_planks');
  }
  setBlk(-165, 71, -52, 'oak_planks');
  // Chest & torch inside
  setBlk(-163, 68, -57, 'chest');
  setBlk(-160, 69, -53, 'torch');
  // Stray debris: cobblestone right outside front door and grass_block inside room
  setBlk(-162, 68, -51, 'cobblestone');
  setBlk(-162, 68, -55, 'grass_block');
  // Wild distant tree trunk outside footprint (must be excluded from house bounds)
  setBlk(-174, 68, -52, 'oak_log');
  setBlk(-174, 69, -52, 'oak_log');
  setBlk(-174, 70, -52, 'oak_leaves');

  const invItems = [
    { name: 'oak_planks', count: 256, slot: 9 },
    { name: 'iron_pickaxe', count: 1, slot: 0 },
    { name: 'iron_shovel', count: 1, slot: 1 },
  ];

  const repairBot = {
    version: '26.1',
    username: 'DimpyKhurana',
    entity: { position: new Vec3(-162.5, 68, -49.5), eyeHeight: 1.62 },
    heldItem: invItems[0],
    inventory: {
      items: () => invItems.filter((i) => i.count > 0),
    },
    equip: async (item) => {
      repairBot.heldItem = item;
    },
    blockAt: (p) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      const k = `${x},${y},${z}`;
      let name = world.get(k);
      if (!name) {
        name = y <= 67 ? 'grass_block' : 'air';
      }
      return {
        name,
        displayName: name,
        position: new Vec3(x, y, z),
        boundingBox: name === 'air' || name === 'torch' ? 'empty' : 'block',
        diggable: true,
        hardness: 1,
        type: 1,
      };
    },
    dig: async (blk) => {
      world.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
    },
    placeBlock: async (refBlock, faceVector) => {
      const target = refBlock.position.plus(faceVector);
      const held = repairBot.heldItem;
      world.set(`${target.x},${target.y},${target.z}`, held.name);
      held.count -= 1;
    },
    pathfinder: {
      setGoal: () => {},
      goto: async (g) => {
        repairBot.entity.position = new Vec3(g.x + 0.5, 68, g.z + 0.5);
      },
    },
  };

  // 1. Scan damaged house automatically
  const beforeScan = await registry.executeTool('scan_structure', { searchRadius: 16 }, { bot: repairBot });
  assert.equal(beforeScan.ok, true);
  assert.deepEqual(beforeScan.bounds.min, { x: -165, y: 68, z: -58 });
  assert.deepEqual(beforeScan.bounds.max, { x: -159, y: 71, z: -52 });
  assert.equal(beforeScan.dominantPalette.primaryMaterial, 'oak_planks');
  assert.equal(beforeScan.damageReport.isIntact, false);
  assert.equal(beforeScan.damageReport.overallVerdict, 'DAMAGED_OR_INCOMPLETE');
  assert.ok(beforeScan.damageReport.totalMissingPerimeter > 15);
  assert.ok(beforeScan.damageReport.roofCoveragePct < 50);
  assert.ok(
    beforeScan.damageReport.interiorOrDoorwayDebris.some((d) => d.name === 'cobblestone' && d.z === -51),
    'Should flag doorway cobblestone obstruction'
  );
  assert.ok(
    beforeScan.damageReport.interiorOrDoorwayDebris.some((d) => d.name === 'grass_block' && d.z === -55),
    'Should flag interior grass debris'
  );

  // 2. Execute batch repair: clear debris, fill missing walls (preserving door/chest/logs), seal roof
  const editRes = await registry.executeTool(
    'edit_structure',
    {
      operations: [
        {
          op: 'clear',
          minX: -162,
          minY: 68,
          minZ: -51,
          maxX: -162,
          maxY: 69,
          maxZ: -51,
          onlyBlocks: ['cobblestone'],
        },
        {
          op: 'clear',
          minX: -164,
          minY: 68,
          minZ: -57,
          maxX: -160,
          maxY: 69,
          maxZ: -53,
          onlyBlocks: ['grass_block', 'dirt'],
        },
        {
          op: 'walls',
          block: 'oak_planks',
          minX: -165,
          minY: 68,
          minZ: -58,
          maxX: -159,
          maxY: 70,
          maxZ: -52,
        },
        {
          op: 'roof',
          block: 'oak_planks',
          minX: -165,
          minY: 71,
          minZ: -58,
          maxX: -159,
          maxY: 71,
          maxZ: -52,
        },
      ],
    },
    { bot: repairBot }
  );
  assert.equal(editRes.ok, true);
  assert.equal(editRes.clearedCount, 2);
  assert.ok(editRes.placedCount > 40);
  assert.equal(editRes.failedCount, 0);
  // Door, chest, and corner logs stay intact
  assert.equal(world.get('-162,68,-52'), 'oak_door');
  assert.equal(world.get('-162,69,-52'), 'oak_door');
  assert.equal(world.get('-163,68,-57'), 'chest');
  assert.equal(world.get('-165,68,-52'), 'oak_log');

  // 3. Re-scan confirms complete intact house
  const afterScan = await registry.executeTool(
    'scan_structure',
    { minX: -165, minY: 68, minZ: -58, maxX: -159, maxY: 71, maxZ: -52 },
    { bot: repairBot }
  );
  assert.equal(afterScan.ok, true);
  assert.equal(afterScan.damageReport.isIntact, true);
  assert.equal(afterScan.damageReport.totalMissingPerimeter, 0);
  assert.equal(afterScan.damageReport.roofCoveragePct, 100);
  assert.equal(afterScan.damageReport.debrisCount, 0);

  // 4. Verify 15x15 house scan starting at y=64 fits cleanly under ToolCaller truncation limit
  const bigRes = await registry.executeTool(
    'scan_structure',
    { minX: -165, minY: 64, minZ: -58, maxX: -151, maxY: 72, maxZ: -44, maxLayers: 10 },
    { bot: repairBot }
  );
  assert.equal(bigRes.ok, true);
  assert.ok(JSON.stringify(bigRes).length < 5500, `Expected compact 15x15 scan (<5500 chars), got ${JSON.stringify(bigRes).length}`);
  const encodedToolOut = ToolCaller.prototype._truncateToolOutput(bigRes);
  assert.equal(JSON.parse(encodedToolOut).truncated, undefined);

  // 5. Verify Planner routes "fix the house" into repair plan steps rather than building a brand-new house
  const repairPlan = Planner.prototype._heuristicDecompose('fix this damaged house');
  assert.ok(repairPlan.some((s) => s.title.includes('scan_structure')));
  assert.ok(repairPlan.some((s) => s.title.includes('edit_structure')));
});

test('explore_area travels 100-120 blocks in directional legs and re-searches for target resources', async () => {
  const cfg = buildConfig({ MAX_NAVIGATION_DISTANCE: '250', TOOL_EXECUTION_TIMEOUT_MS: '10000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMovementTools({ config: cfg, memoryManager: null }));

  const EventEmitter = require('events');
  const sprucePos = new Vec3(115, 64, 0);
  const listeners = new EventEmitter();

  const walkBot = {
    registry: {
      blocksByName: {
        spruce_log: { id: 42 },
      },
    },
    entity: { position: new Vec3(0, 64, 0) },
    on: (ev, fn) => listeners.on(ev, fn),
    removeListener: (ev, fn) => listeners.removeListener(ev, fn),
    setControlState: () => {},
    blockAt: (p) => ({
      name: p.equals(sprucePos) ? 'spruce_log' : 'air',
      position: p.floored(),
    }),
    findBlocks: ({ maxDistance }) => {
      const d = walkBot.entity.position.distanceTo(sprucePos);
      return d <= maxDistance ? [sprucePos] : [];
    },
    pathfinder: {
      isMoving: () => false,
      setGoal: (goal) => {
        if (!goal) return;
        walkBot.entity.position = new Vec3(goal.x, walkBot.entity.position.y, goal.z);
        setImmediate(() => listeners.emit('goal_reached'));
      },
    },
  };

  // 1. Directional 110-block hike searching for spruce_log
  const res = await registry.executeTool(
    'explore_area',
    { direction: 'east', distance: 110, targetBlock: 'spruce_log', searchRadius: 48 },
    { bot: walkBot }
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.direction, 'east');
  assert.equal(res.foundTarget, true);
  assert.equal(res.targetBlock, 'spruce_log');
  assert.equal(res.nearestMatch.x, 115);
  assert.ok(res.legsCompleted >= 2, `Expected >=2 legs to reach spruce_log 115 blocks away, got ${res.legsCompleted}`);
  assert.ok(res.distanceTraveled >= 70);

  // 2. Full 110-block directional walk without targetBlock
  walkBot.entity.position = new Vec3(0, 64, 0);
  const hikeRes = await registry.executeTool(
    'explore_area',
    { direction: 'north', distance: 110 },
    { bot: walkBot }
  );
  assert.equal(hikeRes.ok, true);
  assert.equal(hikeRes.legsCompleted, 4); // 35 + 35 + 35 + 5 = 110
  assert.ok(hikeRes.distanceTraveled >= 109 && hikeRes.distanceTraveled <= 111);
});

test('explore_area avoids walking back in circles and return_to_base returns across >250 blocks to chosen fit_base', async () => {
  const cfg = buildConfig({ MAX_NAVIGATION_DISTANCE: '250', TOOL_EXECUTION_TIMEOUT_MS: '10000' });
  const mem = new MemoryManager(':memory:');
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    ...createMovementTools({ config: cfg, memoryManager: mem }),
    ...createBuildingTools({ config: cfg, memoryManager: mem }),
  ]);

  const EventEmitter = require('events');
  const listeners = new EventEmitter();
  const bot = {
    registry: { blocksByName: {} },
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 65, 0) },
    on: (ev, fn) => listeners.on(ev, fn),
    removeListener: (ev, fn) => listeners.removeListener(ev, fn),
    setControlState: () => {},
    blockAt: (p) => {
      const y = Math.floor(p.y);
      const isGround = y <= 64;
      return {
        name: isGround ? 'grass_block' : 'air',
        position: p.floored(),
        boundingBox: isGround ? 'block' : 'empty',
      };
    },
    pathfinder: {
      isMoving: () => false,
      setGoal: (goal) => {
        if (!goal) return;
        bot.entity.position = new Vec3(goal.x, goal.y ?? bot.entity.position.y, goal.z);
        setImmediate(() => listeners.emit('goal_reached'));
      },
    },
  };

  // 1. Choose a flat base site -> saved as fit_base & base
  const siteRes = await registry.executeTool(
    'find_flat_build_site',
    { width: 8, length: 8, radius: 12 },
    { bot }
  );
  assert.equal(siteRes.ok, true);
  assert.ok(mem.getLocation('fit_base'));
  assert.ok(mem.getBaseLocation());
  const chosenBase = mem.getBaseLocation();

  // 2. Explore WEST 110 blocks, then WEST again 110 blocks, then try EAST (straight back the way we came!)
  const leg1 = await registry.executeTool('explore_area', { direction: 'west', distance: 110 }, { bot });
  assert.equal(leg1.ok, true);
  assert.equal(leg1.direction, 'west');

  const leg2 = await registry.executeTool('explore_area', { direction: 'west', distance: 180 }, { bot });
  assert.equal(leg2.ok, true);
  assert.equal(leg2.direction, 'west');

  // Now ~290 blocks west of base: requesting EAST (backtracking 180 deg) must redirect to a fresh unexplored direction
  const leg3 = await registry.executeTool('explore_area', { direction: 'east', distance: 110 }, { bot });
  assert.equal(leg3.ok, true);
  assert.equal(leg3.redirectedFromDirection, 'east');
  assert.notEqual(leg3.direction, 'east');

  // Also calling random must NOT reverse leg3 or head east back over the searched trail
  const leg4 = await registry.executeTool('explore_area', { direction: 'random', distance: 110 }, { bot });
  assert.equal(leg4.ok, true);
  const opposites = { north: 'south', south: 'north', east: 'west', west: 'east', northeast: 'southwest', southwest: 'northeast', northwest: 'southeast', southeast: 'northwest' };
  assert.notEqual(leg4.direction, opposites[leg3.direction], 'random must not reverse previous exploration leg');
  assert.notEqual(leg4.direction, 'east', 'random must not head back east toward searched trail');
  const prevDistFromBase = Math.hypot(bot.entity.position.x - chosenBase.x, bot.entity.position.z - chosenBase.z);
  assert.ok(prevDistFromBase > 250, `Expected bot >250 blocks from base before return, got ${prevDistFromBase.toFixed(1)}`);

  // 3. return_to_base navigates across >250 blocks back to the chosen fit base in safe legs
  const homeRes = await registry.executeTool('return_to_base', {}, { bot });
  assert.equal(homeRes.ok, true, JSON.stringify(homeRes));
  assert.ok(homeRes.legsCompleted >= 5, `Expected multi-leg return for >250 blocks, got ${homeRes.legsCompleted}`);
  assert.ok(homeRes.distanceRemaining <= 3, `Expected arrival at base, remaining=${homeRes.distanceRemaining}`);
});

test('collect_blocks clears >3 obstructing deepslate blocks and harvests blocking target diamond ores without skipping', async () => {
  const cfg = buildConfig({ ALLOW_BLOCK_BREAKING: 'true', MAX_MINING_DURATION_MS: '15000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg, memoryManager: null, logger: { warn: () => {}, info: () => {} } }));

  const keyOf = (x, y, z) => `${x},${y},${z}`;
  const blocks = new Map();
  const put = (x, y, z, name, type, diggable = true) => {
    blocks.set(keyOf(x, y, z), {
      name,
      type,
      boundingBox: 'block',
      diggable,
      position: new Vec3(x, y, z),
    });
  };

  // Bot eyes at (0, 1.62, 0), deep diamond target at (4, 1, 0), front diamond at (3, 1, 0),
  // obstructed by 4 deepslate blocks along the line of sight!
  const deepslateChain = [
    new Vec3(1, 1, 0),
    new Vec3(2, 1, 0),
    new Vec3(2, 2, 0),
    new Vec3(3, 2, 0),
  ];
  for (const p of deepslateChain) put(p.x, p.y, p.z, 'deepslate', 1);
  put(3, 1, 0, 'deepslate_diamond_ore', 56);
  put(4, 1, 0, 'deepslate_diamond_ore', 56);

  const dug = [];
  const diamonds = [];
  const mockBot = {
    entity: { position: new Vec3(0, 0, 0), eyeHeight: 1.62 },
    health: 20,
    food: 20,
    entities: {},
    inventory: {
      slots: new Array(46).fill(null),
      items: () => (diamonds.length > 0 ? [{ name: 'diamond', count: diamonds.length, slot: 9 }] : []),
    },
    registry: {
      blocksByName: {
        diamond_ore: { id: 55 },
        deepslate_diamond_ore: { id: 56 },
        deepslate: { id: 1 },
      },
    },
    world: {
      raycast: (_eye, _dir, _maxDist) => {
        const ordered = [...deepslateChain, new Vec3(3, 1, 0), new Vec3(4, 1, 0)];
        for (const p of ordered) {
          const blk = blocks.get(keyOf(p.x, p.y, p.z));
          if (blk) return blk;
        }
        return null;
      },
    },
    blockAt: (p) => blocks.get(keyOf(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) || {
      name: 'air',
      type: 0,
      boundingBox: 'empty',
      position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
    },
    findBlocks: () => [new Vec3(4, 1, 0), new Vec3(3, 1, 0)],
    pathfinder: { goto: async () => {}, setGoal: () => {} },
    clearControlStates: () => {},
    setControlState: () => {},
    lookAt: async () => {},
    tool: { equipForBlock: async () => {} },
    dig: async (blk) => {
      dug.push(blk.name);
      if (blk.name === 'deepslate_diamond_ore') {
        diamonds.push(1);
      }
      blocks.delete(keyOf(blk.position.x, blk.position.y, blk.position.z));
    },
  };

  const res = await registry.executeTool(
    'collect_blocks',
    { blockType: 'diamond_ore', count: 2, maxDistance: 24 },
    { bot: mockBot }
  );

  assert.equal(res.ok, true);
  assert.equal(res.minedCount, 2);
  assert.equal(diamonds.length, 2);
  assert.ok(dug.filter((n) => n === 'deepslate').length >= 4);
});

test('ToolRegistry cancels abortSignal and stops digging on timeout; collect_blocks recovers from transient Digging aborted', async () => {
  const cfg = buildConfig({ TOOL_EXECUTION_TIMEOUT_MS: '80', ALLOW_BLOCK_BREAKING: 'true', MAX_MINING_DURATION_MS: '15000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg, memoryManager: null, logger: { warn: () => {}, info: () => {} } }));

  let innerAborted = false;
  let stopDiggingCalled = false;
  registry.register({
    name: 'hang_dig_tool',
    category: 'mining',
    timeoutMs: 60,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_args, { abortSignal }) {
      await new Promise((resolve) => {
        abortSignal.addEventListener(
          'abort',
          () => {
            innerAborted = true;
            resolve();
          },
          { once: true }
        );
      });
      return { ok: true };
    },
  });

  const dummyBot = {
    entity: { position: new Vec3(0, 0, 0), eyeHeight: 1.62 },
    stopDigging: () => {
      stopDiggingCalled = true;
    },
    pathfinder: { setGoal: () => {} },
    clearControlStates: () => {},
  };

  const timeoutRes = await registry.executeTool('hang_dig_tool', {}, { bot: dummyBot });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.errorCode, 'TOOL_TIMEOUT');
  assert.equal(innerAborted, true);
  assert.equal(stopDiggingCalled, true);

  // Verify collect_blocks retries transient "Digging aborted" once without skipping the diamond ore
  let digCalls = 0;
  let broken = false;
  const retryBot = {
    entity: { position: new Vec3(0, 0, 0), eyeHeight: 1.62 },
    health: 20,
    food: 20,
    entities: {},
    targetDigBlock: { name: 'stone' },
    stopDigging: () => {
      retryBot.targetDigBlock = null;
    },
    inventory: {
      slots: new Array(46).fill(null),
      items: () => (broken ? [{ name: 'diamond', count: 1, slot: 9 }] : []),
    },
    registry: { blocksByName: { diamond_ore: { id: 55 }, deepslate_diamond_ore: { id: 56 } } },
    blockAt: (p) =>
      Math.floor(p.x) === 1 && Math.floor(p.y) === 1 && Math.floor(p.z) === 0 && !broken
        ? { name: 'deepslate_diamond_ore', type: 56, boundingBox: 'block', diggable: true, position: new Vec3(1, 1, 0) }
        : { name: 'air', type: 0, boundingBox: 'empty', position: p },
    findBlocks: () => (broken ? [] : [new Vec3(1, 1, 0)]),
    pathfinder: { goto: async () => {}, setGoal: () => {} },
    clearControlStates: () => {},
    lookAt: async () => {},
    tool: { equipForBlock: async () => {} },
    dig: async () => {
      digCalls += 1;
      if (digCalls === 1) throw new Error('Digging aborted');
      broken = true;
    },
  };

  const mineRes = await registry.executeTool(
    'collect_blocks',
    { blockType: 'diamond_ore', count: 1, maxDistance: 16 },
    { bot: retryBot }
  );
  assert.equal(mineRes.ok, true);
  assert.equal(mineRes.minedCount, 1);
  assert.equal(digCalls, 2);
});

test('ToolRegistry returns promptly when a parent task is paused', async () => {
  const registry = new ToolRegistry({ config: buildConfig() });
  let stopped = false;
  registry.register({
    name: 'waiting_tool', category: 'movement', requiresBot: false,
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => {}),
  });
  const controller = new AbortController();
  const pending = registry.executeTool('waiting_tool', {}, {
    abortSignal: controller.signal,
    bot: { pathfinder: { setGoal() {} }, clearControlStates() {}, stopDigging() { stopped = true; } },
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.errorCode, 'CANCELLED');
  assert.equal(stopped, true);
});

test('collect_blocks quarantines whole unreachable cluster on path timeout and avoids looping all blocks', async () => {
  const cfg = buildConfig({ MAX_MINING_DURATION_MS: '30000' });
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createMiningTools({ config: cfg }));

  // 8 connected spruce_log blocks in an unreachable bunker (-16, 75, 18) plus 1 reachable tree at (10, 64, 10)
  const blocks = new Map();
  for (let x = -18; x <= -16; x++) {
    for (let y = 74; y <= 75; y++) {
      for (let z = 17; z <= 18; z++) {
        const p = new Vec3(x, y, z);
        blocks.set(`${x},${y},${z}`, { name: 'spruce_log', type: 17, boundingBox: 'block', diggable: true, position: p });
      }
    }
  }
  const goodPos = new Vec3(10, 64, 10);
  blocks.set('10,64,10', { name: 'spruce_log', type: 17, boundingBox: 'block', diggable: true, position: goodPos });

  let pathAttemptsOnBadCluster = 0;
  const mockBot = {
    username: 'TestBot',
    health: 20,
    food: 20,
    entity: { position: new Vec3(-12, 64, 12) }, // Closer to unreachable bunker (-16,74,17) than goodPos (10,64,10)
    game: { dimension: 'overworld' },
    registry: { blocksByName: { spruce_log: { id: 17 } } },
    entities: {},
    inventory: { slots: new Array(46).fill(null), items: () => [] },
    blockAt: (p) => {
      if (!p) return null;
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      return blocks.get(key) || { name: 'air', type: 0, position: p, boundingBox: 'empty' };
    },
    findBlocks: () => Array.from(blocks.values()).map((b) => b.position.clone()),
    lookAt: async () => {},
    clearControlStates: () => {},
    pathfinder: {
      setGoal: () => {},
      goto: async (goal) => {
        if (Math.round(goal.x) < 0) {
          pathAttemptsOnBadCluster += 1;
          throw new Error('Took to long to decide path to goal!');
        }
        mockBot.entity.position = new Vec3(goal.x, goal.y, goal.z);
      },
    },
    dig: async (blk) => {
      blocks.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
    },
  };

  const res = await registry.executeTool(
    'collect_blocks',
    { blockType: 'spruce_log', count: 5, maxDistance: 48 },
    { bot: mockBot }
  );

  // Should fail at most ONCE on the unreachable 12-block cluster before quarantining it and mining goodPos!
  assert.equal(pathAttemptsOnBadCluster, 1);
  assert.equal(res.ok, true);
  assert.equal(res.minedCount, 1);
});

test('smelt_item places inventory furnace if distant furnace is unreachable, place_block steps out of hitbox, and eat_food restores low hunger in one call', async () => {
  const { createBuildingTools } = require('../src/tools/building');
  const cfg = buildConfig();
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany([
    ...createCraftingTools({ memoryManager: null }),
    ...createCombatTools({ config: cfg, memoryManager: null }),
    ...createBuildingTools({ config: cfg, memoryManager: null }),
  ]);

  // 1. smelt_item falls back to placing inventory furnace when distant furnace throws path timeout
  const furnaceId = mcData26.blocksByName.furnace.id;
  const rawIronId = mcData26.itemsByName.raw_iron.id;
  const coalId = mcData26.itemsByName.coal.id;
  const ironIngotId = mcData26.itemsByName.iron_ingot.id;
  const placedBlocks = new Map();
  placedBlocks.set('-20,64,-20', { name: 'furnace', type: furnaceId, boundingBox: 'block', position: new Vec3(-20, 64, -20) });

  const inv = [
    { name: 'furnace', type: furnaceId, count: 1, slot: 9 },
    { name: 'raw_iron', type: rawIronId, count: 1, slot: 10 },
    { name: 'coal', type: coalId, count: 1, slot: 11 },
  ];
  let furnaceOpenedAt = null;
  let furnaceStep = 0;

  const smeltBot = {
    version: '26.1',
    health: 20,
    food: 14,
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: 'overworld' },
    registry: mcData26,
    inventory: { slots: new Array(46).fill(null), items: () => inv },
    findBlocks: () => [new Vec3(-20, 64, -20)],
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (placedBlocks.has(k)) return placedBlocks.get(k);
      if (Math.floor(p.y) <= 63) return { name: 'stone', type: 1, boundingBox: 'block', position: p.floored() };
      return { name: 'air', type: 0, boundingBox: 'empty', position: p.floored() };
    },
    pathfinder: {
      setGoal: () => {},
      goto: async (goal) => {
        if (Math.round(goal.x) === -20) throw new Error('Took to long to decide path to goal!');
        smeltBot.entity.position = new Vec3(goal.x, goal.y, goal.z);
      },
    },
    equip: async () => {},
    lookAt: async () => {},
    placeBlock: async (ref, face) => {
      const target = ref.position.plus(face);
      const itemName = placedBlocks.size === 1 ? 'furnace' : 'oak_planks';
      placedBlocks.set(`${target.x},${target.y},${target.z}`, {
        name: itemName,
        type: furnaceId,
        boundingBox: 'block',
        position: target,
      });
    },
    openFurnace: async (blk) => {
      furnaceOpenedAt = blk.position;
      return {
        putFuel: async () => {},
        putInput: async () => {},
        outputItem: () => (furnaceStep++ >= 0 ? { name: 'iron_ingot', type: ironIngotId, count: 1 } : null),
        takeOutput: async () => {
          inv.push({ name: 'iron_ingot', type: ironIngotId, count: 1, slot: 12 });
          return { name: 'iron_ingot', count: 1 };
        },
        close: () => {},
      };
    },
  };

  const smeltRes = await registry.executeTool('smelt_item', { outputItem: 'iron_ingot', count: 1 }, { bot: smeltBot });
  assert.equal(smeltRes.ok, true);
  assert.ok(furnaceOpenedAt);
  assert.notEqual(furnaceOpenedAt.x, -20);

  // 2. place_block steps aside when target overlaps bot's own hitbox
  inv.push({ name: 'oak_planks', type: mcData26.itemsByName.oak_planks.id, count: 4, slot: 13 });
  smeltBot.entity.position = new Vec3(5, 64, 5);
  const placeRes = await registry.executeTool(
    'place_block',
    { blockType: 'oak_planks', x: 5, y: 64, z: 5 },
    { bot: smeltBot }
  );
  assert.equal(placeRes.ok, true);
  assert.equal(placeRes.placedBlock, 'oak_planks');

  // 3. eat_food eats multiple low-saturation items in one call up to >= 18 food
  inv.push({ name: 'potato', type: mcData26.itemsByName.potato.id, count: 6, slot: 14 });
  smeltBot.consume = async () => {
    smeltBot.food = Math.min(20, smeltBot.food + 1);
  };
  const eatRes = await registry.executeTool('eat_food', { foodName: 'potato' }, { bot: smeltBot });
  assert.equal(eatRes.ok, true);
  assert.equal(eatRes.itemsEaten.length, 4);
  assert.equal(smeltBot.food, 18);
});
