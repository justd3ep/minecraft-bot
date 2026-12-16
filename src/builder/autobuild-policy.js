'use strict';

// Adapted concepts from oDilan AutoBuild 2.0.1 (user-provided JAR):
// orderedBuildBlocks, tick budget, pauseMissing and matchesPlacedState.
// Mineflayer places through normal inventory and movement APIs.
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');

const CARDINAL_DIRS = [
  ['north', 0, -1],
  ['south', 0, 1],
  ['east', 1, 0],
  ['west', -1, 0],
];

const HORIZONTAL_DIRECTIONAL_EXACT = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'furnace', 'blast_furnace',
  'smoker', 'barrel', 'loom', 'stonecutter', 'lectern', 'grindstone',
  'bell', 'observer', 'dispenser', 'dropper', 'piston', 'sticky_piston',
  'carved_pumpkin', 'jack_o_lantern', 'beehive', 'bee_nest', 'repeater', 'comparator',
  'campfire', 'soul_campfire',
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
    return { name, facing: planned.facing || null, boundingBox: empty ? 'empty' : 'block' };
  }
  const blk = bot?.blockAt?.(pos);
  if (!blk) return { name: 'air', facing: null, boundingBox: 'empty' };
  return {
    name: normalizeMinecraftName(blk.name),
    facing: blk.getProperties?.()?.facing || null,
    boundingBox: blk.boundingBox || 'empty',
  };
}

function inferDefaultFacing(bot, targetPos, blockName, plannedMap = null) {
  const clean = normalizeMinecraftName(blockName);
  if (!isHorizontalDirectionalBlock(clean) || !targetPos) return null;
  const base = targetPos.floored ? targetPos.floored() : new Vec3(Math.floor(targetPos.x), Math.floor(targetPos.y), Math.floor(targetPos.z));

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

    if (back.boundingBox === 'block' && back.name !== clean) score += 4;

    if (clean === 'chest' || clean === 'trapped_chest' || clean === 'furnace' || clean === 'blast_furnace' || clean === 'smoker') {
      const sideA = readNeighborCell(bot, base.offset(dz, 0, dx), plannedMap);
      const sideB = readNeighborCell(bot, base.offset(-dz, 0, -dx), plannedMap);
      if (sideA.name === clean || sideB.name === clean) score += 1.5;
    }

    if (botPos) {
      const toBotX = botPos.x - (base.x + 0.5);
      const toBotZ = botPos.z - (base.z + 0.5);
      const len = Math.hypot(toBotX, toBotZ) || 1;
      score += ((toBotX / len) * dx + (toBotZ / len) * dz) * 0.5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestDir = dir;
    }
  }
  return bestDir;
}

const DIRT_SUBSTRATES = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud', 'moss_block', 'farmland',
]);
const SAND_SUBSTRATES = new Set(['sand', 'red_sand']);
const SUGAR_CANE_SUBSTRATES = new Set([...DIRT_SUBSTRATES, ...SAND_SUBSTRATES, 'sugar_cane']);
const CACTUS_SUBSTRATES = new Set([...SAND_SUBSTRATES, 'cactus']);
const BAMBOO_SUBSTRATES = new Set([...DIRT_SUBSTRATES, ...SAND_SUBSTRATES, 'gravel', 'bamboo', 'bamboo_sapling']);

const PLANT_BLOCKS = new Set([
  'azalea', 'flowering_azalea', 'dead_bush', 'sweet_berry_bush', 'fern', 'large_fern',
  'short_grass', 'tall_grass', 'short_dry_grass', 'tall_dry_grass',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy',
  'cornflower', 'lily_of_the_valley', 'wither_rose', 'sunflower', 'lilac',
  'rose_bush', 'peony', 'pink_petals', 'wildflowers', 'torchflower', 'pitcher_plant',
  'brown_mushroom', 'red_mushroom', 'wheat', 'carrots', 'potatoes', 'beetroots',
]);

const FLOOR_ONLY_FIXTURES = new Set([
  'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'torch', 'soul_torch', 'redstone_torch', 'flower_pot', 'snow',
]);

const INTERACTIVE_BLOCKS = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'barrel', 'furnace', 'blast_furnace',
  'smoker', 'crafting_table', 'lever', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'hopper', 'dispenser', 'dropper', 'repeater', 'comparator', 'daylight_detector',
  'note_block', 'campfire', 'soul_campfire', 'bell', 'lectern', 'enchanting_table',
  'stonecutter', 'cartography_table', 'fletching_table', 'grindstone', 'loom',
  'smithing_table', 'beacon', 'jukebox', 'respawn_anchor', 'shulker_box',
  'chiseled_bookshelf', 'crafter',
]);

function isInteractiveBlock(blockName) {
  const clean = String(blockName || '').replace(/^minecraft:/, '').replace(/\[.*\]$/, '').toLowerCase();
  if (!clean) return false;
  if (INTERACTIVE_BLOCKS.has(clean)) return true;
  return (
    clean.endsWith('_door') ||
    clean.endsWith('_trapdoor') ||
    clean.endsWith('_fence_gate') ||
    clean.endsWith('_button') ||
    clean.endsWith('_bed') ||
    clean.endsWith('_shulker_box')
  );
}

async function placeBlockSafely(bot, reference, face, { options = null, usePlaceOptions = false } = {}) {
  const needsSneak = isInteractiveBlock(reference?.name) && typeof bot?.setControlState === 'function';
  if (needsSneak) {
    try {
      bot.setControlState('sneak', true);
    } catch (_e) {
      // Ignore if mock doesn't support control state
    }
  }
  try {
    if ((usePlaceOptions || typeof bot.placeBlock !== 'function') && bot._placeBlockWithOptions) {
      await bot._placeBlockWithOptions(reference, face, options || { swingArm: 'right' });
    } else {
      await bot.placeBlock(reference, face);
    }
  } finally {
    if (needsSneak) {
      try {
        bot.setControlState('sneak', false);
      } catch (_e) {
        // Ignore cleanup failure
      }
    }
  }
}

function getSupportConstraint(blockName, properties = {}) {
  const clean = String(blockName || '').replace(/^minecraft:/, '').replace(/\[.*\]$/, '').toLowerCase();
  if (!clean) return { bottomOnly: false, validBaseBlocks: null, phase: 0 };
  const isLantern = clean === 'lantern' || clean === 'soul_lantern' || clean === 'copper_lantern';
  if (/(^|_)chain$/.test(clean) || (isLantern && String(properties?.hanging) === 'true')) {
    return { bottomOnly: false, ceilingOnly: isLantern, ceilingOrFloorOnly: !isLantern, validBaseBlocks: null, phase: 100 };
  }
  if (isLantern && properties?.hanging === undefined) {
    return { bottomOnly: false, ceilingOnly: false, ceilingOrFloorOnly: true, validBaseBlocks: null, phase: 95 };
  }
  if (clean === 'sugar_cane') {
    return { bottomOnly: true, validBaseBlocks: SUGAR_CANE_SUBSTRATES, phase: 92 };
  }
  if (clean === 'cactus') {
    return { bottomOnly: true, validBaseBlocks: CACTUS_SUBSTRATES, phase: 92 };
  }
  if (clean === 'bamboo' || clean === 'bamboo_sapling') {
    return { bottomOnly: true, validBaseBlocks: BAMBOO_SUBSTRATES, phase: 92 };
  }
  if (PLANT_BLOCKS.has(clean) || clean.endsWith('_sapling')) {
    return { bottomOnly: true, validBaseBlocks: DIRT_SUBSTRATES, phase: 92 };
  }
  if (
    FLOOR_ONLY_FIXTURES.has(clean) ||
    clean.startsWith('potted_') ||
    clean.endsWith('_door') ||
    clean.endsWith('_bed') ||
    clean.endsWith('_carpet') ||
    clean.endsWith('_pressure_plate') ||
    (isLantern && String(properties?.hanging) === 'false')
  ) {
    return { bottomOnly: true, validBaseBlocks: null, phase: 90 };
  }
  return { bottomOnly: false, validBaseBlocks: null, phase: 0 };
}

function isCeilingAnchorBlock(block) {
  if (!block) return false;
  if (block.boundingBox === 'block') return true;
  const name = String(block.name || '').replace(/^minecraft:/, '').toLowerCase();
  return /_(?:fence|slab|wall|stairs)$|^chain$/.test(name);
}

// Offsets point from the destination to the support. Mineflayer clicks the
// opposite face. Restrict supports before pathfinding so the goal and click agree.
function placementGoal(bot, target, props, block) {
  if (!bot.world?.getBlock || !bot.world.raycast) return null;
  const half = props.half || props.type;
  const support = getSupportConstraint(block, props);
  const faces = [new Vec3(0,-1,0), new Vec3(0,1,0), new Vec3(1,0,0),
    new Vec3(-1,0,0), new Vec3(0,0,1), new Vec3(0,0,-1)].filter(dir => {
    if (support.ceilingOnly) return dir.y === 1;
    if (support.ceilingOrFloorOnly) return dir.y === -1 || dir.y === 1;
    if (support.bottomOnly || block.endsWith('_door') || block.endsWith('_bed')) return dir.y === -1;
    if (props.axis && /_(log|wood|stem|hyphae|pillar)$/.test(block)) return !!dir[props.axis];
    if (half === 'top' && dir.y < 0) return false;
    if (half === 'bottom' && dir.y > 0) return false;
    return true;
  });
  const goal = new goals.GoalPlaceBlock(target, bot.world, { faces, range: 4.5, LOS: true });
  // The half describes the destination. Vertical clicks use the opposite
  // surface of the supporting block, so only adjust horizontal clicks.
  if (half === 'top' || half === 'bottom') {
    for (const [dir, hit, ref] of goal.facesPos) {
      if (!dir.y) hit.y = ref.y + (half === 'top' ? 0.75 : 0.25);
    }
  }
  return goal;
}

function visibleReference(bot, goal, blockName = null, properties = {}) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const hit = goal.getFaceAndRef(eye);
  if (!hit) return null;
  const referenceBlock = bot.blockAt(hit.ref);
  if (!referenceBlock) return null;
  const support = getSupportConstraint(blockName, properties);
  if (support.validBaseBlocks) {
    if (hit.face.y !== -1) return null;
    const baseName = String(referenceBlock.name || '').replace(/^minecraft:/, '').toLowerCase();
    if (!support.validBaseBlocks.has(baseName)) return null;
  } else if (referenceBlock.boundingBox === 'empty') {
    const allowedCeiling = (support.ceilingOnly || support.ceilingOrFloorOnly) && hit.face.y === 1 && isCeilingAnchorBlock(referenceBlock);
    if (!allowedCeiling) return null;
  }
  return { referenceBlock, faceVector: hit.face.scaled(-1), delta: hit.to.minus(hit.ref) };
}

function orderBuildBlocks(blocks) {
  return [...blocks].sort((a, b) => {
    const late = s => s.phase || getSupportConstraint(s.block, s.properties).phase || 0;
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

async function placeWithState(bot, reference, face, step, properties = {}, deltaOrOptions = null, placementOptions = {}) {
  const delta = deltaOrOptions && Number.isFinite(deltaOrOptions.x) && Number.isFinite(deltaOrOptions.y)
    ? deltaOrOptions : null;
  const abortSignal = delta ? placementOptions.abortSignal : deltaOrOptions?.abortSignal || placementOptions.abortSignal;
  const props = properties && typeof properties === 'object' ? properties : parseBlockProps(step);
  const options = { swingArm: 'right' };
  const half = props.half || props.type;
  if (delta) {
    options.delta = delta;
  } else if ((half === 'top' || half === 'bottom') && face && face.y === 0) {
    options.delta = new Vec3(0.5, half === 'top' ? 0.75 : 0.25, 0.5);
  }
  const facing = props.facing;
  const blockName = String(step?.block || '');
  if (facing && bot.look) {
    if (facing === 'up' || facing === 'down') {
      const yaw = bot.entity?.yaw ?? 0;
      const pitch = facing === 'up' ? -Math.PI / 2 : Math.PI / 2;
      await bot.look(yaw, pitch, true);
      options.forceLook = 'ignore';
    } else if (['north', 'south', 'east', 'west'].includes(facing)) {
      // Vanilla stairs, doors, fence gates, and beds align with look direction.
      // Most functional/orientable blocks (furnaces, chests, dispensers, observers, trapdoors) face toward the player.
      const same = /_(stairs|door|fence_gate|bed)$/.test(blockName) || ['repeater', 'comparator', 'campfire', 'soul_campfire'].includes(blockName);
      const yaw = { north: 0, south: Math.PI, east: -Math.PI / 2, west: Math.PI / 2 }[facing];
      let rawYaw = yaw + (same ? 0 : Math.PI);
      while (rawYaw > Math.PI) rawYaw -= 2 * Math.PI;
      while (rawYaw <= -Math.PI) rawYaw += 2 * Math.PI;
      await bot.look(rawYaw, 0, true);
      options.forceLook = 'ignore'; // placeBlock otherwise turns back toward the clicked face.
    }
    // Mineflayer updates local yaw before the server receives its rotation
    // packet. Wait one tick before placing blocks whose state follows yaw.
    if (bot.waitForTicks) {
      let timer;
      let onAbort;
      try {
        await Promise.race([
          bot.waitForTicks(1),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('Rotation did not reach the server.'), { code: 'LOOK_NOT_SYNCHRONIZED' })), 1000);
            onAbort = () => reject(Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' }));
            abortSignal?.addEventListener('abort', onAbort, { once: true });
            if (abortSignal?.aborted) onAbort();
          }),
        ]);
      } finally {
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
      }
    }
  }
  if (half === 'top' || half === 'bottom') options.half = half;
  if (abortSignal?.aborted) throw Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' });
  const support = checkFixtureSupport(bot, reference.position.plus(face), step.block);
  if (!support.ok) throw Object.assign(new Error(support.reason), { code: support.errorCode });
  await placeBlockSafely(bot, reference, face, {
    options,
    usePlaceOptions: Boolean(bot._placeBlockWithOptions),
  });

  if (props.open === 'true' && typeof bot.activateBlock === 'function' && reference?.position && face) {
    const targetPos = reference.position.plus(face);
    const live = bot.blockAt?.(targetPos);
    const liveProps = live?.getProperties?.() || {};
    if (live && live.name === blockName && liveProps.open === false) {
      try {
        await bot.activateBlock(live);
      } catch (_err) {
        // Best-effort open state toggle
      }
    }
  }
}

function checkFixtureSupport(bot, target, blockName) {
  if (!/^(?:crafting_table|(?:trapped_|ender_)?chest|(?:blast_)?furnace|smoker|barrel|(?:chipped_|damaged_)?anvil)$/.test(blockName || '')) return { ok: true };
  const below = bot.blockAt(target.offset(0, -1, 0));
  return below && below.boundingBox === 'block'
    ? { ok: true }
    : { ok: false, errorCode: 'FIXTURE_SUPPORT_MISSING', reason: `${blockName} at (${target.x},${target.y},${target.z}) has no supporting floor below. Place it on a verified floor; a nearby wall is not floor support.` };
}

function parseBlockProps(step) {
  const body = String(step?.rawBlockState || '').match(/\[([^\]]+)\]/)?.[1];
  const parsed = body ? Object.fromEntries(body.split(',').map((pair) => pair.split('='))) : {};
  return { ...parsed, ...(step?.properties || {}) };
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
  placementGoal,
  visibleReference,
  orderBuildBlocks,
  sleep,
  placeWithState,
  placeBlockSafely,
  isInteractiveBlock,
  snapshotBlock,
  clickWithinReach,
  checkDoorPlacement,
  checkFixtureSupport,
  getSupportConstraint,
  isCeilingAnchorBlock,
  isHorizontalDirectionalBlock,
  inferDefaultFacing,
  stairSupportBlock,
};
