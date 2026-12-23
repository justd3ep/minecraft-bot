'use strict';

const { isFoliageRoofBlock } = require('../utils/blocks');

const VILLAGE_BIOMES = new Set(['plains', 'sunflower_plains', 'savanna', 'desert', 'taiga', 'snowy_plains']);
const FOREST_BIOME = /forest|grove|taiga|jungle/;
const CAVE_BIOMES = new Set(['lush_caves', 'dripstone_caves', 'deep_dark']);
const BIOME_CACHE_TTL_MS = 1500;
const biomeCache = new WeakMap();

/**
 * Shared solid-roof detector ignoring trees/foliage so dense forest canopies
 * or servers reporting skyLight=0 in daylight are not misclassified as caves.
 */
function hasCaveRoof(bot, position, { maxDy = 14 } = {}) {
  if (!position || typeof bot.blockAt !== 'function') return false;
  const feet = position.floored();
  let solidAbove = 0;
  for (let dy = 2; dy <= maxDy; dy++) {
    const above = bot.blockAt(feet.offset(0, dy, 0), false);
    if (!above || above.boundingBox !== 'block') continue;
    if (isFoliageRoofBlock(above.name)) continue;
    if (++solidAbove >= 2) return true;
  }
  return false;
}

function isInCave(bot, position = bot.entity?.position) {
  if (!position || typeof bot.blockAt !== 'function') return false;
  const block = bot.blockAt(position.floored(), false);
  if (typeof block?.skyLight !== 'number' || block.skyLight > 2) return false;
  return hasCaveRoof(bot, position);
}

function biomeAt(bot, position = bot.entity?.position) {
  if (!position || !bot.blockAt) return null;
  const isDefaultPos = position === bot.entity?.position;
  const feet = position.floored();
  const dim = bot.game?.dimension || '';
  if (isDefaultPos) {
    const cached = biomeCache.get(bot);
    const key = `${dim}:${Math.floor(feet.x / 2)},${Math.floor(feet.y / 2)},${Math.floor(feet.z / 2)}`;
    if (cached && cached.key === key && Date.now() - cached.at < BIOME_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  const block = bot.blockAt(feet, false);
  if (!block) return null; // An unloaded chunk's default biome ID is not a reading.
  const idFromBlock = block.biome?.id;
  const idFromWorld = Number.isInteger(idFromBlock) ? idFromBlock :
    (block.biome?.name ? null : bot.world?.getBiome?.(feet));
  const name = bot.registry?.biomes?.[idFromWorld]?.name || block.biome?.name;
  if (!name) return null;
  const id = name.replace(/^minecraft:/, '');
  const overworld = /^(?:minecraft:)?overworld$/.test(dim);
  const lowSky = typeof block.skyLight === 'number' && block.skyLight <= 2;
  const value = {
    name: id,
    forest: FOREST_BIOME.test(id),
    village: VILLAGE_BIOMES.has(id),
    underground: overworld && (CAVE_BIOMES.has(id) || (lowSky && (position.y < 50 || hasCaveRoof(bot, feet, { maxDy: 16 })))),
  };
  if (isDefaultPos) {
    const key = `${dim}:${Math.floor(feet.x / 2)},${Math.floor(feet.y / 2)},${Math.floor(feet.z / 2)}`;
    biomeCache.set(bot, { key, at: Date.now(), value });
  }
  return value;
}

// Sample only loaded nearby chunks. This does not request terrain or run A*.
function nearbyBiomes(bot) {
  const origin = bot.entity?.position;
  if (!origin) return [];
  const found = new Set();
  for (const [x, z] of [[0, 0], [16, 0], [-16, 0], [0, 16], [0, -16], [16, 16], [-16, 16], [16, -16], [-16, -16]]) {
    const biome = biomeAt(bot, origin.offset(x, 0, z));
    if (biome) found.add(biome.name);
  }
  return [...found];
}

module.exports = { biomeAt, nearbyBiomes, hasCaveRoof, isInCave };
