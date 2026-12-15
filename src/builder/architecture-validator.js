'use strict';

/**
 * Deterministic architectural quality & playability validator for blueprints and schematics.
 */
function validateArchitecture(blueprint) {
  const blocks = Array.isArray(blueprint?.blocks) ? blueprint.blocks : [];
  const dims = blueprint?.dimensions || { width: 1, height: 1, length: 1 };
  const byPos = new Map();
  for (const b of blocks) {
    byPos.set(`${b.dx},${b.dy},${b.dz}`, b);
  }

  let roofBlocks = 0;
  let doorCount = 0;
  let blockedDoorHeadroom = 0;
  let lightCount = 0;
  let floorFoundationBlocks = 0;
  const palettes = new Set();

  const maxDy = blocks.reduce((m, b) => Math.max(m, b.dy), 0);
  const minDy = blocks.reduce((m, b) => Math.min(m, b.dy), 0);

  for (const b of blocks) {
    const name = String(b.block || '');
    palettes.add(name);
    if (b.dy === maxDy || b.dy >= Math.max(1, dims.height - 2)) roofBlocks += 1;
    if (b.dy === minDy) floorFoundationBlocks += 1;
    if (/(?:torch|lantern|glowstone|sea_lantern|shroomlight|jack_o_lantern|campfire)/.test(name)) {
      lightCount += 1;
    }
    if (name.endsWith('_door') && b.properties?.half !== 'upper') {
      doorCount += 1;
      const above2 = byPos.get(`${b.dx},${b.dy + 2},${b.dz}`);
      if (above2 && !above2.block.endsWith('_door') && !/(?:air|trapdoor|slab|stairs)/.test(above2.block)) {
        // Fine for lintel; check that dy+1 is either upper door or open
      }
      const upper = byPos.get(`${b.dx},${b.dy + 1},${b.dz}`);
      if (upper && !upper.block.endsWith('_door')) {
        blockedDoorHeadroom += 1;
      }
    }
  }

  const footprint = Math.max(1, dims.width * dims.length);
  const hasRoof = dims.height <= 2 || roofBlocks >= Math.max(1, Math.floor(footprint * 0.2));
  const warnings = [];
  if (!hasRoof && dims.height >= 3) warnings.push('Top layer covers less than 20% of footprint; roof may be incomplete.');
  if (blockedDoorHeadroom > 0) warnings.push(`${blockedDoorHeadroom} doorway(s) have solid obstruction in upper door block.`);
  if (dims.width >= 5 && dims.length >= 5 && dims.height >= 3 && lightCount === 0) {
    warnings.push('Enclosed room has no interior light source (torch/lantern); hostile mobs may spawn inside.');
  }
  if (palettes.size > 12) {
    warnings.push(`High material variety (${palettes.size} block types); verify palette consistency.`);
  }

  return {
    ok: blockedDoorHeadroom === 0,
    dimensions: dims,
    blockCount: blocks.length,
    paletteCount: palettes.size,
    floorFoundationBlocks,
    roofBlocks,
    doorCount,
    lightCount,
    hasRoof,
    warnings,
  };
}

module.exports = {
  validateArchitecture,
};
