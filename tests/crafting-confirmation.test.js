'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const data = require('minecraft-data')('1.21.4');
const Item = require('prismarine-item')(data);
const { Recipe } = require('prismarine-recipe')(data);
const { craftConfirmed } = require('../src/bot/crafting');
const { createCraftingTools } = require('../src/tools/crafting');
const { ToolCaller } = require('../src/ai/tool-caller');

// Run Mineflayer's installed crafting plugin against a small authoritative
// inventory server. Its predicted slot zero is deliberately untrusted.
function craftServer(name, { missingResult = false, respond = true, oldIngredient = false, rejectFirstTable = false } = {}) {
  const bot = Object.assign(new EventEmitter(), { registry: data });
  const recipe = Recipe.find(data.itemsByName[name].id, null)[0];
  const counts = new Map(recipe.delta.filter(d => d.count < 0).map(d => [d.id, -d.count * 3]));
  const sources = [...counts.keys()];
  const sourceSlots = new Map(sources.map((id, n) => [10 + n, new Item(id, counts.get(id))]));
  const grid = new Map();
  if (oldIngredient) grid.set(4, sources[0]);
  let recovered = 0;
  let pickups = 0;
  let tableOpens = 0;
  const packets = [];
  const window = {
    id: recipe.requiresTable ? 1 : 0,
    type: recipe.requiresTable ? 'minecraft:crafting' : 'minecraft:inventory',
    slots: new Array(46).fill(null), selectedItem: null, inventoryStart: 10, inventoryEnd: 46,
    findInventoryItem(id) {
      for (const [slot, item] of sourceSlots) if (item.type === id && item.count > 0) return { ...item, slot };
      return null;
    },
    updateSlot(slot, item) { this.slots[slot] = item; },
  };
  bot.inventory = { ...window, slots: new Array(46).fill(null), id: 0, type: 'minecraft:inventory', items: () => [...counts].filter(([, n]) => n > 0).map(([id, n]) => new Item(id, n)) };
  if (!recipe.requiresTable) bot.inventory = Object.assign(window, { items: bot.inventory.items });
  bot.supportFeature = feature => feature === 'stateIdUsed';
  bot._client = { write(packet, args) {
    packets.push({ packet, args });
    if (!respond) return;
    queueMicrotask(() => {
      const target = args.windowId === window.id ? window : bot.inventory;
      if (target === window) {
        const width = recipe.requiresTable ? 3 : 2;
        const expected = recipe.inShape
          ? recipe.inShape.flatMap((row,y) => row.flatMap((material,x) => material.id < 0 ? [] : [[1 + x + width * y, material.id]]))
          : null;
        const matchesRecipe = expected
          ? grid.size === expected.length && expected.every(([slot,id]) => grid.get(slot) === id)
          : grid.size === recipe.ingredients.length;
        const rejected = missingResult || (rejectFirstTable && tableOpens === 1);
        target.slots[0] = !rejected && matchesRecipe ? new Item(recipe.result.id, recipe.result.count) : null;
        for (let slot = 1; slot <= width * width; slot++) target.slots[slot] = grid.has(slot) ? new Item(grid.get(slot), 1) : null;
      }
      bot.emit(`setWindowItems:${args.windowId}`);
    });
  } };
  bot.activateBlock = () => queueMicrotask(() => { tableOpens++; bot.currentWindow = window; bot.emit('windowOpen', window); });
  bot.closeWindow = async () => {
    bot.currentWindow = null;
    if (rejectFirstTable && tableOpens === 1) {
      for (const id of grid.values()) {
        const stack = [...sourceSlots.values()].find(item => item.type === id);
        stack.count++;
        counts.set(id, (counts.get(id) || 0) + 1);
      }
      grid.clear();
      window.slots.fill(null);
    }
  };
  bot._syncWindow = async () => {}; // Installed versions may also sync on close.
  bot.clickWindow = async (slot, button, mode) => {
    if (mode === 1) {
      const id = grid.get(slot);
      assert.ok(grid.has(slot), 'only transfer occupied ingredient slots');
      grid.delete(slot);
      const stack = [...sourceSlots.values()].find(item => item.type === id);
      if (stack) stack.count++;
      else sourceSlots.set(10, new Item(id, 1));
      counts.set(id, (counts.get(id) || 0) + 1);
      recovered++;
      return;
    }
    if (slot >= 10) {
      const held = window.selectedItem;
      window.selectedItem = sourceSlots.get(slot);
      sourceSlots.delete(slot);
      const { type, count } = window.selectedItem;
      counts.set(type, counts.get(type) - count);
      if (held) { sourceSlots.set(slot, held); counts.set(held.type, (counts.get(held.type) || 0) + held.count); }
    } else {
      assert.equal(button, 1);
      assert.ok(window.selectedItem?.count > 0);
      grid.set(slot, window.selectedItem.type);
      if (--window.selectedItem.count === 0) window.selectedItem = null;
    }
  };
  bot.putSelectedItemRange = async () => {
    if (window.selectedItem) {
      const { type, count } = window.selectedItem;
      counts.set(type, (counts.get(type) || 0) + count);
      const matching = [...sourceSlots].find(([, item]) => item.type === type);
      if (matching) matching[1].count += count;
      else {
        let slot = 10;
        while (sourceSlots.has(slot)) slot++;
        sourceSlots.set(slot, window.selectedItem);
      }
      window.selectedItem = null;
    }
  };
  bot.putAway = async slot => {
    assert.equal(slot, 0);
    assert.ok(packets.length, 'authoritative refresh precedes pickup');
    assert.ok(!missingResult, 'unconfirmed output must never be picked up');
    pickups++;
    counts.set(recipe.result.id, (counts.get(recipe.result.id) || 0) + recipe.result.count);
    grid.clear();
    window.slots[0] = null;
  };
  require('mineflayer/lib/plugins/craft')(bot);
  bot.inventory.count = id => counts.get(id) || 0;
  return { bot, recipe, window, packets, counts, pickups: () => pickups, recovered: () => recovered, tableOpens: () => tableOpens,
    table: recipe.requiresTable ? {} : null };
}

for (const name of ['oak_planks', 'stick', 'wooden_pickaxe']) {
  test(`server-confirmed ${name} works with the actual Mineflayer craft plugin`, async () => {
    const f = craftServer(name);
    const putAway = f.bot.putAway;
    await craftConfirmed(f.bot, f.recipe, 2, f.table);
    assert.equal(f.pickups(), 2);
    assert.equal(f.counts.get(f.recipe.result.id), f.recipe.result.count * 2);
    assert.equal(f.bot.putAway, putAway);
    assert.equal(f.bot.currentWindow || null, null);
    assert.equal(f.bot.eventNames().filter(n => String(n).startsWith('setWindowItems:')).length, 0);
    assert.ok(f.packets.every(p => p.args.stateId === -1 && p.args.slot === -999 && p.args.changedSlots.length === 0));
  });
}

test('missing authoritative output stops optimistic pickup and preserves its typed failure', async () => {
  const f = craftServer('wooden_pickaxe', { missingResult: true });
  const putAway = f.bot.putAway;
  await assert.rejects(craftConfirmed(f.bot, f.recipe, 1, f.table), { code: 'CRAFT_RESULT_UNVERIFIED' });
  assert.equal(f.pickups(), 0);
  assert.equal(f.bot.putAway, putAway);
  assert.equal(f.bot.currentWindow, null);
});

test('stick crafting restores leftovers from an earlier attempt and accepts the plural command', async () => {
  const f = craftServer('stick', { oldIngredient: true });
  const tool = createCraftingTools({}).find(t => t.name === 'craft_item');
  const result = await tool.execute({ itemName: 'sticks', count: 8 }, { bot: f.bot });
  assert.equal(f.recovered(), 1);
  assert.equal(result.ok, true);
  assert.equal(result.craftedItem, 'stick');
  assert.equal(result.craftedGain, 8);
});

test('a rejected 2×2 result restores both ingredients without picking up predicted sticks', async () => {
  const f = craftServer('stick', { missingResult: true });
  const ingredient = f.recipe.delta.find(part => part.count < 0).id;
  const startingCount = f.counts.get(ingredient);
  await assert.rejects(craftConfirmed(f.bot, f.recipe, 1, null), { code: 'CRAFT_RESULT_UNVERIFIED', gridRecovered: true });
  assert.equal(f.recovered(), 2);
  assert.equal(f.counts.get(ingredient), startingCount);
  assert.equal(f.pickups(), 0);
});

test('a recovered inventory rejection tries the nearby table once with the restored ingredients', async () => {
  const f = craftServer('stick', { missingResult: true });
  const originalCraft = f.bot.craft;
  const table = { name: 'crafting_table' };
  const ingredient = f.recipe.delta.find(part => part.count < 0).id;
  const startingCount = f.counts.get(ingredient);
  let tableAttempts = 0;
  f.bot.findBlock = () => table;
  f.bot.craft = async (recipe, iterations, station) => {
    if (!station) return originalCraft(recipe, iterations);
    assert.equal(station, table);
    assert.equal(f.counts.get(ingredient), startingCount);
    tableAttempts++;
    f.counts.set(ingredient, startingCount - iterations * 2);
    f.counts.set(recipe.result.id, recipe.result.count * iterations);
  };
  const tool = createCraftingTools({}).find(t => t.name === 'craft_item');
  const result = await tool.execute({ itemName: 'stick', count: 8 }, { bot: f.bot });
  assert.equal(tableAttempts, 1);
  assert.equal(result.ok, true);
  assert.equal(result.usedCraftingTable, true);
  assert.equal(result.craftedGain, 8);
});

test('a transient table rejection reopens the table once and only collects one verified stone axe', async () => {
  const f = craftServer('stone_axe', { rejectFirstTable: true });
  const table = { name: 'crafting_table', position: new Vec3(1, 64, 0) };
  f.bot.entity = { position: new Vec3(0, 64, 0) };
  f.bot.findBlocks = () => [table.position];
  f.bot.blockAt = () => table;
  const tool = createCraftingTools({}).find(t => t.name === 'craft_item');
  const result = await tool.execute({ itemName: 'stone_axe' }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.equal(result.craftedGain, 1);
  assert.equal(f.tableOpens(), 2);
  assert.equal(f.pickups(), 1);
  for (const ingredient of f.recipe.delta.filter(part => part.count < 0)) {
    assert.equal(f.counts.get(ingredient.id), -2 * ingredient.count);
  }
});

test('an unresolved crafting rejection stops further tool calls and model requests in the task', async () => {
  const executed = [];
  let requests = 0;
  const toolCalls = [
    { id: 'craft', name: 'craft_item', arguments: { itemName: 'stick', count: 8 } },
    { id: 'retry', name: 'craft_item', arguments: { itemName: 'stick', count: 4 } },
    { id: 'inspect', name: 'get_inventory', arguments: {} },
  ];
  const caller = new ToolCaller({
    registry: {
      toOpenAITools: () => [],
      async executeTool(name) {
        executed.push(name);
        return { ok: false, errorCode: 'CRAFT_RESULT_UNVERIFIED', error: 'Result missing after recovery.' };
      },
    },
    config: { ai: { maxRequestsPerTask: 3 } },
    openrouter: {
      async chatCompletion() {
        requests++;
        return { content: '', toolCalls, rawAssistantMessage: { role: 'assistant', content: '', tool_calls: toolCalls } };
      },
    },
  });
  const result = await caller.runCycle({
    systemPrompt: 'Craft the requested sticks.',
    messages: [{ role: 'user', content: 'Craft 8 sticks.' }],
    toolContext: { task: { instruction: 'Craft 8 sticks.', progress: {} } },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'CRAFT_RESULT_UNVERIFIED');
  assert.deepEqual(executed, ['craft_item']);
  assert.equal(requests, 1);
});

test('aborting server confirmation removes listeners, restores pickup and drains the craft', async () => {
  const f = craftServer('oak_planks', { respond: false });
  const controller = new AbortController();
  const putAway = f.bot.putAway;
  const pending = craftConfirmed(f.bot, f.recipe, 1, null, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(craftConfirmed(f.bot, f.recipe, 1), { code: 'CRAFTING_BUSY' });
  controller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(f.pickups(), 0);
  assert.equal(f.bot.putAway, putAway);
  assert.equal(f.bot.listenerCount('setWindowItems:0'), 0);
});

test('craft_item rejects ingredient consumption without inventory output', async () => {
  const logId = data.itemsByName.oak_log.id;
  const plankId = data.itemsByName.oak_planks.id;
  const logs = new Item(logId, 3);
  const bot = {
    registry: data, game: { gameMode: 'survival' }, inventory: { items: () => [logs] },
    recipesFor: () => [{ result: { id: plankId, count: 4 }, delta: [{ id: logId, count: -1 }] }],
    craft: async () => { logs.count--; },
  };
  const tool = createCraftingTools({}).find(t => t.name === 'craft_item');
  const result = await tool.execute({ itemName: 'oak_planks', count: 4 }, { bot });
  assert.equal(logs.count, 2);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'CRAFT_OUTPUT_UNVERIFIED');
  assert.equal(result.craftedGain, 0);
});

test('an unresponsive server times out and releases the crafting lock and listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = craftServer('oak_planks', { respond: false });
  const putAway = f.bot.putAway;
  const pending = craftConfirmed(f.bot, f.recipe, 1);
  await new Promise(resolve => setImmediate(resolve));
  const rejected = assert.rejects(pending, { code: 'CRAFT_SYNC_TIMEOUT' });
  t.mock.timers.tick(4000);
  await rejected;
  assert.equal(f.bot.putAway, putAway);
  assert.equal(f.bot.listenerCount('setWindowItems:0'), 0);
  assert.equal(f.pickups(), 0);
});

test('a stale open window is closed automatically before crafting instead of throwing INVENTORY_BUSY', async () => {
  const f = craftServer('oak_planks');
  let closed = 0;
  f.bot.currentWindow = { id: 9, type: 'minecraft:crafting', slots: [] };
  const origClose = f.bot.closeWindow;
  f.bot.closeWindow = async (...args) => { closed++; return origClose(...args); };
  await craftConfirmed(f.bot, f.recipe, 1, null);
  assert.equal(closed, 1);
  assert.equal(f.pickups(), 1);
});

test('a grid recovery failure preserves the original CRAFT_RESULT_UNVERIFIED error', async () => {
  const f = craftServer('stick', { missingResult: true });
  const origClick = f.bot.clickWindow;
  f.bot.clickWindow = async (slot, button, mode) => {
    if (mode === 1) throw new Error('Grid sync failed');
    return origClick(slot, button, mode);
  };
  const err = await craftConfirmed(f.bot, f.recipe, 1, null).then(() => null, e => e);
  assert.equal(err?.code, 'CRAFT_RESULT_UNVERIFIED');
  assert.equal(err?.gridRecovered, false);
});
