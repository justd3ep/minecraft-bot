'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const data = require('minecraft-data')('1.21.4');
const Item = require('prismarine-item')(data);
const { Recipe } = require('prismarine-recipe')(data);
const { craftConfirmed } = require('../src/bot/crafting');
const { createCraftingTools } = require('../src/tools/crafting');

// Run Mineflayer's installed crafting plugin against a small authoritative
// inventory server. Its predicted slot zero is deliberately untrusted.
function craftServer(name, { missingResult = false, respond = true } = {}) {
  const bot = Object.assign(new EventEmitter(), { registry: data });
  const recipe = Recipe.find(data.itemsByName[name].id, null)[0];
  const counts = new Map(recipe.delta.filter(d => d.count < 0).map(d => [d.id, -d.count * 3]));
  const sources = [...counts.keys()];
  const sourceSlots = new Map(sources.map((id, n) => [10 + n, new Item(id, counts.get(id))]));
  const grid = new Map();
  let pickups = 0;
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
  bot.inventory = { ...window, id: 0, type: 'minecraft:inventory', items: () => [...counts].filter(([, n]) => n > 0).map(([id, n]) => new Item(id, n)) };
  if (!recipe.requiresTable) bot.inventory = Object.assign(window, { items: bot.inventory.items });
  bot.supportFeature = feature => feature === 'stateIdUsed';
  bot._client = { write(packet, args) {
    packets.push({ packet, args });
    if (!respond) return;
    queueMicrotask(() => {
      const target = args.windowId === window.id ? window : bot.inventory;
      target.slots[0] = !missingResult && grid.size ? new Item(recipe.result.id, recipe.result.count) : null;
      bot.emit(`setWindowItems:${args.windowId}`);
    });
  } };
  bot.activateBlock = () => queueMicrotask(() => { bot.currentWindow = window; bot.emit('windowOpen', window); });
  bot.closeWindow = async () => { bot.currentWindow = null; };
  bot._syncWindow = async () => {}; // Installed versions may also sync on close.
  bot.clickWindow = async (slot, button) => {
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
  return { bot, recipe, window, packets, counts, pickups: () => pickups, table: recipe.requiresTable ? {} : null };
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
