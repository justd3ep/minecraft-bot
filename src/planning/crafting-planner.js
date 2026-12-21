'use strict';

const minecraftData = require('minecraft-data');
const { normalizeMinecraftName } = require('../utils/validation');
const { woodPlankRecipes } = require('./wood-recipes');

const SMELTING_SOURCES = {
  iron_ingot: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
  gold_ingot: ['raw_gold', 'gold_ore', 'deepslate_gold_ore'],
  copper_ingot: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'],
  glass: ['sand', 'red_sand'],
  stone: ['cobblestone'],
  smooth_stone: ['stone'],
  charcoal: [
    'oak_log',
    'birch_log',
    'spruce_log',
    'jungle_log',
    'acacia_log',
    'dark_oak_log',
    'mangrove_log',
    'cherry_log',
    'pale_oak_log',
  ],
  brick: ['clay_ball'],
  terracotta: ['clay'],
  cooked_beef: ['beef'],
  cooked_porkchop: ['porkchop'],
  cooked_chicken: ['chicken'],
  cooked_mutton: ['mutton'],
  cooked_rabbit: ['rabbit'],
  cooked_cod: ['cod'],
  cooked_salmon: ['salmon'],
  baked_potato: ['potato'],
};

const FUEL_ITEMS = [
  { name: 'coal', itemsPerFuel: 8 },
  { name: 'charcoal', itemsPerFuel: 8 },
  { name: 'blaze_rod', itemsPerFuel: 12 },
  { name: 'oak_planks', itemsPerFuel: 1.5 },
  { name: 'spruce_planks', itemsPerFuel: 1.5 },
  { name: 'birch_planks', itemsPerFuel: 1.5 },
  { name: 'jungle_planks', itemsPerFuel: 1.5 },
  { name: 'acacia_planks', itemsPerFuel: 1.5 },
  { name: 'dark_oak_planks', itemsPerFuel: 1.5 },
  { name: 'mangrove_planks', itemsPerFuel: 1.5 },
  { name: 'cherry_planks', itemsPerFuel: 1.5 },
  { name: 'pale_oak_planks', itemsPerFuel: 1.5 },
  { name: 'bamboo_planks', itemsPerFuel: 1.5 },
  { name: 'oak_log', itemsPerFuel: 1.5 },
  { name: 'birch_log', itemsPerFuel: 1.5 },
  { name: 'spruce_log', itemsPerFuel: 1.5 },
  { name: 'jungle_log', itemsPerFuel: 1.5 },
  { name: 'acacia_log', itemsPerFuel: 1.5 },
  { name: 'dark_oak_log', itemsPerFuel: 1.5 },
  { name: 'mangrove_log', itemsPerFuel: 1.5 },
  { name: 'cherry_log', itemsPerFuel: 1.5 },
  { name: 'pale_oak_log', itemsPerFuel: 1.5 },
  { name: 'stick', itemsPerFuel: 0.5 },
];

const PREFERRED_OVERWORLD_ITEMS = new Set([
  'cobblestone',
  'oak_log',
  'oak_planks',
  'spruce_log',
  'spruce_planks',
  'birch_log',
  'birch_planks',
  'coal',
  'iron_ingot',
  'stick',
  'sand',
]);

/**
 * Resolve crafting, smelting, and raw material dependencies for one or more target items
 * using minecraft-data recipes and current inventory.
 */
class CraftingPlanner {
  constructor(version = '1.20.4') {
    this.mcData = minecraftData(version) || minecraftData('1.20.4');
  }

  static fromBot(bot) {
    return new CraftingPlanner(bot?.version || '1.20.4');
  }

  getItemId(name) {
    const normalized = normalizeMinecraftName(name);
    return this.mcData.itemsByName[normalized]?.id ?? null;
  }

  getItemName(id) {
    return this.mcData.items[id]?.name || null;
  }

  _extractRecipeDetails(recipe) {
    const counts = new Map();
    let requiresTable = false;

    const addIngredient = (raw) => {
      if (raw === null || raw === undefined) return;
      const id = typeof raw === 'object' ? raw.id : raw;
      if (id === null || id === undefined || id < 0) return;
      const name = this.getItemName(id);
      if (!name) return;
      counts.set(name, (counts.get(name) || 0) + 1);
    };

    if (Array.isArray(recipe.inShape)) {
      const rows = recipe.inShape.length;
      const cols = Math.max(0, ...recipe.inShape.map((r) => (Array.isArray(r) ? r.length : 0)));
      requiresTable = rows > 2 || cols > 2;
      for (const row of recipe.inShape) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          addIngredient(cell);
        }
      }
    } else if (Array.isArray(recipe.ingredients)) {
      requiresTable = recipe.ingredients.length > 4;
      for (const ing of recipe.ingredients) {
        addIngredient(ing);
      }
    }

    const resultCount = recipe.result?.count || 1;
    return {
      ingredients: Object.fromEntries(counts),
      resultCount,
      requiresTable,
    };
  }

  _scoreRecipe(targetName, recipe, virtualInv) {
    const details = this._extractRecipeDetails(recipe);
    const ingredientNames = Object.keys(details.ingredients);
    if (ingredientNames.length === 0) return -9999;

    let score = details.resultCount * 2;
    for (const [ing, qty] of Object.entries(details.ingredients)) {
      const held = virtualInv[ing] || 0;
      if (held >= qty) {
        score += 50;
      } else if (held > 0) {
        score += 15;
      }
      if (PREFERRED_OVERWORLD_ITEMS.has(ing)) {
        score += 10;
      }
      // Penalize de-compression recipes (e.g. iron_block -> iron_ingot) unless already held
      if ((ing.endsWith('_block') || ing.endsWith('_nugget')) && held < qty) {
        score -= 200;
      }
      // Penalize stripped/rare nether wood unless held
      if (
        (ing.includes('stripped_') || ing.includes('crimson') || ing.includes('warped') || ing.includes('blackstone')) &&
        held < qty
      ) {
        score -= 40;
      }
      // Do not craft ingots from same ingot family loop
      if (ing === targetName) {
        score -= 1000;
      }
    }
    return score;
  }

  _pickBestRecipe(targetName, virtualInv) {
    const itemId = this.getItemId(targetName);
    if (itemId === null) return null;
    const recipes = [...(this.mcData.recipes[itemId] || []), ...woodPlankRecipes(this.mcData, targetName)];
    if (!Array.isArray(recipes) || recipes.length === 0) return null;

    const scored = recipes
      .map((recipe) => ({
        recipe,
        details: this._extractRecipeDetails(recipe),
        score: this._scoreRecipe(targetName, recipe, virtualInv),
      }))
      .filter((entry) => entry.score > -500);

    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score);
    return scored[0];
  }

  /**
   * Plan crafting & smelting for multiple requested items at once:
   * e.g. { iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1 }
   */
  planItems(targets, inventoryMap = {}) {
    const virtualInv = {};
    for (const [k, v] of Object.entries(inventoryMap)) {
      const norm = normalizeMinecraftName(k);
      if (norm && v > 0) {
        virtualInv[norm] = (virtualInv[norm] || 0) + Number(v);
      }
    }

    const state = {
      virtualInv,
      craftingSteps: [],
      smeltingSteps: [],
      missingRawMaterials: {},
      requiresCraftingTable: false,
      requiresFurnace: false,
      fuelNeededItems: 0,
      visiting: new Set(),
    };

    const targetList = Array.isArray(targets)
      ? targets
      : Object.entries(targets).map(([item, count]) => ({ item, count }));

    for (const entry of targetList) {
      const name = normalizeMinecraftName(entry.item);
      const count = Math.max(1, Math.floor(Number(entry.count) || 1));
      this._resolveRequirement(name, count, state);
    }

    // Account for furnace requirement if smelting is needed
    if (state.requiresFurnace) {
      const hasFurnace = (state.virtualInv.furnace || 0) > 0;
      if (!hasFurnace) {
        this._resolveRequirement('furnace', 1, state);
      }
      // Estimate coal equivalent (1 coal smelts 8 items)
      const coalNeeded = Math.ceil(state.fuelNeededItems / 8);
      const heldCoal = (state.virtualInv.coal || 0) + (state.virtualInv.charcoal || 0);
      if (heldCoal < coalNeeded) {
        state.missingRawMaterials.coal =
          (state.missingRawMaterials.coal || 0) + (coalNeeded - heldCoal);
      } else {
        let rem = coalNeeded;
        const useCoal = Math.min(state.virtualInv.coal || 0, rem);
        if (useCoal > 0) {
          state.virtualInv.coal -= useCoal;
          rem -= useCoal;
        }
        if (rem > 0 && (state.virtualInv.charcoal || 0) > 0) {
          state.virtualInv.charcoal -= Math.min(state.virtualInv.charcoal, rem);
        }
      }
    }

    // Account for crafting table requirement if any 3x3 recipe is in plan
    if (state.requiresCraftingTable && (state.virtualInv.crafting_table || 0) === 0) {
      this._resolveRequirement('crafting_table', 1, state);
    }

    // Coalesce smeltingSteps for the same input/output pair into one batch
    const mergedSmelting = new Map();
    for (const step of state.smeltingSteps) {
      const key = `${step.input}->${step.output}`;
      const existing = mergedSmelting.get(key);
      if (existing) {
        existing.count += step.count;
      } else {
        mergedSmelting.set(key, { ...step });
      }
    }

    const canCraftNow =
      Object.keys(state.missingRawMaterials).length === 0 &&
      !state.requiresFurnace;

    return {
      targets: targetList,
      canCraftNow,
      requiresCraftingTable: state.requiresCraftingTable,
      requiresFurnace: state.requiresFurnace,
      smeltingSteps: Array.from(mergedSmelting.values()),
      craftingSteps: state.craftingSteps,
      missingRawMaterials: state.missingRawMaterials,
    };
  }

  _resolveRequirement(itemName, neededCount, state) {
    const have = state.virtualInv[itemName] || 0;
    if (have >= neededCount) {
      state.virtualInv[itemName] = have - neededCount;
      return;
    }

    const missing = neededCount - have;
    state.virtualInv[itemName] = 0;

    if (state.visiting.has(itemName)) {
      state.missingRawMaterials[itemName] = (state.missingRawMaterials[itemName] || 0) + missing;
      return;
    }

    state.visiting.add(itemName);
    try {
      // Check if smelting produces this item (prefer smelting over reverse-block recipes)
      const smeltInputs = SMELTING_SOURCES[itemName];
      if (smeltInputs) {
        state.requiresFurnace = true;
        state.fuelNeededItems += missing;

        // Pick an input already in inventory, or default to primary ore/raw input
        let chosenInput = smeltInputs.find((src) => (state.virtualInv[src] || 0) > 0);
        if (!chosenInput) {
          chosenInput = smeltInputs[0];
        }

        const existingInput = state.virtualInv[chosenInput] || 0;
        if (existingInput >= missing) {
          state.virtualInv[chosenInput] -= missing;
        } else {
          const shortInput = missing - existingInput;
          state.virtualInv[chosenInput] = 0;
          state.missingRawMaterials[chosenInput] =
            (state.missingRawMaterials[chosenInput] || 0) + shortInput;
        }

        state.smeltingSteps.push({
          input: chosenInput,
          output: itemName,
          count: missing,
        });
        return;
      }

      // Try crafting recipe
      const chosen = this._pickBestRecipe(itemName, state.virtualInv);
      if (!chosen) {
        state.missingRawMaterials[itemName] = (state.missingRawMaterials[itemName] || 0) + missing;
        return;
      }

      const { details } = chosen;
      if (details.requiresTable) {
        state.requiresCraftingTable = true;
      }

      const iterations = Math.ceil(missing / details.resultCount);
      const produced = iterations * details.resultCount;
      const surplus = produced - missing;

      for (const [ingName, ingPerCraft] of Object.entries(details.ingredients)) {
        this._resolveRequirement(ingName, ingPerCraft * iterations, state);
      }

      if (surplus > 0) {
        state.virtualInv[itemName] = (state.virtualInv[itemName] || 0) + surplus;
      }

      state.craftingSteps.push({
        item: itemName,
        count: missing,
        craftIterations: iterations,
        producedCount: produced,
        requiresTable: details.requiresTable,
        ingredients: Object.fromEntries(
          Object.entries(details.ingredients).map(([k, v]) => [k, v * iterations])
        ),
      });
    } finally {
      state.visiting.delete(itemName);
    }
  }
}

module.exports = {
  CraftingPlanner,
  SMELTING_SOURCES,
  FUEL_ITEMS,
};
