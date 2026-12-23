'use strict';

const ItemLoader = require('prismarine-item');
const activeCrafts = new WeakSet();
const failure = (code, message) => Object.assign(new Error(message), { code });

function canSync(bot) {
  return Boolean(bot.supportFeature?.('stateIdUsed') && bot._client?.write && bot.on && bot.removeListener);
}

async function syncCraftWindow(bot, window, abortSignal) {
  if (abortSignal?.aborted) throw failure('CANCELLED', 'Crafting cancelled.');
  if (!window || !canSync(bot)) return;
  const Item = ItemLoader(bot.registry);
  // A stale state ID requests the server's complete window contents. The click
  // ends a drag that never started, so it cannot move or discard an item.
  await new Promise((resolve, reject) => {
    const event = `setWindowItems:${window.id}`;
    let timer;
    const finish = error => {
      clearTimeout(timer);
      bot.removeListener(event, onItems);
      abortSignal?.removeEventListener('abort', onAbort);
      error ? reject(error) : resolve();
    };
    const onItems = () => finish();
    const onAbort = () => finish(failure('CANCELLED', 'Crafting cancelled.'));
    bot.on(event, onItems);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(failure('CRAFT_SYNC_TIMEOUT', 'Server did not confirm the crafting inventory.')), 4000);
    try {
      bot._client.write('window_click', {
        windowId: window.id, stateId: -1, slot: -999, mouseButton: 2,
        mode: 5, changedSlots: [], cursorItem: Item.toNotch(window.selectedItem),
      });
    } catch (error) { finish(error); }
  });
  if (abortSignal?.aborted) throw failure('CANCELLED', 'Crafting cancelled.');
}

async function clearInventoryCraftingGrid(bot, abortSignal) {
  const window = bot.inventory;
  if (bot.currentWindow && typeof bot.closeWindow === 'function') {
    try { await bot.closeWindow(bot.currentWindow); } catch (_err) { /* Checked below. */ }
  }
  await syncCraftWindow(bot, window, abortSignal);
  if (window.selectedItem && typeof bot.putSelectedItemRange === 'function') {
    const start = Number.isInteger(window.inventoryStart) ? window.inventoryStart : 9;
    const end = Number.isInteger(window.inventoryEnd) ? window.inventoryEnd : (window.slots?.length || 45);
    try {
      await bot.putSelectedItemRange(start, end, window, null);
      await syncCraftWindow(bot, window, abortSignal);
    } catch (_err) {
      // Fall through to typed CRAFT_GRID_BUSY if inventory cannot accept the cursor item.
    }
  }
  if (bot.currentWindow || window.selectedItem) {
    throw failure('CRAFT_GRID_BUSY', 'A different window is open or the cursor has an item. Close the window or put the item away before crafting.');
  }
  // Slots 1–4 are the player's 2×2 ingredients. Shift-click each back into
  // inventory. Do not click slot zero or drop ingredients to make room.
  for (const slot of [1, 2, 3, 4]) {
    if (!window.slots?.[slot]) continue;
    if (abortSignal?.aborted) throw failure('CANCELLED', 'Crafting cancelled.');
    await bot.clickWindow(slot, 0, 1);
    await syncCraftWindow(bot, window, abortSignal);
    if (window.slots[slot] || window.selectedItem) {
      throw failure('CRAFT_GRID_BUSY', 'Crafting ingredients could not be returned to inventory. Free a slot before retrying.');
    }
  }
  if (window.slots?.[0]) throw failure('CRAFT_GRID_BUSY', 'The server still shows an unexpected result in the cleared crafting grid.');
}

/** Confirm the server's result slot before Mineflayer picks up a predicted craft. */
async function craftConfirmed(bot, recipe, iterations, table, abortSignal) {
  if (activeCrafts.has(bot)) throw failure('CRAFTING_BUSY', 'Another crafting operation is still running.');
  if (bot.currentWindow) {
    // Close any stale window left behind by an aborted/failed previous action
    // instead of looping forever on INVENTORY_BUSY.
    if (typeof bot.closeWindow === 'function') {
      try {
        await bot.closeWindow(bot.currentWindow);
      } catch (_err) {
        // Check below whether the window is still open
      }
    }
    if (bot.currentWindow) {
      throw failure('INVENTORY_BUSY', 'Close the current inventory window before crafting.');
    }
  }
  activeCrafts.add(bot);
  const originalPutAway = bot.putAway;
  let confirmationError;
  const canConfirm = typeof originalPutAway === 'function' && canSync(bot);
  if (canConfirm) bot.putAway = async function (slot, ...rest) {
    const window = bot.currentWindow || bot.inventory;
    const craftingWindow = window?.type === 'minecraft:inventory' || window?.type?.startsWith('minecraft:crafting');
    if (slot !== 0 || !craftingWindow) return originalPutAway.call(this, slot, ...rest);
    try {
      // craft.js predicts slot zero locally. Replace that prediction with the
      // server's inventory before sending a result-pickup click.
      await syncCraftWindow(bot, window, abortSignal);
      const result = window.slots?.[0];
      if (!result || result.type !== recipe.result.id || result.count < recipe.result.count) {
        const expected = bot.registry.items?.[recipe.result.id]?.name ?? recipe.result.id;
        const actual = result ? `${result.count} ${result.name || result.type}` : 'an empty result slot';
        const station = window.id === 0 ? '2×2 player grid' : 'crafting table';
        throw failure('CRAFT_RESULT_UNVERIFIED', `Expected ${recipe.result.count} ${expected} from the ${station}. The server returned ${actual}.`);
      }
      await originalPutAway.call(this, slot, ...rest);
      await syncCraftWindow(bot, window, abortSignal);
    } catch (error) { confirmationError = error; throw error; }
  };
  try {
    if (canConfirm) await clearInventoryCraftingGrid(bot, abortSignal);
    await bot.craft(recipe, iterations, table || undefined);
    await syncCraftWindow(bot, bot.inventory, abortSignal);
  } catch (error) {
    const original = confirmationError || error;
    if (canConfirm && original.code === 'CRAFT_RESULT_UNVERIFIED' && !abortSignal?.aborted && !bot.currentWindow) {
      // A rejected result can leave the recipe's ingredients in slots 1–4.
      // Preserve the original CRAFT_RESULT_UNVERIFIED error if grid recovery fails.
      try {
        await clearInventoryCraftingGrid(bot, abortSignal);
        original.gridRecovered = true;
      } catch (_recoveryErr) {
        original.gridRecovered = false;
      }
    }
    if (bot.currentWindow && bot.currentWindow.type?.startsWith('minecraft:crafting') && typeof bot.closeWindow === 'function') {
      try { await bot.closeWindow(bot.currentWindow); } catch (_closeErr) { /* Best effort cleanup */ }
    }
    throw original;
  }
  finally {
    if (canConfirm) bot.putAway = originalPutAway;
    activeCrafts.delete(bot);
  }
}

module.exports = { craftConfirmed };
