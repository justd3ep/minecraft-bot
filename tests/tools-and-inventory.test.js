'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolRegistry } = require('../src/tools/registry');
const { summarizeInventory, countItem, getEquippedSlots, createInventoryTools } = require('../src/tools/inventory');
const { createStorageTools } = require('../src/tools/storage');
const { equipBestWeaponAndShield, createCombatTools } = require('../src/tools/combat');
const { buildCompactPromptState, findBestFoodInInventory } = require('../src/bot/events');
const { checkDropPermission, checkCombatPermission, isPlayerAuthorized } = require('../src/utils/safety');
const { buildConfig } = require('../src/utils/config');
const { stopPathfinder } = require('../src/bot/plugins');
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

test('eat_food and findBestFoodInInventory reject rotten_flesh and prefer cooked food over raw meat', async () => {
  const cfg = buildConfig();
  const registry = new ToolRegistry({ config: cfg });
  registry.registerMany(createCombatTools({ config: cfg, memoryManager: null }));

  const rotten = { name: 'rotten_flesh', count: 5, slot: 9 };
  const rawBeef = { name: 'beef', count: 2, slot: 10 };
  const cookedBeef = { name: 'cooked_beef', count: 2, slot: 11 };

  let ateItem = null;
  const mockBot = {
    health: 12,
    food: 10,
    entity: { position: new Vec3(0, 64, 0) },
    registry: {
      foodsByName: {
        rotten_flesh: { foodPoints: 4 },
        beef: { foodPoints: 3 },
        cooked_beef: { foodPoints: 8 },
      },
    },
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [rotten, rawBeef, cookedBeef],
    },
    equip: async (it) => {
      ateItem = it.name;
    },
    consume: async () => {},
  };

  assert.equal(findBestFoodInInventory(mockBot).name, 'cooked_beef');

  const rottenRes = await registry.executeTool('eat_food', { foodName: 'rotten_flesh' }, { bot: mockBot });
  assert.equal(rottenRes.ok, false);
  assert.equal(rottenRes.errorCode, 'UNSAFE_FOOD');

  // Calling eat_food with raw beef when cooked_beef is available automatically switches to cooked_beef
  const beefRes = await registry.executeTool('eat_food', { foodName: 'beef' }, { bot: mockBot });
  assert.equal(beefRes.ok, true);
  assert.equal(ateItem, 'cooked_beef');
});
