'use strict';

// Adapted concepts from oDilan AutoBuild 2.0.1 (user-provided JAR):
// orderedBuildBlocks, tick budget, pauseMissing and matchesPlacedState.
// See docs/autobuild-adaptation.md for the server-mod / Mineflayer boundary.
const { Vec3 } = require('vec3');

const { normalizeMinecraftName } = require('../utils/validation');

const CARDINAL_DIRS = [
  ['north', 0, -1],
  ['south', 0, 1],
  ['east', 1, 0],
  ['west', -1, 0],
];

const HORIZONTAL_DIRECTIONAL_EXACT = new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'furnace',
  'blast_furnace',
  'smoker',
  'barrel',
  'loom',
  'stonecutter',
  'lectern',
  'grindstone',
  'bell',
  'observer',
  'dispenser',
  'dropper',
  'piston',
  'sticky_piston',
  'carved_pumpkin',
  'jack_o_lantern',
  'beehive',
  'bee_nest',
  'repeater',
  'comparator',
]);

function isHorizontalDirectionalBlock(blockName) {
  const n = normalizeMinecraftName(blockName);
  if (!n) return false;
  return (
    HORIZONTAL_DIRECTIONAL_EXACT.has(n) ||
    /_(stairs|door|fence_gate|trapdoor|bed|glazed_terracotta)$/.test(n)
  );
}

const STAIR_SUPPORT_EXACT = {
  stone_brick_stairs: 'stone_bricks',
  mossy_stone_brick_stairs: 'mossy_stone_bricks',
  deepslate_brick_stairs: 'deepslate_bricks',
  deepslate_tile_stairs: 'deepslate_tiles',
  mud_brick_stairs: 'mud_bricks',
  nether_brick_stairs: 'nether_bricks',
  red_nether_brick_stairs: 'red_nether_bricks',
  polished_blackstone_brick_stairs: 'polished_blackstone_bricks',
  end_stone_brick_stairs: 'end_stone_bricks',
  quartz_stairs: 'quartz_block',
  smooth_quartz_stairs: 'smooth_quartz',
  purpur_stairs: 'purpur_block',
  prismarine_brick_stairs: 'prismarine_bricks',
  brick_stairs: 'bricks',
  bamboo_mosaic_stairs: 'bamboo_mosaic',
  resin_brick_stairs: 'resin_bricks',
};

function stairSupportBlock(stairsBlock, registry = null) {
  const clean = normalizeMinecraftName(stairsBlock);
  if (!clean.endsWith('_stairs')) return clean;
  if (STAIR_SUPPORT_EXACT[clean]) return STAIR_SUPPORT_EXACT[clean];
  const stem = clean.slice(0, -'_stairs'.length);
  const blocks = registry?.blocksByName;
  const candidates = [`${stem}_planks`, stem, `${stem}s`, `${stem}_block`];
  if (blocks) {
    for (const candidate of candidates) {
      if (blocks[candidate]) return candidate;
    }
  }
  if (/^(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|crimson|warped|pale_oak)$/.test(stem)) {
    return `${stem}_planks`;
  }
  return stem;
}

function readNeighborCell(bot, pos, plannedMap = null) {
  const key = `${pos.x},${pos.y},${pos.z}`;
  const planned = plannedMap?.get?.(key);
  if (planned) {
    const name = normalizeMinecraftName(planned.block);
    const empty = !name || ['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'snow'].includes(name);
    return {
      name,
      facing: planned.facing || null,
      boundingBox: empty ? 'empty' : 'block',
    };
  }
  const blk = bot?.blockAt?.(pos);
  if (!blk) return { name: 'air', facing: null, boundingBox: 'empty' };
  return {
    name: normalizeMinecraftName(blk.name),
    facing: blk.getProperties?.()?.facing || null,
    boundingBox: blk.boundingBox || 'empty',
  };
}

/**
 * Choose a clean cardinal facing for horizontal directional blocks (chests, furnaces, doors, etc.)
 * so paired chests stay aligned and station fronts face open space instead of walls.
 */
function inferDefaultFacing(bot, targetPos, blockName, plannedMap = null) {
  const clean = normalizeMinecraftName(blockName);
  if (!isHorizontalDirectionalBlock(clean) || !targetPos) return null;
  const base = targetPos.floored ? targetPos.floored() : new Vec3(Math.floor(targetPos.x), Math.floor(targetPos.y), Math.floor(targetPos.z));

  // Align paired chests/trapped_chests with any neighboring chest whose front is clear.
  if (clean === 'chest' || clean === 'trapped_chest' || clean === 'ender_chest') {
    for (const [, dx, dz] of CARDINAL_DIRS) {
      const adj = readNeighborCell(bot, base.offset(dx, 0, dz), plannedMap);
      if (adj.name === clean && ['north', 'south', 'east', 'west'].includes(adj.facing)) {
        const frontVec = CARDINAL_DIRS.find(([d]) => d === adj.facing);
        if (frontVec) {
          const front = readNeighborCell(bot, base.offset(frontVec[1], 0, frontVec[2]), plannedMap);
          if (front.boundingBox !== 'block') return adj.facing;
        }
      }
    }
  }

  const botPos = bot?.entity?.position;
  let bestDir = 'south';
  let bestScore = -Infinity;

  for (const [dir, dx, dz] of CARDINAL_DIRS) {
    const front = readNeighborCell(bot, base.offset(dx, 0, dz), plannedMap);
    const frontHead = readNeighborCell(bot, base.offset(dx, 1, dz), plannedMap);
    const back = readNeighborCell(bot, base.offset(-dx, 0, -dz), plannedMap);

    let score = 0;
    if (front.boundingBox === 'block') score -= 10;
    else if (frontHead.boundingBox === 'block') score -= 4;
    else score += 6;

    if (back.boundingBox === 'block' && back.name !== clean) {
      score += 4;
    }

    if (clean === 'chest' || clean === 'trapped_chest' || clean === 'furnace' || clean === 'blast_furnace' || clean === 'smoker') {
      const sideA = readNeighborCell(bot, base.offset(dz, 0, dx), plannedMap);
      const sideB = readNeighborCell(bot, base.offset(-dz, 0, -dx), plannedMap);
      if (sideA.name === clean || sideB.name === clean) score += 1.5;
    }

    // Gentle tie-breaker toward the open player side when front/back are both open grass.
    if (botPos) {
      const toBotX = botPos.x - (base.x + 0.5);
      const toBotZ = botPos.z - (base.z + 0.5);
      const len = Math.hypot(toBotX, toBotZ) || 1;
      const dot = (toBotX / len) * dx + (toBotZ / len) * dz;
      score += dot * 0.5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestDir = dir;
    }
  }

  return bestDir;
}

function orderBuildBlocks(blocks) {
  return [...blocks].sort((a, b) => {
    const late = s => /(^|_)chain$/.test(s.block) ? 100 : (s.phase || 0);
    return late(a) - late(b) || a.dy - b.dy || a.dz - b.dz ||
      ((a.dz & 1) ? b.dx - a.dx : a.dx - b.dx);
  });
}

function sleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function placeWithState(bot, reference, face, step, properties, { abortSignal } = {}) {
  const options = { swingArm: 'right' };
  const facing = properties.facing;
  const blockName = normalizeMinecraftName(step?.block || '');
  const hasHorizontalFacing = ['north', 'south', 'east', 'west'].includes(facing);
  const hasVerticalFacing = ['up', 'down'].includes(facing);
  if ((hasHorizontalFacing || hasVerticalFacing) && bot.look) {
    let targetYaw = bot.entity?.yaw ?? 0;
    let targetPitch = 0;
    if (hasHorizontalFacing) {
      // Vanilla stairs, doors, beds, gates, repeaters, and comparators follow player look.
      // Most other horizontal blocks (chests, furnaces, barrels, trapdoors, etc.) face toward the player.
      const same = /_(stairs|door|fence_gate|bed)$/.test(blockName) || ['repeater', 'comparator'].includes(blockName);
      const yaw = { north: 0, south: Math.PI, east: -Math.PI / 2, west: Math.PI / 2 }[facing];
      let rawYaw = yaw + (same ? 0 : Math.PI);
      while (rawYaw > Math.PI) rawYaw -= 2 * Math.PI;
      while (rawYaw <= -Math.PI) rawYaw += 2 * Math.PI;
      targetYaw = rawYaw;
    } else {
      targetPitch = facing === 'up' ? -Math.PI / 2 : Math.PI / 2;
    }
    await bot.look(targetYaw, targetPitch, true);
    // A forced look updates local yaw immediately, but Mineflayer sends the
    // rotation on its next physics tick. Wait before sending use_item_on.
    if (bot.waitForTicks) {
      let timer, onAbort;
      try {
        await Promise.race([
          bot.waitForTicks(1),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('Rotation was not synchronized before placement.'), { code: 'LOOK_NOT_SYNCHRONIZED' })), 1000);
            onAbort = () => reject(Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' }));
            abortSignal?.addEventListener('abort', onAbort, { once: true });
            if (abortSignal?.aborted) onAbort();
          }),
        ]);
      } finally {
        clearTimeout(timer); abortSignal?.removeEventListener('abort', onAbort);
      }
    }
    options.forceLook = 'ignore'; // placeBlock otherwise turns back toward the clicked face.
  }
  const half = properties.half || properties.type;
  if (half === 'top' || half === 'bottom') options.half = half;
  if (abortSignal?.aborted) throw Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' });
  const support = checkFixtureSupport(bot, reference.position.plus(face), step.block);
  if (!support.ok) throw Object.assign(new Error(support.reason), { code: support.errorCode });
  const interactive = /(?:chest|furnace|smoker|barrel|crafting_table|anvil|lectern|loom|stonecutter|_door|_trapdoor|_fence_gate|_button)$/.test(reference.name || '');
  const wasSneaking = bot.getControlState?.('sneak') ?? bot.controlState?.sneak ?? false;
  try {
    if (interactive) bot.setControlState?.('sneak', true);
    if (bot._placeBlockWithOptions) await bot._placeBlockWithOptions(reference, face, options);
    else await bot.placeBlock(reference, face);
  } finally {
    if (interactive) bot.setControlState?.('sneak', wasSneaking);
  }
}

function checkFixtureSupport(bot, target, blockName) {
  if (!/^(?:crafting_table|(?:trapped_|ender_)?chest|(?:blast_)?furnace|smoker|barrel|(?:chipped_|damaged_)?anvil)$/.test(blockName || '')) return { ok: true };
  const below = bot.blockAt(target.offset(0, -1, 0));
  return below && below.boundingBox === 'block'
    ? { ok: true }
    : { ok: false, errorCode: 'FIXTURE_SUPPORT_MISSING', reason: `${blockName} at (${target.x},${target.y},${target.z}) has no supporting floor below. Place it on a verified floor; a nearby wall is not floor support.` };
}

function snapshotBlock(block) {
  return block ? { name: block.name, properties: { ...(block.getProperties?.() || {}) } } : null;
}

function clickWithinReach(bot, reference, face, reach = 4.5) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const hit = reference.position.plus(new Vec3(0.5, 0.5, 0.5)).plus(face.scaled(0.5));
  return eye.distanceTo(hit) <= reach;
}

const NON_DOOR_SUPPORT_NAME = /(?:_stairs|_slab|_door|_fence|_fence_gate|_wall|_trapdoor|_bed|_carpet|_button|_pressure_plate|_pane)$/;
const NON_DOOR_SUPPORT_EXACT = new Set(['iron_bars', 'chest', 'trapped_chest', 'ender_chest', 'ladder', 'torch', 'wall_torch', 'lantern', 'soul_lantern', 'scaffolding']);

/** Verify a Minecraft door target has full solid support below (y-1) and open headroom above (y+1). */
function checkDoorPlacement(bot, pos, blockName) {
  const clean = normalizeMinecraftName(blockName);
  if (!clean || (!clean.endsWith('_door') && clean !== 'iron_door')) return { ok: true };
  if (!bot?.blockAt) return { ok: true };
  const below = bot.blockAt(pos.offset(0, -1, 0));
  const belowName = normalizeMinecraftName(below?.name || '');
  if (!below || below.boundingBox !== 'block' || NON_DOOR_SUPPORT_NAME.test(belowName) || NON_DOOR_SUPPORT_EXACT.has(belowName)) {
    const found = belowName || 'unloaded';
    return {
      ok: false,
      errorCode: 'DOOR_SUPPORT_INVALID',
      reason: `Cannot place ${clean} at (${pos.x}, ${pos.y}, ${pos.z}): block directly below at (${pos.x}, ${pos.y - 1}, ${pos.z}) is ${found}. Doors require a full solid support block underneath (never stairs or slabs).`,
    };
  }
  const above = bot.blockAt(pos.offset(0, 1, 0));
  if (above && above.boundingBox === 'block') {
    return {
      ok: false,
      errorCode: 'DOOR_HEADROOM_BLOCKED',
      reason: `Cannot place ${clean} at (${pos.x}, ${pos.y}, ${pos.z}): upper door half (${pos.x}, ${pos.y + 1}, ${pos.z}) is occupied by ${above.name}.`,
    };
  }
  return { ok: true };
}

module.exports = {
  orderBuildBlocks,
  sleep,
  placeWithState,
  snapshotBlock,
  clickWithinReach,
  checkDoorPlacement,
  checkFixtureSupport,
  isHorizontalDirectionalBlock,
  inferDefaultFacing,
  stairSupportBlock,
};
