'use strict';

const VILLAGE_BIOMES = new Set(['plains', 'sunflower_plains', 'savanna', 'desert', 'taiga', 'snowy_plains']);
const FOREST_BIOME = /forest|grove|taiga|jungle/;
const CAVE_BIOMES = new Set(['lush_caves', 'dripstone_caves', 'deep_dark']);

function biomeAt(bot, position = bot.entity?.position) {
  if (!position || !bot.blockAt) return null;
  const feet = position.floored();
  const block = bot.blockAt(feet, false);
  if (!block) return null; // An unloaded chunk's default biome ID is not a reading.
  const idFromBlock = block.biome?.id;
  const idFromWorld = Number.isInteger(idFromBlock) ? idFromBlock :
    (block.biome?.name ? null : bot.world?.getBiome?.(feet));
  const name = bot.registry?.biomes?.[idFromWorld]?.name || block.biome?.name;
  if (!name) return null;
  const id = name.replace(/^minecraft:/, '');
  const overworld = /^(?:minecraft:)?overworld$/.test(bot.game?.dimension || '');
  return {
    name: id,
    forest: FOREST_BIOME.test(id),
    village: VILLAGE_BIOMES.has(id),
    underground: overworld && (CAVE_BIOMES.has(id) || (position.y < 50 && typeof block.skyLight === 'number' && block.skyLight <= 2)),
  };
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

module.exports = { biomeAt, nearbyBiomes };
