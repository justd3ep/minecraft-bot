'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { stopPathfinder } = require('../bot/plugins');
const { SKILL_GENERATOR_NAMES, generateSkillBlueprint } = require('../builder/skill-adapter');
const { matchesBlock, parseProperties } = require('../builder/schematic-library');
const { placementGoal, visibleReference, orderBuildBlocks, sleep: buildSleep, placeWithState, placeBlockSafely, isInteractiveBlock, snapshotBlock, clickWithinReach, getSupportConstraint, isCeilingAnchorBlock, isHorizontalDirectionalBlock, inferDefaultFacing } = require('../builder/autobuild-policy');
const { isCreative, ensureBuildItem, reachBuildTarget, prepareCreativeBreak, throttleCreativeAction } = require('../bot/creative');
const { checkBlockBreakPermission, isNaturalTerrainBlock } = require('../utils/safety');
const { checkMaterialPolicy } = require('../utils/game-mode');
const { analyzeEnclosure, escapeEnclosure } = require('./enclosure-escape');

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

const NATURAL_CLEARABLE_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
  'muddy_mangrove_roots',
  'sand',
  'red_sand',
  'gravel',
  'stone',
  'cobblestone',
  'deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'clay',
  'snow_block',
  'ice',
  'netherrack',
  'soul_sand',
  'soul_soil',
  'bamboo',
  'sugar_cane',
  'cactus',
]);

function isNaturalSiteObstacle(block, { allowCobblestone = false } = {}) {
  if (!block) return false;
  const clean = normalizeMinecraftName(block.name);
  if (!allowCobblestone && clean === 'cobblestone') return false;
  if (isReplaceableGroundCover(block)) return true;
  if (NATURAL_CLEARABLE_BLOCKS.has(clean)) return true;
  if (clean.endsWith('_leaves') || clean.endsWith('_log') || clean.endsWith('_wood')) return true;
  return false;
}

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
    const policy = checkMaterialPolicy({ required: materials, available: inventoryMap || {}, target: bot });
    return {
      hasAllMaterials: policy.hasAllMaterials,
      totalBlocks,
      required: materials,
      available: policy.available,
      missing: policy.missing,
      source: policy.source,
      mode: policy.mode,
      creative: policy.creative,
      materialsMatter: policy.materialsMatter,
      ...(policy.creative ? { creativeCatalogAvailable: policy.creativeCatalogAvailable, note: policy.note } : {}),
    };
  }

  /**
   * Inspect a world area starting at origin for hazards, terrain, and protected zones.
   */
  static inspectBuildArea(bot, origin, blueprint, { memoryManager, ownZonePrefix = null, allowedProtectionNames = [] } = {}) {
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
            const check = memoryManager.isProtectedPosition(p, bot.game?.dimension || 'overworld', { ignoredZoneNames: allowedProtectionNames });
            const isOwnZone =
              ownZonePrefix &&
              String(check.reason || '').toLowerCase().startsWith(String(ownZonePrefix).toLowerCase());
            if (check.protected && !isOwnZone && !protectedHit) {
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
        canDig: false, allow1by1towers: false, allowParkour: false, scafoldingBlocks: [], scaffoldingBlocks: [],
      });
      bot.pathfinder.setMovements(buildMovements);
    }
    try {
      const { config, memoryManager, logger, abortSignal, clearMode, deadlineAt } = options;
      const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
      const ownZonePrefix = options.ownZonePrefix || `build_${blueprint.name}_${start.x}_${start.y}_${start.z}`.toLowerCase();
      if (clearMode && clearMode !== 'none') {
        const clearBudgetMs = deadlineAt ? Math.max(0, Math.min(35000, deadlineAt - Date.now() - 15000)) : 45000;
        if (clearBudgetMs > 0) {
          await BlueprintEngine.clearBuildArea(bot, start, blueprint, {
            config,
            memoryManager,
            logger,
            abortSignal,
            ownZonePrefix,
            clearMode,
            deadlineAt: Date.now() + clearBudgetMs,
          });
        }
      }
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
    { config, memoryManager, logger, abortSignal, survivalBestEffort = false, maxPlacements = Infinity, deadlineAt = null } = {}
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
    let midBuildEscapes = 0;
    let lastPlacementAt = 0;
    const delayMs = config?.safety?.buildPlacementDelayMs ?? 0;
    const defaultDeadline = Date.now() + (config?.safety?.buildBatchDurationMs ?? 150000);
    const deadline = Number.isFinite(deadlineAt) ? Math.min(defaultDeadline, deadlineAt) : defaultDeadline;

    // In strict mode, refuse designs with stateful blocks rather than altering orientations.
    if (!survivalBestEffort && !isCreative(bot)) {
      const unsupported = ordered.filter(step =>
        Object.keys(step.properties || parseProperties(step.rawBlockState)).length > 0 &&
        !matchesBlock(bot.blockAt(start.offset(step.dx, step.dy, step.dz)), step));
      if (unsupported.length) return { ok: false, errorCode: 'UNSUPPORTED_BLOCK_STATES',
        error: 'This survival builder cannot reliably place the required block states. No blocks changed; use a full-block schematic or paste this design using WorldEdit.',
        unsupported: [...new Set(unsupported.map(s => s.block))] };
    }

    // Place supported cells first, revisiting deferred/overhang cells once neighbors exist.
    const pending = ordered.map((step) => ({ step, deferredOnce: false }));
    const perCellAttempts = new Map();
    while (pending.length) {
      if (placed >= maxPlacements || Date.now() >= deadline) { pauseReason = 'BATCH_LIMIT'; break; }
      let naturalFirstIdx = -1;
      let naturalFirstDistSq = Infinity;
      let naturalFirstPhase = Infinity;
      let naturalFirstLayer = Infinity;
      let nearbyIdx = -1;
      let nearbyDistSq = Infinity;
      let readyCandidates = 0;
      for (let index = 0; index < pending.length; index++) {
        const candidate = pending[index].step;
        const pos = start.offset(candidate.dx, candidate.dy, candidate.dz);
        if (matchesBlock(bot.blockAt(pos), candidate, { ignoreProperties: survivalBestEffort, placement: true })) {
          naturalFirstIdx = index;
          nearbyIdx = -1;
          break;
        }
        if (!findReferenceBlock(bot, pos, candidate.properties, candidate.block)) continue;
        readyCandidates++;
        const phase = candidate.phase || getSupportConstraint(candidate.block, candidate.properties).phase || 0;
        const distSq = bot.entity?.position ? bot.entity.position.distanceSquared(pos.offset(0.5, 0.5, 0.5)) : index;
        if (naturalFirstIdx < 0 || phase < naturalFirstPhase || (phase === naturalFirstPhase && candidate.dy < naturalFirstLayer)) {
          naturalFirstIdx = index;
          naturalFirstDistSq = distSq;
          naturalFirstPhase = phase;
          naturalFirstLayer = candidate.dy;
        } else if (
          naturalFirstDistSq > 5.5 * 5.5 &&
          phase === naturalFirstPhase &&
          candidate.dy === naturalFirstLayer &&
          distSq <= 4.5 * 4.5 &&
          distSq < nearbyDistSq
        ) {
          nearbyIdx = index;
          nearbyDistSq = distSq;
        }
        if (readyCandidates >= 24 && naturalFirstDistSq <= 5.5 * 5.5) break;
      }
      const readyIndex = nearbyIdx >= 0 ? nearbyIdx : naturalFirstIdx;
      if (readyIndex < 0) {
        if (isCreative(bot) && config?.safety?.allowBlockBreaking !== false && typeof bot.dig === 'function') {
          let supported = false;
          for (let index = 0; index < pending.length && !supported; index++) {
            const step = pending[index].step;
            const properties = step.properties || parseProperties(step.rawBlockState);
            if (getSupportConstraint(step.block, properties).bottomOnly || getSupportConstraint(step.block, properties).ceilingOnly) continue;
            const pos = start.offset(step.dx, step.dy, step.dz);
            const scaffold = findTemporarySupport(bot, pos, properties);
            if (!scaffold || Date.now() + 2000 >= deadline || abortSignal?.aborted) continue;
            let scaffoldName = null;
            try {
              const item = await ensureBuildItem(bot, 'cobblestone', { abortSignal });
              if (!item) continue;
              scaffoldName = item.name;
              await reachBuildTarget(bot, scaffold.pos, { ...scaffold.ref, abortSignal, config, deadlineAt: deadline });
              await bot.equip(item, 'hand');
              await placeBlockSafely(bot, scaffold.ref.referenceBlock, scaffold.ref.faceVector);
              if (bot.blockAt(scaffold.pos)?.name !== scaffoldName) continue;
              const ref = findReferenceBlock(bot, pos, properties, step.block);
              if (!ref) continue;
              await reachBuildTarget(bot, pos, { ...ref, abortSignal, config, deadlineAt: deadline });
              const targetItem = await ensureBuildItem(bot, step.item || step.block, { abortSignal });
              if (!targetItem) continue;
              await bot.equip(targetItem, 'hand');
              const before = snapshotBlock(bot.blockAt(pos));
              await placeWithState(bot, ref.referenceBlock, ref.faceVector, step, properties, ref.delta, { abortSignal });
              if (matchesBlock(bot.blockAt(pos), step, { ignoreProperties: survivalBestEffort, placement: true })) {
                placed++;
                changes.push({ position: { x: pos.x, y: pos.y, z: pos.z }, before, after: snapshotBlock(bot.blockAt(pos)) });
                pending.splice(index, 1);
                supported = true;
              }
            } catch (err) {
              if (abortSignal?.aborted) return { ok: false, errorCode: 'CANCELLED', placed, alreadyCorrect, changes };
            } finally {
              if (scaffoldName && bot.blockAt(scaffold.pos)?.name === scaffoldName) {
                await prepareCreativeBreak(bot);
                await bot.dig(bot.blockAt(scaffold.pos)).catch(() => {});
              }
            }
          }
          if (supported) continue;
        }
        // Temporary scaffolding fallback for elevated overhangs when spare scaffold material is available
        let scaffoldFixed = false;
        if (!isCreative(bot) && typeof bot.dig === 'function' && config?.safety?.allowBlockBreaking !== false) {
          const scaffoldNames = ['scaffolding', 'dirt', 'netherrack', 'cobblestone'];
          const scaffoldItem = scaffoldNames
            .map((n) => findBlockItemInInventory(bot, n))
            .find((it) => it && it.count > 1);
          if (scaffoldItem) {
            const candidateIdx = pending.findIndex(({ step: cand }) => {
              if (getSupportConstraint(cand.block, cand.properties).bottomOnly) return false;
              const tPos = start.offset(cand.dx, cand.dy, cand.dz);
              const subPos = tPos.offset(0, -1, 0);
              const belowSub = subPos.offset(0, -1, 0);
              const subBlk = bot.blockAt(subPos);
              const belowBlk = bot.blockAt(belowSub);
              const feet = bot.entity?.position?.floored?.();
              const insideBot = feet && feet.x === subPos.x && feet.z === subPos.z && (subPos.y === feet.y || subPos.y === feet.y + 1);
              return (
                !insideBot &&
                subBlk &&
                ['air', 'cave_air', 'void_air'].includes(subBlk.name) &&
                belowBlk &&
                belowBlk.boundingBox === 'block'
              );
            });
            if (candidateIdx >= 0) {
              const targetStep = pending[candidateIdx].step;
              const tPos = start.offset(targetStep.dx, targetStep.dy, targetStep.dz);
              const subPos = tPos.offset(0, -1, 0);
              const belowBlk = bot.blockAt(subPos.offset(0, -1, 0));
              const stepItem = findBlockItemInInventory(bot, targetStep.item || targetStep.block);
              if (stepItem && belowBlk && clickWithinReach(bot, belowBlk, new Vec3(0, 1, 0))) {
                try {
                  await bot.equip(scaffoldItem, 'hand');
                  await placeBlockSafely(bot, belowBlk, new Vec3(0, 1, 0));
                  const scaffoldPlaced = bot.blockAt(subPos);
                  if (scaffoldPlaced && scaffoldPlaced.boundingBox === 'block') {
                    const beforeTargetSnap = snapshotBlock(bot.blockAt(tPos));
                    await bot.equip(stepItem, 'hand');
                    await placeWithState(bot, scaffoldPlaced, new Vec3(0, 1, 0), targetStep, targetStep.properties || parseProperties(targetStep.rawBlockState));
                    const targetActual = bot.blockAt(tPos);
                    if (matchesBlock(targetActual, targetStep, { ignoreProperties: survivalBestEffort })) {
                      placed += 1;
                      changes.push({ position: { x: tPos.x, y: tPos.y, z: tPos.z }, before: beforeTargetSnap, after: snapshotBlock(targetActual) });
                      pending.splice(candidateIdx, 1);
                      scaffoldFixed = true;
                    }
                    // Clean up temporary scaffold block immediately
                    const liveScaffold = bot.blockAt(subPos);
                    if (liveScaffold && !['air', 'cave_air', 'void_air'].includes(liveScaffold.name)) {
                      await bot.dig(liveScaffold).catch(() => {});
                    }
                  }
                } catch (_scaffErr) {
                  const leftover = bot.blockAt(subPos);
                  if (leftover && leftover.name === scaffoldItem.name) {
                    await bot.dig(leftover).catch(() => {});
                  }
                }
              }
            }
          }
        }
        if (scaffoldFixed) continue;

        pauseReason = 'NO_REFERENCE_BLOCK';
        const pendingPositions = new Set(pending.map(({ step }) => `${step.dx},${step.dy},${step.dz}`));
        for (const { step } of pending) {
          const neighbors = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
          const waitingFor = neighbors
            .filter(([dx, dy, dz]) => pendingPositions.has(`${step.dx + dx},${step.dy + dy},${step.dz + dz}`))
            .slice(0, 3)
            .map(([dx, dy, dz]) => ({ x: start.x + step.dx + dx, y: start.y + step.dy + dy, z: start.z + step.dz + dz }));
          failed.push({ pos: start.offset(step.dx, step.dy, step.dz), block: step.block,
            reason: waitingFor.length ? 'Support blocks are also pending' : 'No adjacent support block', waitingFor });
        }
        break;
      }
      const [entry] = pending.splice(readyIndex, 1);
      const { step, deferredOnce } = entry;
      const cellKey = `${step.dx},${step.dy},${step.dz}`;
      const cellTry = (perCellAttempts.get(cellKey) || 0) + 1;
      perCellAttempts.set(cellKey, cellTry);
      const deferOrFail = (reasonCode, reasonText, extra = {}) => {
        if (!deferredOnce && cellTry < 2 && pending.length > 0) {
          pending.push({ step, deferredOnce: true });
          return false;
        }
        failed.push({ pos: start.offset(step.dx, step.dy, step.dz), block: step.block, ...extra, reason: reasonText });
        if (!pauseReason) pauseReason = reasonCode;
        return true;
      };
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

      if (matchesBlock(existing, step, { ignoreProperties: survivalBestEffort, placement: true })) {
        alreadyCorrect += 1;
        continue;
      }
      if (!existing) { failed.push({ pos: targetPos, block: step.block, reason: 'Chunk not loaded' }); pauseReason = 'CHUNK_NOT_LOADED'; break; }
      if (existing.name === step.block) {
        failed.push({ pos: targetPos, block: step.block, expected: step.properties || parseProperties(step.rawBlockState),
          actual: snapshotBlock(existing), reason: 'Existing block has the wrong state; keep building independent cells and correct this saved target once.' });
        pauseReason ||= 'PLACEMENT_NOT_VERIFIED';
        continue;
      }

      // Skip replacing non-air solid blocks unless replaceable ground cover or unprotected natural terrain in Creative.
      const clearableTerrain =
        existing &&
        isCreative(bot) &&
        isNaturalTerrainBlock(existing.name) &&
        checkBlockBreakPermission(bot, existing, config, memoryManager).allowed;
      if (
        existing &&
        existing.boundingBox !== 'empty' &&
        !isReplaceableGroundCover(existing) &&
        !clearableTerrain &&
        !['water', 'air', 'cave_air', 'void_air'].includes(existing.name)
      ) {
        if (isFixtureAliasMatch(existing.name, step.block)) {
          await tryApplySecondaryFixture(bot, targetPos, step.block, { abortSignal });
          alreadyCorrect++;
          continue;
        }
        if (!deferOrFail('POSITION_OCCUPIED', `Occupied by ${existing.name}`)) continue;
        break;
      }

      const itemKey = step.item || step.block;
      let item;
      try {
        item = await ensureBuildItem(bot, itemKey, { abortSignal });
      } catch (err) {
        failed.push({ pos: targetPos, block: itemKey, reason: err.message });
        pauseReason = err.code || 'CREATIVE_ITEM_REJECTED';
        break;
      }
      if (!item) {
        failed.push({ pos: targetPos, block: itemKey, reason: `Missing ${itemKey} in inventory` });
        pauseReason = 'MISSING_BUILD_MATERIALS'; break;
      }

      const properties = step.properties || parseProperties(step.rawBlockState);
      const preRef = findReferenceBlock(bot, targetPos, properties, step.block);
      const goal = placementGoal(bot, targetPos, properties, step.block);
      const withinPreReach = goal ? Boolean(visibleReference(bot, goal, step.block, properties)) : preRef ? clickWithinReach(bot, preRef.referenceBlock, preRef.faceVector) : false;

      // Move within placement range (and eye-to-click reach) bounded strictly by batch deadline
      const remainingBeforeNav = deadline - Date.now();
      if (remainingBeforeNav <= 0) {
        pending.unshift(entry);
        pauseReason = 'BATCH_LIMIT';
        break;
      }
      const dist = bot.entity.position.distanceTo(targetPos);
      if (isCreative(bot)) {
        try {
          await reachBuildTarget(bot, targetPos, { ...preRef, abortSignal, config, placementGoal: goal, deadlineAt: deadline });
        } catch (err) {
          if (err.code === 'FLIGHT_TIMEOUT' && Date.now() >= deadline) {
            pending.unshift(entry);
            pauseReason = 'BATCH_LIMIT';
            break;
          }
          if (['BUILD_UNREACHABLE', 'FLIGHT_BLOCKED', 'FLIGHT_NOT_VERIFIED'].includes(err.code) && midBuildEscapes < 2 && !abortSignal?.aborted) {
            const checkEnc = analyzeEnclosure(bot, { radius: 14, maxCells: 1200, target: targetPos });
            if (checkEnc.enclosed) {
              midBuildEscapes += 1;
              const esc = await escapeEnclosure(bot, targetPos, {
                config,
                memoryManager,
                logger,
                abortSignal,
                closeAfterExit: false,
                restoreBreach: true,
              }).catch(() => ({ escaped: false }));
              if (esc?.escaped) {
                try {
                  await reachBuildTarget(bot, targetPos, { ...preRef, abortSignal, config, placementGoal: goal, deadlineAt: deadline });
                } catch (retryErr) {
                  if (['BUILD_UNREACHABLE', 'FLIGHT_BLOCKED', 'FLIGHT_NOT_VERIFIED', 'FLIGHT_TIMEOUT'].includes(retryErr.code)) {
                    deferOrFail(retryErr.code, retryErr.message);
                    continue;
                  }
                  failed.push({ pos: targetPos, block: step.block, reason: retryErr.message });
                  pauseReason = retryErr.code || 'BUILD_UNREACHABLE';
                  break;
                }
              } else {
                deferOrFail(err.code, err.message);
                continue;
              }
            } else {
              deferOrFail(err.code, err.message);
              continue;
            }
          } else {
            if (['BUILD_UNREACHABLE', 'FLIGHT_BLOCKED', 'FLIGHT_NOT_VERIFIED', 'FLIGHT_TIMEOUT'].includes(err.code)) {
              deferOrFail(err.code, err.message);
              continue;
            }
            failed.push({ pos: targetPos, block: step.block, reason: err.message });
            pauseReason = err.code || 'BUILD_UNREACHABLE';
            break;
          }
        }
      } else if (bot.pathfinder?.goto && (dist > 4.2 || dist < 1.3 || !withinPreReach)) {
        const navTimeoutMs = Math.min(remainingBeforeNav, dist > 12 ? Math.min(18000, Math.round(dist * 350)) : 4500);
        if (navTimeoutMs < 400) {
          pending.unshift(entry);
          pauseReason = 'BATCH_LIMIT';
          break;
        }
        const runNavAttempt = async () => {
          let navTimer = null;
          try {
            await Promise.race([
              bot.pathfinder.goto(goal || new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2)),
              new Promise((_, reject) => {
                navTimer = setTimeout(() => reject(new Error('Build step nav timed out')), navTimeoutMs);
              }),
            ]);
            return true;
          } catch (_navErr) {
            stopPathfinder(bot);
            return false;
          } finally {
            if (navTimer) clearTimeout(navTimer);
          }
        };
        const navOk = await runNavAttempt();
        if (!navOk && midBuildEscapes < 2 && Date.now() + 2500 < deadline && !abortSignal?.aborted) {
          const checkEnc = analyzeEnclosure(bot, { radius: 14, maxCells: 1200, target: targetPos });
          if (checkEnc.enclosed) {
            midBuildEscapes += 1;
            const esc = await escapeEnclosure(bot, targetPos, {
              config,
              memoryManager,
              logger,
              abortSignal,
              closeAfterExit: false,
              restoreBreach: true,
            }).catch(() => ({ escaped: false }));
            if (esc?.escaped && Date.now() + 1000 < deadline) {
              await runNavAttempt();
            }
          }
        }
        if (Date.now() >= deadline) {
          pending.unshift(entry);
          pauseReason = 'BATCH_LIMIT';
          break;
        }
      }

      // If bot is standing inside the target block, step cleanly aside (bounded by deadline & max 4 attempts)
      if (!isCreative(bot) && isInsideBotHitbox(bot, targetPos)) {
        await stepOutOfBlock(bot, targetPos, { abortSignal, deadlineAt: deadline });
      }
      if (Date.now() >= deadline) {
        pending.unshift(entry);
        pauseReason = 'BATCH_LIMIT';
        break;
      }
      if (!isCreative(bot) && isInsideBotHitbox(bot, targetPos)) {
        if (!deferOrFail('POSITION_OCCUPIED_BY_BOT', `Bot is standing inside (${targetPos.x},${targetPos.y},${targetPos.z}) and cannot step clear`)) continue;
        break;
      }

      const refCandidates = goal
        ? [visibleReference(bot, goal, step.block, properties)].filter(Boolean)
        : findReferenceCandidates(bot, targetPos, properties, step.block);
      const ref = refCandidates[0] || null;
      if (!ref) {
        deferOrFail(goal ? 'NO_VISIBLE_FACE' : 'NO_REFERENCE_BLOCK', goal ? 'No reachable visible support face' : 'No adjacent solid reference block');
        continue;
      }
      if (!goal && !clickWithinReach(bot, ref.referenceBlock, ref.faceVector)) {
        const altInReach = refCandidates.find((c) => clickWithinReach(bot, c.referenceBlock, c.faceVector));
        if (!altInReach) {
          if (!deferOrFail('BUILD_UNREACHABLE', 'Out of reach after navigation; no placement sent')) continue;
          break;
        }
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
        const orderedRefs = goal
          ? [ref]
          : refCandidates.filter((c) => clickWithinReach(bot, c.referenceBlock, c.faceVector));
        const usableRefs = orderedRefs.length > 0 ? orderedRefs : [ref];
        for (let retry = 0; retry < 2; retry++) {
          if (abortSignal?.aborted) break;
          attempts++;
          let placementError;
          const live = bot.blockAt(targetPos);
          if (matchesBlock(live, step, { ignoreProperties: survivalBestEffort, placement: true })) { placed++; break; }
          if (live && isFixtureAliasMatch(live.name, step.block)) {
            await tryApplySecondaryFixture(bot, targetPos, step.block, { abortSignal });
            placed++;
            break;
          }
          if (!live || (!['air', 'cave_air', 'void_air'].includes(live.name) && !isReplaceableGroundCover(live))) {
            throw new Error(`Target occupied by ${live?.name || 'unloaded'} during retry`);
          }
          if (!isCreative(bot) && isInsideBotHitbox(bot, targetPos)) {
            await stepOutOfBlock(bot, targetPos, { abortSignal, deadlineAt: deadline });
            if (isInsideBotHitbox(bot, targetPos)) {
              throw new Error('Bot standing inside target block');
            }
          }
          const activeRef = usableRefs[Math.min(retry, usableRefs.length - 1)];
          const effectiveProperties = { ...properties };
          if (!effectiveProperties.facing) {
            const inferred = step.preferredFacing || (isHorizontalDirectionalBlock(step.block) ? inferDefaultFacing(bot, targetPos, step.block) : null);
            if (inferred) effectiveProperties.facing = inferred;
          }
          try { await placeWithState(bot, activeRef.referenceBlock, activeRef.faceVector, step, effectiveProperties, activeRef.delta, { abortSignal }); }
          catch (err) { placementError = err; }
          lastPlacementAt = Date.now();
          let actual = bot.blockAt(targetPos);
          if (actual && actual.name !== before?.name) changes.push({ position: { x: targetPos.x, y: targetPos.y, z: targetPos.z }, before, after: snapshotBlock(actual) });
          if (isFixtureAliasMatch(actual?.name, step.block)) {
            await tryApplySecondaryFixture(bot, targetPos, step.block, { abortSignal });
            actual = bot.blockAt(targetPos);
          }
          if (matchesBlock(actual, step, { ignoreProperties: survivalBestEffort, placement: true })) { placed++; break; }
          if (actual && isFixtureAliasMatch(actual.name, step.block) && (survivalBestEffort || isCreative(bot))) { placed++; break; }
          if (actual && !['air', 'cave_air', 'void_air'].includes(actual.name) && !isReplaceableGroundCover(actual)) {
            const stateErr = new Error('Placed block or state differs from blueprint; stopped without replace loop');
            stateErr.doNotDefer = true;
            throw stateErr;
          }
          if (retry === 1) throw placementError || new Error('Server did not confirm the requested block');
          await buildSleep(Math.max(delayMs, 100), abortSignal);
        }
      } catch (err) {
        if (err.doNotDefer) {
          failed.push({ pos: targetPos, block: step.block, expected: { ...properties }, actual: snapshotBlock(bot.blockAt(targetPos)), reason: err.message });
          pauseReason = 'PLACEMENT_NOT_VERIFIED';
          continue;
        }
        if (!deferOrFail('PLACEMENT_NOT_VERIFIED', err.message, { expected: { ...properties }, actual: snapshotBlock(bot.blockAt(targetPos)) })) continue;
        break;
      }
    }

    // Allow neighbor-computed block states (stair corners, fences, walls, panes) to settle before final check.
    if (placed > 0 && ordered.some(step => /(?:_stairs|_fence|_pane|_wall)$/.test(step.block) || step.block === 'iron_bars')) {
      await buildSleep(100, abortSignal);
    }

    // If finishing this build trapped the bot inside an enclosed room/interior, exit cleanly outside before verification.
    if (placed > 0 && pending.length === 0 && failed.length === 0 && !abortSignal?.aborted && Date.now() + 3000 < deadline) {
      const dims = blueprint.dimensions || _computeBounds(blueprint.blocks);
      const cur = bot.entity?.position?.floored?.();
      if (
        cur &&
        cur.x >= start.x && cur.x <= start.x + dims.width - 1 &&
        cur.z >= start.z && cur.z <= start.z + dims.length - 1 &&
        analyzeEnclosure(bot, { radius: 16, maxCells: 1800 }).enclosed
      ) {
        const exitTarget = new Vec3(start.x - 2, cur.y, Math.floor(start.z + dims.length / 2));
        await escapeEnclosure(bot, exitTarget, {
          config,
          memoryManager,
          logger,
          abortSignal,
          closeAfterExit: true,
          restoreBreach: true,
        }).catch(() => {});
      }
    }

    // Verify placed blocks & register structure protection
    let verifiedCount = 0;
    for (const step of ordered) {
      const targetPos = start.offset(step.dx, step.dy, step.dz);
      let blk = bot.blockAt(targetPos);
      if (blk && isFixtureAliasMatch(blk.name, step.block)) {
        await tryApplySecondaryFixture(bot, targetPos, step.block, { abortSignal });
        blk = bot.blockAt(targetPos);
      }
      if (matchesBlock(blk, step, { ignoreProperties: survivalBestEffort }) || (isFixtureAliasMatch(blk?.name, step.block) && (survivalBestEffort || isCreative(bot)))) {
        verifiedCount += 1;
      } else if (!pending.length && failed.length < 5 && !survivalBestEffort && matchesBlock(blk, step, { placement: true })) {
        failed.push({
          pos: targetPos,
          block: step.block,
          expected: step.properties || parseProperties(step.rawBlockState),
          actual: snapshotBlock(blk),
          reason: 'Neighbor-dependent state did not match after all placement dependencies were processed. Do not mine and replace this correctly oriented block.',
        });
        pauseReason ||= 'NEIGHBOR_STATE_MISMATCH';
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
    // A time/placement budget pauses the batch even when a deferred cell also
    // needs attention. Independent pending cells can still advance next batch.
    const inProgress = !complete && pending.length > 0 && pauseReason === 'BATCH_LIMIT';
    if (complete && memoryManager) {
      memoryManager.saveConstructedStructure?.({
        name: `build_${blueprint.name}_${start.x}_${start.y}_${start.z}`.toLowerCase(),
        blueprintName: blueprint.name,
        template: blueprint.template || null,
        dimension: bot.game?.dimension || 'overworld',
        origin: { x: start.x, y: start.y, z: start.z },
        dimensions: blueprint.dimensions || _computeBounds(blueprint.blocks),
        blocks: ordered.slice(0, 400).map((s) => ({
          dx: s.dx,
          dy: s.dy,
          dz: s.dz,
          block: s.block,
          ...(s.properties && Object.keys(s.properties).length ? { properties: s.properties } : {}),
        })),
      });
    }

    if (changes.length > 0 && memoryManager) {
      memoryManager.recordBuildEditHistory?.({
        dimension: bot.game?.dimension || 'overworld',
        description: `Built ${blueprint.name} (${changes.length} change(s))`,
        changes,
      });
    }

    return {
      ok: complete || inProgress,
      complete,
      status: complete ? 'complete' : inProgress ? 'in_progress' : 'paused',
      pauseReason,
      attempts,
      changeCount: changes.length,
      changes: changes.slice(-5),
      remainingBlocks: ordered.length - verifiedCount,
      ...(!complete && !inProgress
        ? {
            errorCode: 'BUILD_INCOMPLETE',
            error: `Build incomplete: ${verifiedCount}/${ordered.length} blocks verified; ${failed.length} placement failures${pauseReason ? ` (${pauseReason})` : ''}.`,
          }
        : {}),
      blueprint: blueprint.name,
      origin: { x: start.x, y: start.y, z: start.z },
      bounds: {
        minX: start.x,
        minY: start.y,
        minZ: start.z,
        maxX: start.x + (blueprint.dimensions || _computeBounds(blueprint.blocks)).width - 1,
        maxY: start.y + (blueprint.dimensions || _computeBounds(blueprint.blocks)).height - 1,
        maxZ: start.z + (blueprint.dimensions || _computeBounds(blueprint.blocks)).length - 1,
      },
      totalPlanned: ordered.length,
      placed,
      alreadyCorrect,
      verifiedCount,
      failedCount: failed.length,
      failedSample: failed.slice(0, 20),
    };
  }

  /**
   * Pre-clear/nuke natural terrain or arbitrary non-protected obstacles inside a build footprint
   * top-down so falling sand/gravel/leaves clear cleanly and blueprint blocks have open space.
   */
  static async clearBuildArea(
    bot,
    origin,
    blueprint,
    { config, memoryManager, logger, abortSignal, ownZonePrefix = null, clearMode = 'terrain', maxClears = 1500, deadlineAt = null } = {}
  ) {
    if (!bot || typeof bot.dig !== 'function' || config?.safety?.allowBlockBreaking === false || clearMode === 'none') {
      return { ok: true, skipped: true, clearedCount: 0, remainingCount: 0, changes: [] };
    }
    const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
    const dims = blueprint?.dimensions || _computeBounds(blueprint?.blocks || []);
    const { equipBestToolForBlock } = require('../tools/mining');

    // Index all planned target blocks (including skipPlacement upper halves of doors/beds) so clearBuildArea never destroys them
    const plannedMap = new Map();
    for (const step of blueprint?.blocks || []) {
      plannedMap.set(`${step.dx},${step.dy},${step.dz}`, step);
    }

    const targets = [];
    // Scan top-down (high dy -> 0) so gravity blocks & canopies clear cleanly
    for (let dy = dims.height - 1; dy >= 0; dy--) {
      for (let dx = 0; dx < dims.width; dx++) {
        for (let dz = 0; dz < dims.length; dz++) {
          const p = start.offset(dx, dy, dz);
          const blk = bot.blockAt(p);
          if (!blk || ['air', 'cave_air', 'void_air'].includes(blk.name)) continue;
          if (FOLIAGE_HAZARDS.has(normalizeMinecraftName(blk.name))) continue;

          if (memoryManager) {
            const check = memoryManager.isProtectedPosition(p);
            const isOwnZone = ownZonePrefix && String(check.reason || '').toLowerCase().startsWith(String(ownZonePrefix).toLowerCase());
            if (check.protected && !isOwnZone) continue;
          }

          const planned = plannedMap.get(`${dx},${dy},${dz}`);
          if (planned && matchesBlock(blk, planned, { ignoreProperties: true })) continue;

          if (clearMode === 'terrain' && !isNaturalSiteObstacle(blk)) continue;
          targets.push({ pos: p, block: blk });
        }
      }
    }

    let clearedCount = 0;
    const changes = [];
    const clearDeadline = Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + 90000;
    for (const entry of targets) {
      if (abortSignal?.aborted || clearedCount >= maxClears || Date.now() >= clearDeadline) break;
      const live = bot.blockAt(entry.pos);
      if (!live || ['air', 'cave_air', 'void_air'].includes(live.name)) continue;

      try {
        if (isCreative(bot)) {
          await reachBuildTarget(bot, entry.pos, { abortSignal, config });
          await prepareCreativeBreak(bot);
        } else {
          if (bot.entity.position.distanceTo(entry.pos) > 4.2 && bot.pathfinder?.goto) {
            let navTimer = null;
            try {
              await Promise.race([
                bot.pathfinder.goto(new goals.GoalNear(entry.pos.x, entry.pos.y, entry.pos.z, 3)),
                new Promise((_, reject) => {
                  navTimer = setTimeout(() => reject(new Error('Clear site nav timed out')), 4000);
                }),
              ]);
            } catch (_navErr) {
              stopPathfinder(bot);
            } finally {
              if (navTimer) clearTimeout(navTimer);
            }
          }
          if (bot.entity.position.distanceTo(entry.pos) > 5.0) continue;
          await equipBestToolForBlock(bot, live).catch(() => {});
        }

        const before = snapshotBlock(live);
        await bot.dig(live);
        const after = bot.blockAt(entry.pos);
        if (!after || ['air', 'cave_air', 'void_air'].includes(after.name)) {
          clearedCount += 1;
          changes.push({ position: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z }, before, after: snapshotBlock(after) });
        }
      } catch (_err) {
        // Skip stubborn cell and continue clearing remaining footprint
      }
    }

    if (changes.length > 0 && memoryManager) {
      memoryManager.recordBuildEditHistory?.({
        dimension: bot.game?.dimension || 'overworld',
        description: `Pre-build site clear (${clearedCount} block(s), mode=${clearMode})`,
        changes,
      });
    }
    if (logger && clearedCount > 0) {
      logger.info(`Cleared ${clearedCount} obstacle block(s) inside build area (mode=${clearMode}) at (${start.x}, ${start.y}, ${start.z}).`);
    }

    return {
      ok: true,
      clearedCount,
      remainingCount: Math.max(0, targets.length - clearedCount),
      changes: changes.slice(-10),
    };
  }

  /**
   * Dedicated block-state correction pass: toggles openable states in-place when possible,
   * rebuilds incomplete 2-block objects (doors/beds) atomically, or breaks and replaces
   * wrong-orientation blocks with computed look angles and face deltas.
   */
  static async correctMismatchedStates(
    bot,
    origin,
    mismatches,
    { config, memoryManager, logger, abortSignal, maxCorrections = 40, deadlineAt = null, survivalBestEffort = false, skipKeys = null, allowedProtectionNames = [] } = {}
  ) {
    const CONTROLLABLE_STATE_KEYS = new Set([
      'facing', 'half', 'axis', 'type', 'open', 'part', 'face', 'hanging', 'orientation', 'rotation', 'layers',
    ]);
    const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
    if (!Array.isArray(mismatches) || mismatches.length === 0) {
      return { ok: true, correctedCount: 0, remainingCount: 0, changes: [], remaining: [] };
    }

    let correctedCount = 0;
    const remaining = [];
    const changes = [];
    const handledKeys = new Set();
    const budget = Math.max(1, Math.min(maxCorrections, mismatches.length));

    for (const issue of mismatches) {
      if (abortSignal?.aborted || (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt)) {
        remaining.push(issue);
        continue;
      }
      const cell = issue.cell;
      const targetPos = cell
        ? start.offset(cell.dx, cell.dy, cell.dz)
        : new Vec3(Math.floor(issue.x), Math.floor(issue.y), Math.floor(issue.z));
      const key = `${targetPos.x},${targetPos.y},${targetPos.z}`;
      if (handledKeys.has(key) || skipKeys?.has(key) || !cell) {
        remaining.push(issue);
        continue;
      }
      if (correctedCount + remaining.length >= budget) {
        remaining.push(issue);
        continue;
      }

      const props = cell.properties || parseProperties(cell.rawBlockState);
      const live = bot.blockAt(targetPos);

      // 1. Toggle open/closed doors, trapdoors, fence gates in-place without breaking (skip in survivalBestEffort; try once per key)
      if (
        !survivalBestEffort &&
        live &&
        live.name === cell.block &&
        props.open !== undefined &&
        typeof bot.activateBlock === 'function'
      ) {
        const liveProps = live.getProperties?.() || {};
        const differsOnlyByOpen = Object.entries(props).every(
          ([k, v]) => k === 'open' || String(liveProps[k]) === String(v)
        );
        if (differsOnlyByOpen && String(liveProps.open) !== String(props.open)) {
          skipKeys?.add(key);
          try {
            if (isCreative(bot)) await reachBuildTarget(bot, targetPos, { abortSignal, config });
            await bot.activateBlock(live);
            const after = bot.blockAt(targetPos);
            if (matchesBlock(after, cell)) {
              handledKeys.add(key);
              correctedCount += 1;
              continue;
            }
          } catch (_err) {
            // Fall through if activation fails
          }
        }
      }

      // Skip breaking already-placed blocks in survival_best_effort mode, or when differences are purely auto-computed properties (shape, distance, waterlogged, etc.).
      if (survivalBestEffort && issue.reason !== 'Missing automatic half') {
        remaining.push(issue);
        continue;
      }
      if (live && live.name === cell.block && issue.reason !== 'Missing automatic half') {
        const liveProps = live.getProperties?.() || {};
        const hasControllableDiff = Object.entries(props).some(
          ([k, v]) => CONTROLLABLE_STATE_KEYS.has(k) && String(liveProps[k]) !== String(v)
        );
        if (!hasControllableDiff) {
          remaining.push(issue);
          continue;
        }
      }

      if (typeof bot.dig !== 'function' || config?.safety?.allowBlockBreaking === false) {
        remaining.push(issue);
        continue;
      }

      // 2. Atomic 2-block object anchor resolution (doors & beds)
      let anchorPos = targetPos;
      let anchorCell = cell;
      if (issue.reason === 'Missing automatic half') {
        if (cell.block.endsWith('_door') && props.half === 'upper') {
          anchorPos = targetPos.offset(0, -1, 0);
          anchorCell = { ...cell, dy: cell.dy - 1, properties: { ...props, half: 'lower' } };
        } else if (cell.block.endsWith('_bed') && props.part === 'head') {
          const offsets = { north: new Vec3(0, 0, 1), south: new Vec3(0, 0, -1), east: new Vec3(-1, 0, 0), west: new Vec3(1, 0, 0) };
          const footOffset = offsets[props.facing] || new Vec3(0, 0, 1);
          anchorPos = targetPos.plus(footOffset);
          anchorCell = { ...cell, dx: cell.dx + footOffset.x, dy: cell.dy, dz: cell.dz + footOffset.z, properties: { ...props, part: 'foot' } };
        }
      }
      const anchorKey = `${anchorPos.x},${anchorPos.y},${anchorPos.z}`;
      if (handledKeys.has(anchorKey) || skipKeys?.has(anchorKey)) {
        remaining.push(issue);
        continue;
      }

      const itemKey = anchorCell.item || anchorCell.block;
      let item;
      try {
        item = await ensureBuildItem(bot, itemKey, { abortSignal });
      } catch (_err) {
        remaining.push(issue);
        continue;
      }
      if (!item) {
        remaining.push(issue);
        continue;
      }

      // Mark key attempted BEFORE digging so we never repeatedly break & re-place the same cell across retries/batches.
      skipKeys?.add(key);
      skipKeys?.add(anchorKey);

      const anchorBlock = bot.blockAt(anchorPos);
      if (anchorBlock && !['air', 'cave_air', 'void_air'].includes(anchorBlock.name)) {
        const permissionConfig = { ...config, safety: { allowBlockBreaking: true, ...config?.safety } };
        if (!checkBlockBreakPermission(bot, anchorBlock, permissionConfig, memoryManager, { allowedProtectionNames }).allowed) {
          remaining.push(issue);
          continue;
        }
        try {
          if (isCreative(bot)) {
            await reachBuildTarget(bot, anchorPos, { abortSignal, config, deadlineAt });
          } else if (bot.pathfinder?.goto && bot.entity.position.distanceTo(anchorPos) > 4.2) {
            await Promise.race([
              bot.pathfinder.goto(new goals.GoalNear(anchorPos.x, anchorPos.y, anchorPos.z, 2)),
              new Promise((_, reject) => setTimeout(() => reject(new Error('Correction dig nav timed out')), 4500)),
            ]).catch(() => stopPathfinder(bot));
          }
          await prepareCreativeBreak(bot);
          const before = snapshotBlock(anchorBlock);
          await bot.dig(anchorBlock);
          changes.push({ position: { x: anchorPos.x, y: anchorPos.y, z: anchorPos.z }, before, after: snapshotBlock(bot.blockAt(anchorPos)) });
        } catch (_digErr) {
          remaining.push(issue);
          continue;
        }
      }

      const anchorProps = anchorCell.properties || parseProperties(anchorCell.rawBlockState);
      const goal = placementGoal(bot, anchorPos, anchorProps, anchorCell.block);
      const ref = (goal && visibleReference(bot, goal, anchorCell.block, anchorProps)) || findReferenceBlock(bot, anchorPos, anchorProps, anchorCell.block);
      if (!ref) {
        remaining.push(issue);
        continue;
      }
      if (isCreative(bot)) {
        try {
          await reachBuildTarget(bot, anchorPos, { ...ref, abortSignal, config, deadlineAt });
        } catch (_err) {
          remaining.push(issue);
          continue;
        }
      } else if (!clickWithinReach(bot, ref.referenceBlock, ref.faceVector)) {
        remaining.push(issue);
        continue;
      }

      try {
        await bot.equip(item, 'hand');
        const beforePlace = snapshotBlock(bot.blockAt(anchorPos));
        await placeWithState(bot, ref.referenceBlock, ref.faceVector, anchorCell, anchorProps, ref.delta, { abortSignal });
        const after = bot.blockAt(targetPos);
        const afterAnchor = bot.blockAt(anchorPos);
        if (afterAnchor && afterAnchor.name !== beforePlace?.name) {
          changes.push({ position: { x: anchorPos.x, y: anchorPos.y, z: anchorPos.z }, before: beforePlace, after: snapshotBlock(afterAnchor) });
        }
        handledKeys.add(key);
        handledKeys.add(anchorKey);
        if (matchesBlock(after, cell)) {
          correctedCount += 1;
        } else {
          remaining.push(issue);
        }
      } catch (_placeErr) {
        remaining.push(issue);
      }
    }

    if (changes.length > 0 && memoryManager) {
      memoryManager.recordBuildEditHistory?.({
        dimension: bot.game?.dimension || 'overworld',
        description: `Corrected ${correctedCount} block state(s)`,
        changes,
      });
    }

    if (logger && correctedCount > 0) {
      logger.info(`State correction pass repaired ${correctedCount} block(s); ${remaining.length} state mismatch(es) left.`);
    }
    return {
      ok: remaining.length === 0,
      correctedCount,
      remainingCount: remaining.length,
      changes,
      remaining,
    };
  }
}

function findTemporarySupport(bot, target, properties) {
  const half = properties?.half || properties?.type;
  const directions = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)];
  for (const dir of directions) {
    if ((half === 'top' && dir.y === -1) || (half === 'bottom' && dir.y === 1)) continue;
    const pos = target.plus(dir);
    const live = bot.blockAt(pos);
    if (!live || !['air', 'cave_air', 'void_air'].includes(live.name) || isInsideBotHitbox(bot, pos)) continue;
    const ref = findReferenceBlock(bot, pos, null, 'cobblestone');
    if (ref) return { pos, ref };
  }
  return null;
}

function findBlockItemInInventory(bot, blockName) {
  const items = bot.inventory?.items() || [];
  const exact = items.find((i) => normalizeMinecraftName(i.name) === blockName);
  if (exact) return exact;
  // Allow any plank/log variant if generic fallback needed? Keep strict unless exact match exists.
  return null;
}

function isInsideBotHitbox(bot, targetPos) {
  const feet = bot.entity?.position?.floored?.();
  if (!feet) return false;
  return feet.x === targetPos.x && feet.z === targetPos.z && (targetPos.y === feet.y || targetPos.y === feet.y + 1);
}

async function stepOutOfBlock(bot, targetPos, { abortSignal = null, deadlineAt = null, maxAttempts = 4 } = {}) {
  if (!isInsideBotHitbox(bot, targetPos) || typeof bot.pathfinder?.goto !== 'function') {
    return !isInsideBotHitbox(bot, targetPos);
  }
  const feet = bot.entity?.position?.floored?.();
  const baseY = feet ? feet.y : targetPos.y;
  const candidateOffsets = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [2, 0], [-2, 0], [0, 2], [0, -2],
    [1, 1], [-1, -1], [1, -1], [-1, 1],
  ];
  let stepAttempts = 0;
  for (const dy of [0, -1, 1]) {
    for (const [dx, dz] of candidateOffsets) {
      if (abortSignal?.aborted || stepAttempts >= maxAttempts) return !isInsideBotHitbox(bot, targetPos);
      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) return !isInsideBotHitbox(bot, targetPos);
      const standPos = new Vec3(targetPos.x + dx, baseY + dy, targetPos.z + dz);
      if (standPos.x === targetPos.x && standPos.z === targetPos.z && (targetPos.y === standPos.y || targetPos.y === standPos.y + 1)) {
        continue;
      }
      const standBlock = bot.blockAt?.(standPos);
      const headBlock = bot.blockAt?.(standPos.offset(0, 1, 0));
      const floorBlock = bot.blockAt?.(standPos.offset(0, -1, 0));
      const clearFeet = !standBlock || standBlock.boundingBox === 'empty';
      const clearHead = !headBlock || headBlock.boundingBox === 'empty';
      const solidFloor = !floorBlock || floorBlock.boundingBox === 'block';
      if (!clearFeet || !clearHead || !solidFloor) continue;
      stepAttempts += 1;
      const stepTimeoutMs = Number.isFinite(deadlineAt)
        ? Math.min(1800, Math.max(250, deadlineAt - Date.now()))
        : 1800;
      let stepTimer = null;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalBlock(standPos.x, standPos.y, standPos.z)),
          new Promise((_, reject) => {
            stepTimer = setTimeout(() => reject(new Error('Step-out timed out')), stepTimeoutMs);
          }),
        ]);
      } catch (_err) {
        stopPathfinder(bot);
      } finally {
        if (stepTimer) clearTimeout(stepTimer);
      }
      if (!isInsideBotHitbox(bot, targetPos)) return true;
    }
  }
  return !isInsideBotHitbox(bot, targetPos);
}

function isFixtureAliasMatch(actualName, expectedBlock) {
  const cleanActual = normalizeMinecraftName(actualName || '');
  const cleanExpected = normalizeMinecraftName(expectedBlock || '');
  if (!cleanActual || !cleanExpected || cleanActual === cleanExpected) return false;
  if (cleanExpected.startsWith('potted_') && cleanActual === 'flower_pot') return true;
  if (/^(?:water|lava|powder_snow)_cauldron$/.test(cleanExpected) && cleanActual === 'cauldron') return true;
  return false;
}

async function tryApplySecondaryFixture(bot, targetPos, expectedBlock, { abortSignal } = {}) {
  const cleanExpected = normalizeMinecraftName(expectedBlock || '');
  if (!cleanExpected || !bot?.blockAt || typeof bot.activateBlock !== 'function') return false;
  const live = bot.blockAt(targetPos);
  const liveName = normalizeMinecraftName(live?.name || '');
  let secondaryItem = null;
  if (cleanExpected.startsWith('potted_') && liveName === 'flower_pot') {
    secondaryItem = cleanExpected.slice('potted_'.length);
  } else if (/^(?:water|lava|powder_snow)_cauldron$/.test(cleanExpected) && liveName === 'cauldron') {
    secondaryItem = cleanExpected.replace('_cauldron', '_bucket');
  }
  if (!secondaryItem) return false;

  let item = findBlockItemInInventory(bot, secondaryItem);
  if (!item && isCreative(bot)) {
    item = await ensureBuildItem(bot, secondaryItem, { abortSignal }).catch(() => null);
  }
  if (!item) return false;
  try {
    await bot.equip(item, 'hand');
    await bot.activateBlock(live);
    return normalizeMinecraftName(bot.blockAt(targetPos)?.name || '') === cleanExpected;
  } catch (_err) {
    return false;
  }
}

function findReferenceCandidates(bot, targetPos, properties = null, blockName = null) {
  const support = getSupportConstraint(blockName, properties);
  const cleanName = normalizeMinecraftName(blockName || '');
  if (support.ceilingOnly) {
    const above = bot.blockAt(targetPos.offset(0, 1, 0));
    if (above && isCeilingAnchorBlock(above)) {
      return [{ referenceBlock: above, faceVector: new Vec3(0, -1, 0) }];
    }
    return [];
  }
  if (support.ceilingOrFloorOnly) {
    const candidates = [];
    const below = bot.blockAt(targetPos.offset(0, -1, 0));
    if (below && below.boundingBox === 'block') {
      candidates.push({ referenceBlock: below, faceVector: new Vec3(0, 1, 0) });
    }
    const above = bot.blockAt(targetPos.offset(0, 1, 0));
    if (above && isCeilingAnchorBlock(above)) {
      candidates.push({ referenceBlock: above, faceVector: new Vec3(0, -1, 0) });
    }
    if (cleanName.endsWith('lantern') || candidates.length > 0) {
      return candidates;
    }
  }
  if (support.bottomOnly) {
    const belowPos = targetPos.offset(0, -1, 0);
    const below = bot.blockAt(belowPos);
    if (!below) return [];
    const belowName = normalizeMinecraftName(below.name);
    if (support.validBaseBlocks) {
      if (!support.validBaseBlocks.has(belowName)) return [];
      return [{ referenceBlock: below, faceVector: new Vec3(0, 1, 0) }];
    }
    if (below.boundingBox === 'block') {
      return [{ referenceBlock: below, faceVector: new Vec3(0, 1, 0) }];
    }
    return [];
  }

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

  const normal = [];
  const interactive = [];
  for (const dir of offsets) {
    const neighborPos = targetPos.plus(dir);
    if ((preferTop && dir.y === -1) || ((properties?.half === 'bottom' || properties?.type === 'bottom') && dir.y === 1)) continue;
    const neighbor = bot.blockAt(neighborPos);
    if (neighbor && neighbor.boundingBox === 'block') {
      const candidate = {
        referenceBlock: neighbor,
        faceVector: dir.scaled(-1),
      };
      if (isInteractiveBlock(neighbor.name)) interactive.push(candidate);
      else normal.push(candidate);
    }
  }
  return [...normal, ...interactive];
}

function findReferenceBlock(bot, targetPos, properties = null, blockName = null) {
  return findReferenceCandidates(bot, targetPos, properties, blockName)[0] || null;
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
  isNaturalSiteObstacle,
  findReferenceCandidates,
  stepOutOfBlock,
  isInsideBotHitbox,
  isFixtureAliasMatch,
  tryApplySecondaryFixture,
};
