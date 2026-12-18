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

/** Confirm the server's result slot before Mineflayer picks up a predicted craft. */
async function craftConfirmed(bot, recipe, iterations, table, abortSignal) {
  if (activeCrafts.has(bot)) throw failure('CRAFTING_BUSY', 'Another crafting operation is still running.');
  if (bot.currentWindow) throw failure('INVENTORY_BUSY', 'Close the current inventory window before crafting.');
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
        throw failure('CRAFT_RESULT_UNVERIFIED', 'Server has not confirmed the requested recipe output; pickup stopped.');
      }
      await originalPutAway.call(this, slot, ...rest);
      await syncCraftWindow(bot, window, abortSignal);
    } catch (error) { confirmationError = error; throw error; }
  };
  try {
    await bot.craft(recipe, iterations, table || undefined);
    await syncCraftWindow(bot, bot.inventory, abortSignal);
  } catch (error) { throw confirmationError || error; }
  finally {
    if (canConfirm) bot.putAway = originalPutAway;
    activeCrafts.delete(bot);
  }
}

module.exports = { craftConfirmed };
