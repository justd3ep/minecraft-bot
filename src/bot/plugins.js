'use strict';

const { pathfinder, Movements } = require('mineflayer-pathfinder');
const { plugin: collectBlock } = require('mineflayer-collectblock');
const { plugin: pvp } = require('mineflayer-pvp');
const { plugin: toolPlugin } = require('mineflayer-tool');
const { isCreative } = require('./creative');
const { installAdaptivePathfinding } = require('./adaptive-pathfinding');
const { attachLearnedRiskCost } = require('./learned-navigation-risk');

const modeMovementListeners = new WeakMap();

// mineflayer-pvp 1.3.2 still registers the deprecated spelling. Adapt only
// its synchronous plugin initialization, preserving the listener and cadence.
function pvpWithPhysicsTick(bot) {
  const on = bot.on;
  const own = Object.getOwnPropertyDescriptor(bot, 'on');
  bot.on = function (event, listener) {
    return on.call(this, event === 'physicTick' ? 'physicsTick' : event, listener);
  };
  try { pvp(bot); }
  finally {
    if (own) Object.defineProperty(bot, 'on', own);
    else delete bot.on;
  }
}

/**
 * Load required Mineflayer plugins onto the bot instance.
 */
function loadBotPlugins(bot) {
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(toolPlugin);
  bot.loadPlugin(collectBlock);
  bot.loadPlugin(pvpWithPhysicsTick);
}

/**
 * Build safety-configured Movements for pathfinding, resource collection, and combat.
 */
function configureBotMovements(bot, { config, memoryManager, logger } = {}) {
  const movements = new Movements(bot);
  const blocksByName = bot.registry?.blocksByName || {};

  movements.canDig = Boolean(config?.safety?.allowBlockBreaking ?? true);
  movements.canOpenDoors = true;
  movements.dontCreateFlow = true;
  movements.dontMineUnderFallingBlock = true;
  movements.allow1by1towers = true;
  movements.allowParkour = true;
  movements.allowSprinting = true;
  movements.allowEntityDetection = true;
  movements.maxDropDown = 4;
  movements.digCost = 2;
  movements.placeCost = 2;
  // Prefer navigating around water rather than wading through rivers/oceans
  movements.liquidCost = 14;
  const riskHook = attachLearnedRiskCost(bot, movements, { memoryManager, config });
  if (bot.pathfinder && typeof bot.pathfinder.getPathFromTo === 'function') {
    bot._syncLearnedRiskCost = riskHook.sync;
  }

  const hazardNames = [
    'lava',
    'flowing_lava',
    'fire',
    'soul_fire',
    'magma_block',
    'cactus',
    'sweet_berry_bush',
    'campfire',
    'soul_campfire',
    'wither_rose',
    'powder_snow',
  ];
  for (const name of hazardNames) {
    if (blocksByName[name]) {
      movements.blocksToAvoid.add(blocksByName[name].id);
    }
  }

  // Protect storage containers, smelting blocks (may hold items), beds, and
  // high-value blocks. Portable crafting_table blocks are only strongly
  // discouraged (cost +25) outside protected zones so a lone table dropped in
  // a pit can be picked back up instead of trapping the bot.
  const protectedBlockNames = [
    'chest',
    'trapped_chest',
    'barrel',
    'ender_chest',
    'furnace',
    'blast_furnace',
    'smoker',
    'enchanting_table',
    'anvil',
    'bed',
  ];
  for (const name of protectedBlockNames) {
    if (blocksByName[name]) {
      movements.blocksCantBreak.add(blocksByName[name].id);
    }
  }

  if (blocksByName.crafting_table) {
    const craftingTableId = blocksByName.crafting_table.id;
    movements.exclusionAreasBreak.push((block) => {
      if (!block || block.type !== craftingTableId) return 0;
      if (memoryManager && !config?.safety?.allowPlayerStructureBreaking && block.position) {
        const check = memoryManager.isProtectedPosition(block.position);
        if (check.protected) return 1000;
      }
      return 25;
    });
  }

  if (memoryManager && !config?.safety?.allowPlayerStructureBreaking) {
    movements.exclusionAreasBreak.push((block) => {
      if (!block || !block.position) return 0;
      const check = memoryManager.isProtectedPosition(block.position);
      return check.protected ? 1000 : 0;
    });
  }

  const survivalScaffolding = [...movements.scafoldingBlocks];
  const applyMode = () => {
    const creative = isCreative(bot);
    movements.canDig = !creative && Boolean(config?.safety?.allowBlockBreaking ?? true);
    movements.allow1by1towers = !creative;
    movements.scafoldingBlocks = creative ? [] : [...survivalScaffolding];
    if (creative) {
      const active = bot.pathfinder.movements;
      if (active) {
        active.canDig = false;
        active.allow1by1towers = false;
        active.scafoldingBlocks = [];
      }
    }
  };
  applyMode();
  const previousModeListener = modeMovementListeners.get(bot);
  if (previousModeListener) bot.removeListener?.('game', previousModeListener);
  bot.on?.('game', applyMode);
  modeMovementListeners.set(bot, applyMode);

  bot.pathfinder.setMovements(movements);
  bot.pathfinder.thinkTimeout = 2000;
  bot.pathfinder.tickTimeout = 40;
  installAdaptivePathfinding(bot);

  if (bot.collectBlock) {
    bot.collectBlock.movements = movements;
  }
  if (bot.pvp) {
    bot.pvp.movements = movements;
    bot.pvp.followRange = 2;
    bot.pvp.attackRange = 3.2;
    bot.pvp.viewDistance = 24;
  }

  if (logger) {
    logger.debug('Configured Mineflayer pathfinder, collectBlock, tool, and pvp plugins.');
  }

  return movements;
}

/**
 * Safely cancel any active pathfinder goal without leaving stopPathing=true
 * armed to abort the next goto() call.
 */
function stopPathfinder(bot) {
  if (!bot) return;
  try {
    if (bot.pathfinder) {
      if (typeof bot.pathfinder.setGoal === 'function') {
        bot.pathfinder.setGoal(null);
      } else if (typeof bot.pathfinder.stop === 'function') {
        bot.pathfinder.stop();
      }
    }
    if (typeof bot.clearControlStates === 'function') {
      bot.clearControlStates();
    }
  } catch (_err) {
    // Best effort stop
  }
}

module.exports = {
  loadBotPlugins,
  configureBotMovements,
  stopPathfinder,
};
