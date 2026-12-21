'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { CraftingPlanner, SMELTING_SOURCES, FUEL_ITEMS } = require('../planning/crafting-planner');
const { summarizeInventory, countItem } = require('./inventory');
const { isCreativeMode, ensureCreativeItem } = require('../utils/creative');
const { craftConfirmed } = require('../bot/crafting');
const { woodPlankRecipes } = require('../planning/wood-recipes');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveCraftItemName(bot, name) {
  const item = normalizeMinecraftName(name);
  if (bot.registry.itemsByName[item]) return item;
  if (item.endsWith('s') && bot.registry.itemsByName[item.slice(0, -1)]) return item.slice(0, -1);
  return item;
}

function nearbyCraftingTable(bot) {
  const id = bot.registry.blocksByName?.crafting_table?.id;
  return id === undefined ? null : bot.findBlock?.({ matching: id, maxDistance: 4 });
}

async function gotoWithTimeout(bot, pos, range = 3, timeoutMs = 10000, abortSignal = null) {
  if (abortSignal?.aborted) throw Object.assign(new Error('Navigation cancelled.'), { code: 'CANCELLED' });
  if (bot.entity.position.distanceTo(pos) <= Math.max(3.5, range + 0.5)) {
    return;
  }
  let timer = null;
  let onAbort = null;
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, range)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Navigation timed out'), { code: 'NAVIGATION_TIMEOUT' })), timeoutMs);
        if (abortSignal) {
          onAbort = () => reject(Object.assign(new Error('Navigation cancelled.'), { code: 'CANCELLED' }));
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } catch (err) {
    stopPathfinder(bot);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
  }
}

async function findOrPlaceUtilityBlock(bot, blockName, memoryManager, abortSignal = null) {
  const id = bot.registry.blocksByName[blockName]?.id;
  if (id === undefined) return null;

  const botPos = bot.entity?.position;
  let candidatePositions = [];
  if (typeof bot.findBlocks === 'function') {
    candidatePositions = bot.findBlocks({ matching: id, maxDistance: 24, count: 6 }) || [];
  } else if (typeof bot.findBlock === 'function') {
    const single = bot.findBlock({ matching: id, maxDistance: 24 });
    if (single?.position) candidatePositions = [single.position];
  }

  if (botPos && candidatePositions.length > 1) {
    candidatePositions.sort((a, b) => botPos.distanceTo(a) - botPos.distanceTo(b));
  }

  let lastGotoErr = null;
  for (const pos of candidatePositions) {
    if (abortSignal?.aborted) return null;
    const block = bot.blockAt(pos);
    if (!block || block.name !== blockName) continue;
    try {
      await gotoWithTimeout(bot, block.position, 3, 10000, abortSignal);
      if (abortSignal?.aborted) return null;
      return block;
    } catch (err) {
      if (abortSignal?.aborted || err.code === 'CANCELLED') return null;
      lastGotoErr = err;
    }
  }

  // Try placing from inventory if no nearby station exists or existing stations are unreachable
  const item = (bot.inventory?.items() || []).find(
    (i) => normalizeMinecraftName(i.name) === blockName
  );
  if (!item) {
    if (lastGotoErr) throw lastGotoErr;
    return null;
  }

  const basePos = bot.entity.position.floored();
  const candidateOffsets = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(1, 0, 1),
    new Vec3(-1, 0, -1),
    new Vec3(1, 1, 0),
    new Vec3(-1, 1, 0),
    new Vec3(0, 1, 1),
    new Vec3(0, 1, -1),
    new Vec3(1, -1, 0),
    new Vec3(-1, -1, 0),
    new Vec3(0, -1, 1),
    new Vec3(0, -1, -1),
    new Vec3(2, 0, 0),
    new Vec3(-2, 0, 0),
    new Vec3(0, 0, 2),
    new Vec3(0, 0, -2),
  ];

  for (const offset of candidateOffsets) {
    if (abortSignal?.aborted) return null;
    const placePos = basePos.plus(offset);
    if (placePos.equals(basePos) || placePos.equals(basePos.offset(0, 1, 0))) continue;
    const targetBlock = bot.blockAt(placePos);
    const belowBlock = bot.blockAt(placePos.offset(0, -1, 0));
    if (
      targetBlock &&
      targetBlock.boundingBox === 'empty' &&
      belowBlock &&
      belowBlock.boundingBox === 'block'
    ) {
      try {
        await bot.equip(item, 'hand');
        if (abortSignal?.aborted) return null;
        await bot.placeBlock(belowBlock, new Vec3(0, 1, 0));
        await sleep(80);
        const placed = bot.blockAt(placePos);
        if (placed && placed.name === blockName) {
          if (memoryManager) {
            memoryManager.saveLocation({
              name: `${blockName}_${placePos.x}_${placePos.y}_${placePos.z}`,
              category: 'station',
              dimension: bot.game?.dimension || 'overworld',
              x: placePos.x,
              y: placePos.y,
              z: placePos.z,
              notes: `Bot placed ${blockName}`,
            });
          }
          return placed;
        }
      } catch (_err) {
        // Try next nearby offset
      }
    }
  }
  if (lastGotoErr) throw lastGotoErr;
  return null;
}

function getMaxCraftIterations(bot, recipe) {
  if (!recipe || !Array.isArray(recipe.delta)) return Infinity;
  const countsById = new Map();
  for (const it of bot.inventory?.items() || []) {
    countsById.set(it.type, (countsById.get(it.type) || 0) + it.count);
  }
  let maxIters = Infinity;
  for (const d of recipe.delta) {
    if (d && d.count < 0) {
      const neededPerCraft = Math.abs(d.count);
      const held = countsById.get(d.id) || 0;
      maxIters = Math.min(maxIters, Math.floor(held / neededPerCraft));
    }
  }
  return maxIters;
}

function createCraftingTools({ memoryManager }) {
  return [
    {
      name: 'plan_crafting_dependencies',
      category: 'crafting',
      description: 'Compute full crafting, smelting, furnace/table, and missing raw material requirements for target item(s) against current inventory.',
      parameters: {
        type: 'object',
        properties: {
          targets: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                item: { type: 'string' },
                count: { type: 'integer', minimum: 1, default: 1 },
              },
              required: ['item'],
              additionalProperties: false,
            },
          },
        },
        required: ['targets'],
        additionalProperties: false,
      },
      async execute({ targets }, { bot }) {
        const planner = CraftingPlanner.fromBot(bot);
        const inv = summarizeInventory(bot).counts;
        const plan = planner.planItems(targets, inv);
        return {
          ok: true,
          ...plan,
        };
      },
    },
    {
      name: 'craft_item',
      category: 'crafting',
      description: 'Craft an item (e.g. oak_planks, stick, crafting_table, furnace, iron_pickaxe, iron_chestplate). Automatically uses or places a crafting_table if needed.',
      parameters: {
        type: 'object',
        properties: {
          itemName: { type: 'string', description: 'Minecraft item name to craft.' },
          count: { type: 'integer', minimum: 1, maximum: 64, default: 1 },
        },
        required: ['itemName'],
        additionalProperties: false,
      },
      async execute({ itemName, count = 1 }, { bot, abortSignal }) {
        const target = resolveCraftItemName(bot, itemName);
        const item = bot.registry.itemsByName[target];
        if (!item) {
          return { ok: false, errorCode: 'UNKNOWN_ITEM', error: `Unknown item "${itemName}".` };
        }

        // First try 2x2 inventory crafting
        let recipes = bot.recipesFor(item.id, null, 1, null);
        if ((!recipes || !recipes.length) && target.endsWith('_planks')) {
          const { Recipe } = require('prismarine-recipe')(bot.registry);
          recipes = woodPlankRecipes(bot.registry, target).map(raw => new Recipe(raw))
            .filter(recipe => getMaxCraftIterations(bot, recipe) >= 1);
        }
        let craftingTable = null;

        if (!recipes || recipes.length === 0) {
          // Check recipes requiring a crafting_table
          const tableRecipes = bot.recipesFor(item.id, null, 1, true);
          if (!tableRecipes || tableRecipes.length === 0) {
            if (isCreativeMode(bot)) {
              const supplied = await ensureCreativeItem(bot, target, count);
              if (supplied) {
                return {
                  ok: true,
                  craftedItem: target,
                  craftedGain: count,
                  totalInInventory: countItem(bot, target) || count,
                  creativeProvisioned: true,
                };
              }
            }
            const planner = CraftingPlanner.fromBot(bot);
            const plan = planner.planItems([{ item: target, count }], summarizeInventory(bot).counts);
            return {
              ok: false,
              errorCode: 'MISSING_INGREDIENTS',
              error: `Cannot craft "${target}" right now due to missing ingredients or smelting requirements.`,
              dependencyPlan: plan,
            };
          }

          craftingTable = await findOrPlaceUtilityBlock(bot, 'crafting_table', memoryManager, abortSignal);
          if (!craftingTable) {
            if (isCreativeMode(bot)) {
              const supplied = await ensureCreativeItem(bot, target, count);
              if (supplied) {
                return {
                  ok: true,
                  craftedItem: target,
                  craftedGain: count,
                  totalInInventory: countItem(bot, target) || count,
                  creativeProvisioned: true,
                };
              }
            }
            return {
              ok: false,
              errorCode: 'CRAFTING_TABLE_REQUIRED',
              error: `Crafting "${target}" requires a crafting_table nearby or in inventory.`,
            };
          }
          recipes = bot.recipesFor(item.id, null, 1, craftingTable);
        }

        if (!recipes || recipes.length === 0) {
          return {
            ok: false,
            errorCode: 'RECIPE_UNAVAILABLE',
            error: `No usable recipe found for "${target}".`,
          };
        }

        const recipe = recipes[0];
        const outputPerCraft = recipe.result?.count || 1;
        const requestedIterations = Math.ceil(count / outputPerCraft);
        const craftableIterations = getMaxCraftIterations(bot, recipe);
        const iterations = Number.isFinite(craftableIterations)
          ? Math.min(requestedIterations, craftableIterations)
          : requestedIterations;

        if (iterations <= 0) {
          if (isCreativeMode(bot)) {
            const supplied = await ensureCreativeItem(bot, target, count);
            if (supplied) {
              return {
                ok: true,
                craftedItem: target,
                craftedGain: count,
                totalInInventory: countItem(bot, target) || count,
                creativeProvisioned: true,
              };
            }
          }
          const planner = CraftingPlanner.fromBot(bot);
          const plan = planner.planItems([{ item: target, count }], summarizeInventory(bot).counts);
          return {
            ok: false,
            errorCode: 'MISSING_INGREDIENTS',
            error: `Not enough ingredients in inventory to craft "${target}".`,
            dependencyPlan: plan,
          };
        }

        const before = countItem(bot, target);

        let craftError;
        try {
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Crafting cancelled.' };
          await craftConfirmed(bot, recipe, iterations, craftingTable, abortSignal);
        } catch (craftErr) {
          craftError = craftErr;
        }
        // Recover one transient rejection locally. Reopen the table, or use a
        // nearby one after a 2×2 rejection. Verify restored ingredients and
        // skip the retry if any output already arrived.
        if (craftError?.gridRecovered && !abortSignal?.aborted &&
            countItem(bot, target) === before && getMaxCraftIterations(bot, recipe) >= iterations) {
          const table = craftingTable || nearbyCraftingTable(bot);
          if (table) {
            try {
              await craftConfirmed(bot, recipe, iterations, table, abortSignal);
              craftingTable = table;
              craftError = null;
            } catch (tableError) { craftError = tableError; }
          }
        }
        if (craftError) {
          const craftErr = craftError;
          const afterPartial = countItem(bot, target);
          if (craftErr.code === 'CRAFT_RESULT_UNVERIFIED') {
            return { ok: false, errorCode: craftErr.code, craftedItem: target,
              craftedGain: craftErr.gridRecovered ? Math.max(0, afterPartial - before) : 0,
              error: craftErr.gridRecovered
                ? `${craftErr.message} Ingredients left in the player grid were returned to inventory.`
                : craftErr.message };
          }
          if (afterPartial > before && !/^CRAFT_(RESULT|SYNC)/.test(craftErr.code || '') && craftErr.code !== 'CANCELLED') {
            return {
              ok: true,
              craftedItem: target,
              craftedGain: afterPartial - before,
              totalInInventory: afterPartial,
              usedCraftingTable: Boolean(craftingTable),
              partial: true,
              warning: craftErr.message,
            };
          }
          if (/missing ingredient/i.test(String(craftErr.message || ''))) {
            const planner = CraftingPlanner.fromBot(bot);
            const plan = planner.planItems([{ item: target, count }], summarizeInventory(bot).counts);
            return {
              ok: false,
              errorCode: 'MISSING_INGREDIENTS',
              error: `Cannot craft ${count}x "${target}": ${craftErr.message}`,
              dependencyPlan: plan,
            };
          }
          throw craftErr;
        }
        const after = countItem(bot, target);
        if (after <= before) return {
          ok: false, errorCode: 'CRAFT_OUTPUT_UNVERIFIED',
          error: `Crafting ${target} produced no verified inventory gain. Check crafting synchronization before retrying; ingredient consumption is not success.`,
          craftedItem: target, craftedGain: 0, totalInInventory: after, usedCraftingTable: Boolean(craftingTable),
        };

        return {
          ok: true,
          craftedItem: target,
          craftedGain: after - before,
          totalInInventory: after,
          usedCraftingTable: Boolean(craftingTable),
          ...(after - before < count ? { partial: true } : {}),
        };
      },
    },
    {
      name: 'smelt_item',
      category: 'crafting',
      description: 'Smelt raw ores or items in a nearby (or inventory-held) furnace using available fuel.',
      timeoutMs: 90000,
      parameters: {
        type: 'object',
        properties: {
          outputItem: {
            type: 'string',
            description: 'Desired smelted output item (e.g. iron_ingot, gold_ingot, glass, cooked_beef, charcoal).',
          },
          inputItem: {
            type: 'string',
            description: 'Optional input item name (auto-inferred from outputItem if omitted).',
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 64,
            default: 1,
          },
          resumeExisting: { type: 'boolean', default: false, description: 'Include matching food/items already cooking or waiting in the furnace after an interrupted batch.' },
          furnacePosition: { type: 'object', additionalProperties: false, required: ['x', 'y', 'z'],
            properties: Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, { type: 'integer' }])) },
        },
        required: ['outputItem'],
        additionalProperties: false,
      },
      async execute({ outputItem, inputItem, count = 1, resumeExisting = false, furnacePosition }, { bot, abortSignal }) {
        const targetOutput = normalizeMinecraftName(outputItem);
        const candidateInputs = inputItem
          ? [normalizeMinecraftName(inputItem)]
          : (SMELTING_SOURCES[targetOutput] || []);

        if (candidateInputs.length === 0) {
          return {
            ok: false,
            errorCode: 'UNKNOWN_SMELT_RECIPE',
            error: `Specify inputItem or use a supported smelting output (got "${targetOutput}").`,
          };
        }

        const chosenInputName = candidateInputs.find((name) => countItem(bot, name) > 0) || (resumeExisting ? candidateInputs[0] : null);
        if (!chosenInputName) {
          if (isCreativeMode(bot)) {
            const supplied = await ensureCreativeItem(bot, targetOutput, count);
            if (supplied) {
              return {
                ok: true,
                smeltedItem: targetOutput,
                smeltedCount: count,
                totalInInventory: countItem(bot, targetOutput) || count,
                creativeProvisioned: true,
              };
            }
          }
          return {
            ok: false,
            errorCode: 'MISSING_SMELT_INPUT',
            error: `Missing smeltable input (${candidateInputs.join(' / ')}) in inventory.`,
          };
        }

        const availableInput = countItem(bot, chosenInputName);
        let smeltCount = Math.min(count, availableInput);

        // Locate fuel in inventory
        const fuelEntry = FUEL_ITEMS.find((f) => countItem(bot, f.name) > 0);
        if (!fuelEntry && !resumeExisting) {
          return {
            ok: false,
            errorCode: 'MISSING_FUEL',
            error: 'No furnace fuel (coal, charcoal, planks, logs, or sticks) found in inventory.',
          };
        }

        const selected = furnacePosition && new Vec3(furnacePosition.x, furnacePosition.y, furnacePosition.z);
        const furnaceBlock = selected ?
          (selected.distanceTo(bot.entity.position) <= 4 ? bot.blockAt(selected) : null) :
          await findOrPlaceUtilityBlock(bot, 'furnace', memoryManager, abortSignal);
        if (!furnaceBlock || (selected && furnaceBlock.name !== 'furnace')) {
          return {
            ok: false,
            errorCode: 'FURNACE_REQUIRED',
            error: 'No furnace found nearby or in inventory. Craft a furnace from 8 cobblestone first.',
          };
        }

        const inputType = bot.registry.itemsByName[chosenInputName]?.id;
        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Smelting cancelled.' };
        const furnace = await bot.openFurnace(furnaceBlock);
        const beforeOutput = countItem(bot, targetOutput);
        let collected = 0;
        try {
          const matches = (item, name) => !item || (item.name ? normalizeMinecraftName(item.name) === name : item.type === bot.registry.itemsByName[name]?.id);
          const existingInput = furnace.inputItem();
          const existingOutput = furnace.outputItem();
          if (!matches(existingInput, chosenInputName) || !matches(existingOutput, targetOutput)) return { ok: false, errorCode: 'FURNACE_BUSY', error: 'Furnace contains another recipe; its items were left untouched.' };
          const inputCount = existingInput?.count || 0;
          const outputCount = existingOutput?.count || 0;
          if (resumeExisting) smeltCount = Math.min(count, availableInput + inputCount + outputCount);
          if (smeltCount === 0) return { ok: false, errorCode: 'MISSING_SMELT_INPUT', error: 'No matching input or output remains in this furnace or inventory.' };
          const toCook = Math.max(0, smeltCount - outputCount);
          const existingFuel = furnace.fuelItem?.();
          const storedFuel = existingFuel && FUEL_ITEMS.find(f => f.name === existingFuel.name || (existingFuel.type != null && bot.registry.itemsByName[f.name]?.id === existingFuel.type));
          const fuelCapacity = (storedFuel?.itemsPerFuel || 0) * (existingFuel?.count || 0) + (Number(furnace.fuelSeconds) || 0) / 10;
          const deficit = Math.max(0, toCook - fuelCapacity);
          const fuelNeeded = deficit > 0 && fuelEntry ? Math.min(countItem(bot, fuelEntry.name), Math.ceil(deficit / fuelEntry.itemsPerFuel)) : 0;
          if (deficit > 0 && !fuelEntry) return { ok: false, errorCode: 'MISSING_FUEL', error: 'Cooking needs more coal, charcoal, planks or logs.' };
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Smelting cancelled.' };
          if (fuelNeeded > 0) await furnace.putFuel(bot.registry.itemsByName[fuelEntry.name]?.id, null, fuelNeeded);
          if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', error: 'Smelting cancelled.' };
          const toInsert = Math.min(availableInput, Math.max(0, toCook - inputCount));
          if (toInsert > 0) await furnace.putInput(inputType, null, toInsert);

          const maxWaitMs = Math.min(85000, smeltCount * 11500 + 5000);
          const startedAt = Date.now();

          while (collected < smeltCount && Date.now() - startedAt < maxWaitMs) {
            if (abortSignal?.aborted) break;
            const out = furnace.outputItem();
            if (!matches(out, targetOutput)) return { ok: false, errorCode: 'FURNACE_BUSY', error: 'Furnace output changed to another recipe.' };
            if (out && out.count > 0) {
              const taken = await furnace.takeOutput();
              collected += taken?.count || out.count;
            }
            if (collected >= smeltCount) break;
            const inp = furnace.inputItem();
            if (!inp && (!out || out.count === 0)) {
              // Input finished and no output left
              await sleep(400);
              const finalOut = furnace.outputItem();
              if (finalOut && finalOut.count > 0) {
                const taken = await furnace.takeOutput();
                collected += taken?.count || finalOut.count;
              }
              break;
            }
            await sleep(1000);
          }
          return {
            ok: collected > 0 && !abortSignal?.aborted,
            ...(abortSignal?.aborted ? { errorCode: 'CANCELLED', error: 'Smelting paused; matching furnace contents can be resumed.' } : {}),
            smeltedInput: chosenInputName,
            outputItem: targetOutput,
            requestedCount: smeltCount,
            collectedCount: collected,
            fuelUsed: fuelNeeded ? `${fuelEntry.name} x${fuelNeeded}` : 'existing furnace fuel',
            totalInInventory: countItem(bot, targetOutput),
          };
        } finally {
          if (collected > 0 && /^(?:cooked_|baked_potato$)/.test(targetOutput) && countItem(bot, targetOutput) > beforeOutput) {
            bot._survivalScoreboard?.recordMeal();
          }
          try {
            furnace.close();
          } catch (_err) {
            // Ignore close error
          }
        }
      },
    },
  ];
}

module.exports = {
  createCraftingTools,
};
