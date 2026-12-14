'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { SKILL_GENERATOR_NAMES, generateSkillBlueprint } = require('../builder/skill-adapter');
const { matchesBlock, parseProperties } = require('../builder/schematic-library');
const { orderBuildBlocks, sleep: buildSleep, placeWithState, snapshotBlock, clickWithinReach } = require('../builder/autobuild-policy');
const { isCreative, ensureBuildItem, reachBuildTarget, prepareCreativeBreak } = require('../bot/creative');

const REPLACEABLE_FOLIAGE = new Set([
  'short_grass',
  'tall_grass',
  'short_dry_grass',
  'tall_dry_grass',
  'grass',
  'fern',
  'large_fern',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'pink_petals',
  'wildflowers',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'bush',
  'firefly_bush',
  'dead_bush',
  'brown_mushroom',
  'red_mushroom',
  'moss_carpet',
  'glow_lichen',
  'snow',
  'vine',
  'leaf_litter',
  'cactus_flower',
]);

const FOLIAGE_HAZARDS = new Set([
  'lava',
  'flowing_lava',
  'water',
  'flowing_water',
  'fire',
  'soul_fire',
  'magma_block',
  'campfire',
  'soul_campfire',
  'sweet_berry_bush',
  'cobweb',
]);

function isReplaceableGroundCover(block) {
  if (!block) return false;
  const clean = normalizeMinecraftName(block.name);
  if (REPLACEABLE_FOLIAGE.has(clean)) return true;
  return block.boundingBox === 'empty' && !['air', 'cave_air', 'void_air'].includes(clean) && !FOLIAGE_HAZARDS.has(clean);
}

/**
 * Generates coordinate-based structural blueprints and executes construction
 * deterministically with material accounting, area inspection, and verification.
 */
class BlueprintEngine {
  /**
   * Generate a blueprint from a template or custom block list.
   */
  static generateBlueprint(spec) {
    const type = normalizeMinecraftName(spec.template || spec.type || 'house');

    if (type === 'custom') {
      const blocks = (spec.blocks || []).map((b) => ({
        dx: Math.floor(Number(b.dx)),
        dy: Math.floor(Number(b.dy)),
        dz: Math.floor(Number(b.dz)),
        block: normalizeMinecraftName(b.block),
      }));
      return {
        name: spec.name || 'custom_structure',
        template: 'custom',
        dimensions: _computeBounds(blocks),
        blocks,
      };
    }

    if (type === 'floor' || type === 'platform') {
      const width = Math.max(2, Math.min(24, Math.floor(spec.width || 6)));
      const length = Math.max(2, Math.min(24, Math.floor(spec.length || 6)));
      const mat = normalizeMinecraftName(spec.material || spec.floorMaterial || 'oak_planks');
      const blocks = [];
      for (let x = 0; x < width; x++) {
        for (let z = 0; z < length; z++) {
          blocks.push({ dx: x, dy: 0, dz: z, block: mat });
        }
      }
      return {
        name: spec.name || `${width}x${length}_platform`,
        template: 'platform',
        dimensions: { width, height: 1, length },
        blocks,
      };
    }

    if (type === 'wall') {
      const length = Math.max(2, Math.min(32, Math.floor(spec.length || 8)));
      const height = Math.max(2, Math.min(10, Math.floor(spec.height || 3)));
      const axis = spec.axis === 'z' ? 'z' : 'x';
      const mat = normalizeMinecraftName(spec.material || spec.wallMaterial || 'cobblestone');
      const blocks = [];
      for (let y = 0; y < height; y++) {
        for (let i = 0; i < length; i++) {
          blocks.push({
            dx: axis === 'x' ? i : 0,
            dy: y,
            dz: axis === 'z' ? i : 0,
            block: mat,
          });
        }
      }
      return {
        name: spec.name || `${length}x${height}_wall`,
        template: 'wall',
        dimensions: {
          width: axis === 'x' ? length : 1,
          height,
          length: axis === 'z' ? length : 1,
        },
        blocks,
      };
    }

    // Default: house / wooden_house / cabin / shelter
    const isShelter = type === 'shelter' || type === 'hut';
    const width = Math.max(5, Math.min(18, Math.floor(spec.width || (isShelter ? 5 : 8))));
    const length = Math.max(5, Math.min(18, Math.floor(spec.length || (isShelter ? 5 : 8))));
    const wallHeight = Math.max(3, Math.min(8, Math.floor(spec.height || 4)));

    const wallMat = normalizeMinecraftName(spec.wallMaterial || 'oak_planks');
    const floorMat = normalizeMinecraftName(spec.floorMaterial || 'cobblestone');
    const roofMat = normalizeMinecraftName(spec.roofMaterial || 'oak_planks');
    const pillarMat = normalizeMinecraftName(spec.pillarMaterial || 'oak_log');
    const windowMat = normalizeMinecraftName(spec.windowMaterial || 'glass_pane');
    const doorMat = normalizeMinecraftName(spec.doorMaterial || 'oak_door');

    const includeWindows = spec.includeWindows !== false;
    const includeDoor = spec.includeDoor !== false;
    const includeRoof = spec.includeRoof !== false;
    const includeCraftingTable = spec.includeCraftingTable !== false;
    const includeFurnace = spec.includeFurnace !== false;
    const includeChest = spec.includeChest !== false;
    const includeTorch = spec.includeTorch !== false;

    const blocks = [];
    const doorX = Math.floor(width / 2);

    // 1. Floor at dy = 0
    for (let x = 0; x < width; x++) {
      for (let z = 0; z < length; z++) {
        blocks.push({ dx: x, dy: 0, dz: z, block: floorMat });
      }
    }

    // 2. Walls (dy = 1 .. wallHeight)
    for (let y = 1; y <= wallHeight; y++) {
      for (let x = 0; x < width; x++) {
        for (let z = 0; z < length; z++) {
          const isEdgeX = x === 0 || x === width - 1;
          const isEdgeZ = z === 0 || z === length - 1;
          if (!isEdgeX && !isEdgeZ) continue;

          // Door opening on front wall (z = 0, x = doorX, y = 1 and 2)
          if (includeDoor && z === 0 && x === doorX && (y === 1 || y === 2)) {
            if (y === 1) {
              blocks.push({ dx: x, dy: y, dz: z, block: doorMat, meta: 'door' });
            }
            continue;
          }

          // Corner pillars
          if (isEdgeX && isEdgeZ) {
            blocks.push({ dx: x, dy: y, dz: z, block: pillarMat });
            continue;
          }

          // Windows at y = 2 on centered wall segments (avoid corners and door)
          const isWindowHeight = y === 2;
          const isFrontWindow =
            isWindowHeight &&
            z === 0 &&
            x > 1 &&
            x < width - 2 &&
            Math.abs(x - doorX) >= 2 &&
            x % 2 === 1;
          const isBackWindow =
            isWindowHeight &&
            z === length - 1 &&
            x > 1 &&
            x < width - 2 &&
            x % 2 === 0;
          const isSideWindow =
            isWindowHeight &&
            isEdgeX &&
            z > 1 &&
            z < length - 2 &&
            z % 2 === 0;

          if (includeWindows && (isFrontWindow || isBackWindow || isSideWindow)) {
            blocks.push({ dx: x, dy: y, dz: z, block: windowMat });
            continue;
          }

          blocks.push({ dx: x, dy: y, dz: z, block: wallMat });
        }
      }
    }

    // 3. Roof at dy = wallHeight + 1
    if (includeRoof) {
      const roofY = wallHeight + 1;
      for (let x = 0; x < width; x++) {
        for (let z = 0; z < length; z++) {
          blocks.push({ dx: x, dy: roofY, dz: z, block: roofMat });
        }
      }
    }

    // 4. Interior utility stations against back wall (z = length - 2)
    const interiorZ = Math.max(1, length - 2);
    if (includeCraftingTable && width >= 5) {
      blocks.push({ dx: 1, dy: 1, dz: interiorZ, block: 'crafting_table' });
    }
    if (includeFurnace && width >= 5) {
      blocks.push({ dx: 2, dy: 1, dz: interiorZ, block: 'furnace' });
    }
    if (includeChest && width >= 5) {
      blocks.push({ dx: width - 2, dy: 1, dz: interiorZ, block: 'chest' });
    }
    if (includeTorch && width >= 5 && length >= 5) {
      blocks.push({ dx: 1, dy: 2, dz: 1, block: 'torch' });
      blocks.push({ dx: width - 2, dy: 2, dz: interiorZ, block: 'torch' });
    }

    return {
      name: spec.name || `${width}x${length}_house`,
      template: type,
      dimensions: {
        width,
        height: includeRoof ? wallHeight + 2 : wallHeight + 1,
        length,
      },
      blocks,
    };
  }

  /**
   * Async blueprint resolver: routes architectural templates to the 23
   * minecraft-builder-skill generators while preserving survival templates
   * (wooden_house, shelter, platform, custom).
   */
  static async resolveBlueprint(spec = {}, version = '1.21.11') {
    let type = normalizeMinecraftName(spec.template || spec.type || 'house');
    if (type === 'cottage') type = 'house';

    const localOnly = new Set(['wooden_house', 'shelter', 'hut', 'platform', 'floor', 'custom']);
    const useSkill = !localOnly.has(type) && SKILL_GENERATOR_NAMES.includes(type);
    if (useSkill) {
      return generateSkillBlueprint(type, spec, version);
    }
    return BlueprintEngine.generateBlueprint(spec);
  }

  /**
   * Count all materials needed to construct a blueprint.
   */
  static calculateMaterialRequirements(blueprint) {
    const counts = {};
    let totalBlocks = 0;
    for (const entry of blueprint.blocks || []) {
      const base = normalizeMinecraftName(entry.block);
      if (!base || base === 'air') continue;
      totalBlocks += 1;
      if (entry.skipPlacement) continue;
      const itemName = entry.item === undefined ? base : normalizeMinecraftName(entry.item || '');
      if (!itemName) continue;
      counts[itemName] = (counts[itemName] || 0) + (entry.itemCount || 1);
    }
    return {
      totalBlocks,
      materials: counts,
    };
  }

  /**
   * Compare blueprint requirements against bot inventory and return missing materials.
   */
  static checkInventoryMaterials(blueprint, inventoryMap, bot = null) {
    const { totalBlocks, materials } = BlueprintEngine.calculateMaterialRequirements(blueprint);
    const missing = {};
    const available = {};
    for (const [mat, needed] of Object.entries(materials)) {
      const held = inventoryMap[mat] || 0;
      available[mat] = held;
      if (held < needed && !(isCreative(bot) && bot.creative?.setInventorySlot && bot.registry?.itemsByName?.[mat])) {
        missing[mat] = needed - held;
      }
    }
    return {
      hasAllMaterials: Object.keys(missing).length === 0,
      totalBlocks,
      required: materials,
      available,
      missing,
      source: isCreative(bot) ? 'creative_inventory' : 'survival_inventory',
    };
  }

  /**
   * Inspect a world area starting at origin for hazards, terrain, and protected zones.
   */
  static inspectBuildArea(bot, origin, blueprint, { memoryManager } = {}) {
    const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
    const dims = blueprint.dimensions || _computeBounds(blueprint.blocks || []);

    let solidGroundCount = 0;
    let airBelowCount = 0;
    let obstructionCount = 0;
    let hazardCount = 0;
    let protectedHit = null;

    for (let x = 0; x < dims.width; x++) {
      for (let z = 0; z < dims.length; z++) {
        const groundBlock = bot.blockAt(start.offset(x, -1, z));
        if (!groundBlock || groundBlock.boundingBox === 'empty') {
          airBelowCount += 1;
        } else {
          solidGroundCount += 1;
        }

        for (let y = 0; y < dims.height; y++) {
          const p = start.offset(x, y, z);
          if (memoryManager) {
            const check = memoryManager.isProtectedPosition(p);
            if (check.protected && !protectedHit) {
              protectedHit = { pos: { x: p.x, y: p.y, z: p.z }, reason: check.reason };
            }
          }
          const blk = bot.blockAt(p);
          if (!blk) continue;
          if (['lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire'].includes(blk.name)) {
            hazardCount += 1;
          } else if (blk.boundingBox !== 'empty' && !isReplaceableGroundCover(blk)) {
            obstructionCount += 1;
          }
        }
      }
    }

    return {
      origin: { x: start.x, y: start.y, z: start.z },
      dimensions: dims,
      solidGroundCount,
      airBelowCount,
      obstructionCount,
      hazardCount,
      protectedConflict: protectedHit,
      suitable: !protectedHit && hazardCount === 0,
    };
  }

  /**
   * Execute a blueprint block-by-block in bottom-up order.
   */
  static async executeBlueprint(
    bot, origin, blueprint, options = {}
  ) {
    const previous = bot.pathfinder?.movements;
    if (previous && bot.pathfinder.setMovements) {
      const buildMovements = Object.assign(Object.create(Object.getPrototypeOf(previous)), previous, {
        canDig: false, allow1by1towers: false, allowParkour: false, scaffoldingBlocks: [],
      });
      bot.pathfinder.setMovements(buildMovements);
    }
    try {
      return await BlueprintEngine._executeBlueprint(bot, origin, blueprint, options);
    } finally {
      stopPathfinder(bot);
      if (previous && bot.pathfinder.setMovements) bot.pathfinder.setMovements(previous);
    }
  }

  static async _executeBlueprint(
    bot,
    origin,
    blueprint,
    { config, memoryManager, logger, abortSignal, survivalBestEffort = false, maxPlacements = Infinity } = {}
  ) {
    const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
    const maxBlocks = config?.safety?.maxBuildBlocks || 400;

    if ((blueprint.blocks || []).length > maxBlocks) {
      return {
        ok: false,
        errorCode: 'BLUEPRINT_TOO_LARGE',
        error: `Blueprint requires ${blueprint.blocks.length} blocks, exceeding MAX_BUILD_BLOCKS (${maxBlocks}).`,
      };
    }

    // Sort by placement phase (solid structural blocks before doors/torches/signs), then bottom-to-top
    const ordered = orderBuildBlocks(blueprint.blocks.filter(step => !step.skipPlacement));

    let placed = 0;
    let alreadyCorrect = 0;
    const failed = [];
    const changes = [];
    let pauseReason = null;
    let attempts = 0;
    let lastPlacementAt = 0;
    const delayMs = config?.safety?.buildPlacementDelayMs ?? 0;
    const deadline = Date.now() + (config?.safety?.buildBatchDurationMs ?? 150000);

    // In strict mode, refuse designs with stateful blocks rather than altering orientations.
    if (!survivalBestEffort && !isCreative(bot)) {
      const unsupported = ordered.filter(step =>
        Object.keys(step.properties || parseProperties(step.rawBlockState)).length > 0 &&
        !matchesBlock(bot.blockAt(start.offset(step.dx, step.dy, step.dz)), step));
      if (unsupported.length) return { ok: false, errorCode: 'UNSUPPORTED_BLOCK_STATES',
        error: 'This survival builder cannot reliably place the required block states. No blocks changed; use a full-block schematic or paste this design using WorldEdit.',
        unsupported: [...new Set(unsupported.map(s => s.block))] };
    }

    // Place supported cells first, revisiting overhangs once their neighbours exist.
    const pending = [...ordered];
    while (pending.length) {
      if (placed >= maxPlacements || Date.now() >= deadline) { pauseReason = 'BATCH_LIMIT'; break; }
      const readyIndex = pending.findIndex(candidate => {
        const pos = start.offset(candidate.dx, candidate.dy, candidate.dz);
        return (
          matchesBlock(bot.blockAt(pos), candidate, { ignoreProperties: survivalBestEffort }) ||
          Boolean(findReferenceBlock(bot, pos, candidate.properties))
        );
      });
      const [step] = pending.splice(readyIndex < 0 ? 0 : readyIndex, 1);
      if (abortSignal?.aborted) {
        stopPathfinder(bot);
        return {
          ok: false,
          errorCode: 'CANCELLED',
          error: 'Build cancelled by user/system.',
          placed,
          alreadyCorrect,
          failedCount: failed.length,
        };
      }

      const targetPos = start.offset(step.dx, step.dy, step.dz);
      const existing = bot.blockAt(targetPos);

      if (matchesBlock(existing, step, { ignoreProperties: survivalBestEffort })) {
        alreadyCorrect += 1;
        continue;
      }
      if (!existing) { failed.push({ pos: targetPos, block: step.block, reason: 'Chunk not loaded' }); pauseReason = 'CHUNK_NOT_LOADED'; break; }

      // Skip replacing non-air solid blocks if they are already blocking (unless replaceable foliage/snow/water/air)
      if (
        existing &&
        existing.boundingBox !== 'empty' &&
        !isReplaceableGroundCover(existing) &&
        !['water', 'air', 'cave_air', 'void_air'].includes(existing.name)
      ) {
        failed.push({ pos: targetPos, block: step.block, reason: `Occupied by ${existing.name}` });
        pauseReason = 'POSITION_OCCUPIED'; break;
      }

      const itemKey = step.item || step.block;
      let item;
      try { item = await ensureBuildItem(bot, itemKey, { abortSignal }); }
      catch (err) {
        failed.push({ pos: targetPos, block: itemKey, reason: err.message });
        pauseReason = err.code || 'CREATIVE_ITEM_REJECTED'; break;
      }
      if (!item) {
        failed.push({ pos: targetPos, block: itemKey, reason: `Missing ${itemKey} in inventory` });
        pauseReason = 'MISSING_BUILD_MATERIALS'; break;
      }

      const properties = step.properties || parseProperties(step.rawBlockState);
      const preRef = findReferenceBlock(bot, targetPos, properties);
      const withinPreReach = preRef ? clickWithinReach(bot, preRef.referenceBlock, preRef.faceVector) : false;

      // Move within placement range (and eye-to-click reach) with bounded timeout
      const dist = bot.entity.position.distanceTo(targetPos);
      if (isCreative(bot)) {
        try { await reachBuildTarget(bot, targetPos, { ...preRef, abortSignal, config }); }
        catch (err) {
          failed.push({ pos: targetPos, block: step.block, reason: err.message });
          pauseReason = err.code || 'BUILD_UNREACHABLE'; break;
        }
      } else if (bot.pathfinder?.goto && (dist > 4.2 || dist < 1.3 || !withinPreReach)) {
        let navTimer = null;
        try {
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2)),
            new Promise((_, reject) => {
              navTimer = setTimeout(() => reject(new Error('Build step nav timed out')), 5000);
            }),
          ]);
        } catch (_navErr) {
          stopPathfinder(bot);
        } finally {
          if (navTimer) clearTimeout(navTimer);
        }
      }

      // If bot is standing inside the target block, step away first
      const botFeet = bot.entity.position.floored();
      if (
        bot.pathfinder?.goto &&
        botFeet.x === targetPos.x &&
        (botFeet.y === targetPos.y || botFeet.y + 1 === targetPos.y) &&
        botFeet.z === targetPos.z
      ) {
        let stepTimer = null;
        try {
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalNear(targetPos.x + 2, targetPos.y, targetPos.z + 2, 1)),
            new Promise((_, reject) => {
              stepTimer = setTimeout(() => reject(new Error('Step-out timed out')), 3500);
            }),
          ]);
        } catch (_err) {
          stopPathfinder(bot);
        } finally {
          if (stepTimer) clearTimeout(stepTimer);
        }
      }

      const ref = findReferenceBlock(bot, targetPos, properties);
      if (!ref) {
        failed.push({ pos: targetPos, block: step.block, reason: 'No adjacent solid reference block' });
        continue;
      }
      if (!clickWithinReach(bot, ref.referenceBlock, ref.faceVector)) {
        failed.push({ pos: targetPos, block: step.block, reason: 'Out of reach after navigation; no placement sent' });
        pauseReason = 'BUILD_UNREACHABLE'; break;
      }

      try {
        if (abortSignal?.aborted) {
          stopPathfinder(bot);
          return { ok: false, errorCode: 'CANCELLED', placed, alreadyCorrect };
        }
        await buildSleep(Math.max(0, lastPlacementAt + delayMs - Date.now()), abortSignal);
        if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', placed, alreadyCorrect, changes };
        // Live servers reject block placement onto non-replaceable plants/flowers or tall grass; clear foliage first.
        const currentExisting = bot.blockAt(targetPos);
        if (
          currentExisting &&
          isReplaceableGroundCover(currentExisting) &&
          typeof bot.dig === 'function' &&
          config?.safety?.allowBlockBreaking !== false
        ) {
          try {
            await prepareCreativeBreak(bot);
            await bot.dig(currentExisting);
          } catch (_digErr) {
            // Continue; placeBlock may still overwrite thin snow/short grass
          }
        }
        await bot.equip(item, 'hand');
        const before = snapshotBlock(bot.blockAt(targetPos));
        for (let retry = 0; retry < 2; retry++) {
          if (abortSignal?.aborted) break;
          attempts++;
          let placementError;
          try { await placeWithState(bot, ref.referenceBlock, ref.faceVector, step, properties); }
          catch (err) { placementError = err; }
          lastPlacementAt = Date.now();
          const actual = bot.blockAt(targetPos);
          if (actual && actual.name !== before?.name) changes.push({ position: { x: targetPos.x, y: targetPos.y, z: targetPos.z }, before, after: snapshotBlock(actual) });
          if (matchesBlock(actual, step, { ignoreProperties: survivalBestEffort })) { placed++; break; }
          if (actual && !['air', 'cave_air', 'void_air'].includes(actual.name)) throw new Error('Placed state differs from schematic; paused without replacing it');
          if (retry === 1) throw placementError || new Error('Server did not confirm the requested block');
          await buildSleep(Math.max(delayMs, 100), abortSignal);
        }
      } catch (err) {
        failed.push({ pos: targetPos, block: step.block, reason: err.message });
        pauseReason = 'PLACEMENT_NOT_VERIFIED'; break;
      }
    }

    // Verify placed blocks & register structure protection
    let verifiedCount = 0;
    for (const step of ordered) {
      const targetPos = start.offset(step.dx, step.dy, step.dz);
      const blk = bot.blockAt(targetPos);
      if (matchesBlock(blk, step, { ignoreProperties: survivalBestEffort })) {
        verifiedCount += 1;
      }
    }

    if (memoryManager && placed > 0) {
      const dims = blueprint.dimensions || _computeBounds(blueprint.blocks);
      memoryManager.addProtectedZone({
        name: `build_${blueprint.name}_${start.x}_${start.y}_${start.z}`,
        dimension: bot.game?.dimension || 'overworld',
        min: start,
        max: start.offset(dims.width - 1, dims.height - 1, dims.length - 1),
        reason: `Constructed ${blueprint.name}`,
      });
      if (logger) {
        logger.info(`Registered protected zone for "${blueprint.name}" at (${start.x}, ${start.y}, ${start.z}).`);
      }
    }

    const complete = failed.length === 0 && verifiedCount === ordered.length;
    const inProgress = !failed.length && pauseReason === 'BATCH_LIMIT';
    return {
      ok: complete || inProgress,
      complete,
      status: complete ? 'complete' : inProgress ? 'in_progress' : 'paused',
      pauseReason,
      attempts,
      changes,
      remainingBlocks: ordered.length - verifiedCount,
      ...(!complete && !inProgress
        ? {
            errorCode: 'BUILD_INCOMPLETE',
            error: `Build incomplete: ${verifiedCount}/${ordered.length} blocks verified; ${failed.length} placement failures${pauseReason ? ` (${pauseReason})` : ''}.`,
          }
        : {}),
      blueprint: blueprint.name,
      origin: { x: start.x, y: start.y, z: start.z },
      totalPlanned: ordered.length,
      placed,
      alreadyCorrect,
      verifiedCount,
      failedCount: failed.length,
      failedSample: failed.slice(0, 5),
    };
  }
}

function findBlockItemInInventory(bot, blockName) {
  const items = bot.inventory?.items() || [];
  const exact = items.find((i) => normalizeMinecraftName(i.name) === blockName);
  if (exact) return exact;
  // Allow any plank/log variant if generic fallback needed? Keep strict unless exact match exists.
  return null;
}

function findReferenceBlock(bot, targetPos, properties = null) {
  const preferTop = properties?.half === 'top' || properties?.type === 'top';
  const offsets = preferTop
    ? [
        new Vec3(0, 1, 0),
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 0, 1),
        new Vec3(0, 0, -1),
        new Vec3(0, -1, 0),
      ]
    : [
        new Vec3(0, -1, 0), // Place on top of block below (most natural)
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 0, 1),
        new Vec3(0, 0, -1),
        new Vec3(0, 1, 0),
      ];

  for (const dir of offsets) {
    const neighborPos = targetPos.plus(dir);
    const neighbor = bot.blockAt(neighborPos);
    if (neighbor && neighbor.boundingBox === 'block') {
      return {
        referenceBlock: neighbor,
        faceVector: dir.scaled(-1),
      };
    }
  }
  return null;
}

function _computeBounds(blocks) {
  if (!blocks || blocks.length === 0) return { width: 1, height: 1, length: 1 };
  let maxX = 0;
  let maxY = 0;
  let maxZ = 0;
  for (const b of blocks) {
    if (b.dx > maxX) maxX = b.dx;
    if (b.dy > maxY) maxY = b.dy;
    if (b.dz > maxZ) maxZ = b.dz;
  }
  return { width: maxX + 1, height: maxY + 1, length: maxZ + 1 };
}

module.exports = {
  BlueprintEngine,
  REPLACEABLE_FOLIAGE,
  isReplaceableGroundCover,
};
