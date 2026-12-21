'use strict';

// minecraft-data versions can expand a wood tag to just the ordinary log.
// Supply the vanilla single-ingredient variants, using this bot's item IDs.
// craftConfirmed still checks the real server result before accepting output.
function woodPlankRecipes(registry, target) {
  if (!target.endsWith('_planks')) return [];
  const output = registry.itemsByName?.[target];
  if (!output) return [];
  const wood = target.slice(0, -7);
  return ['log', 'wood', 'stem', 'hyphae'].flatMap(suffix => ['', 'stripped_'].flatMap(prefix => {
    const input = registry.itemsByName[`${prefix}${wood}_${suffix}`];
    return input ? [{ ingredients: [input.id], result: { id: output.id, count: 4 } }] : [];
  }));
}

module.exports = { woodPlankRecipes };
