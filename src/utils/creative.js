'use strict';

const { normalizeMinecraftName } = require('./validation');
const { isCreative, ensureBuildItem } = require('../bot/creative');



function isCreativeMode(bot) {
  return isCreative(bot);
}

function isNonSurvivalMode(bot) {
  const mode = String(bot?.game?.gameMode || '').toLowerCase();
  return isCreative(bot) || mode === 'spectator' || bot?.game?.gameMode === 3;
}

// Compatibility API for crafting and interactions. Retain supplied stacks.
async function ensureCreativeItem(bot, name, count = 64) {
  if (!isCreative(bot) || !name) return null;
  return ensureBuildItem(bot, name, { retain: true, count });
}

/**
 * Bulk-provision a map of `{ itemName: requiredCount }` when in Creative Mode.
 */
async function ensureCreativeMaterials(bot, requiredCounts = {}) {
  if (!isCreativeMode(bot) || !requiredCounts || typeof requiredCounts !== 'object') {
    return { provisioned: {}, skipped: true };
  }
  const provisioned = {};
  for (const [rawName, needed] of Object.entries(requiredCounts)) {
    const clean = normalizeMinecraftName(rawName);
    const count = Math.max(1, Number(needed) || 1);
    if (!clean) continue;
    const supplied = await ensureCreativeItem(bot, clean, Math.min(64, count));
    if (supplied) {
      provisioned[clean] = supplied.count || count;
    }
  }
  return { provisioned, skipped: false };
}

module.exports = {
  isCreativeMode,
  isNonSurvivalMode,
  ensureCreativeItem,
  ensureCreativeMaterials,
};
