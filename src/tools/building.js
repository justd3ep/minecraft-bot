'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { BlueprintEngine } = require('../planning/blueprint-engine');
const { executeStructureEdits, isStrongArchitecturalBlock } = require('../planning/structure-inspector');
const { loadSchematic } = require('../builder/schematic-library');
const { SKILL_GENERATOR_NAMES, listSkillGenerators } = require('../builder/skill-adapter');
const { summarizeInventory } = require('./inventory');
const { planUpperFloor } = require('../planning/upper-floor-planner');
const { verifyAdditions } = require('../planning/addition-verifier');
const { getStructureObjective } = require('../ai/objective');
const { isCreative, ensureBuildItem, reachBuildTarget } = require('../bot/creative');

const ALL_BUILD_TEMPLATES = Array.from(
  new Set([
    ...SKILL_GENERATOR_NAMES,
    'cottage',
    'wooden_house',
    'shelter',
    'platform',
    'custom',
  ])
);

function resolveOrigin(bot, originX, originY, originZ) {
  if (originX !== undefined && originY !== undefined && originZ !== undefined) {
    return new Vec3(Math.floor(originX), Math.floor(originY), Math.floor(originZ));
  }
  const pos = bot.entity.position.floored();
  return pos.offset(2, 0, 2);
}

function createBuildingTools({ config, memoryManager, logger }) {
  return [
    {
      name: 'add_upper_floor',
      category: 'building',
      timeoutMs: 180000,
      description: 'Locally plan and construct straight stairs to an existing flat roof as an upper floor, preserving fixtures, a stair opening, and headroom. Preflights materials before any edits. Supply the full confirmed house bounds.',
      parameters: {
        type: 'object',
        properties: Object.fromEntries(['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'].map((k) => [k, { type: 'integer' }])),
        required: ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'],
        additionalProperties: false,
      },
      async execute(bounds, { bot, task, abortSignal }) {
        if (task && getStructureObjective(task.instruction) !== 'modify') {
          return {
            ok: false,
            errorCode: 'ADDITION_NOT_REQUESTED',
            error: 'The active task does not request modifications to an existing structure.',
          };
        }
        const plan = planUpperFloor(bot, bounds, { maxBlocks: config?.safety?.maxBuildBlocks || 400 });
        if (!plan.ok) return plan;
        const targetTask = task || { instruction: 'add stairs and an upper floor', progress: {} };
        targetTask.progress ||= {};
        targetTask.progress.additionBaseY = plan.baseY;
        targetTask.progress.additionTargets = plan.targets;
        const result = await executeStructureEdits(
          bot,
          { operations: plan.operations, authorizedStructureBreak: true },
          { config, memoryManager, logger, abortSignal }
        );
        const verification = verifyAdditions(targetTask, bot);
        return {
          ...result,
          ok: result.ok && verification.complete,
          ...(!verification.complete && result.ok
            ? { errorCode: 'STRUCTURE_EDIT_INCOMPLETE', error: 'Upper floor target blocks or stair access could not be verified.' }
            : {}),
          floorY: plan.floorY,
          steps: plan.steps,
          direction: plan.direction,
          verification,
        };
      },
    },
    {
      name: 'place_block',
      category: 'building',
      description: 'Place a single block at coordinates (x, y, z). Creative mode selects the item automatically and flies into reach; survival uses inventory.',
      parameters: {
        type: 'object',
        properties: {
          blockType: { type: 'string', description: 'Minecraft block item name in inventory.' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['blockType', 'x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ blockType, x, y, z }, { bot, abortSignal }) {
        const targetName = normalizeMinecraftName(blockType);
        const item = await ensureBuildItem(bot, targetName, { abortSignal });
        if (!item) {
          return {
            ok: false,
            errorCode: 'MISSING_ITEM',
            error: `No "${targetName}" found in inventory.`,
          };
        }

        const targetPos = new Vec3(x, y, z);
        const existing = bot.blockAt(targetPos);
        if (existing && existing.boundingBox === 'block') {
          return {
            ok: false,
            errorCode: 'POSITION_OCCUPIED',
            error: `Position (${x}, ${y}, ${z}) is already occupied by ${existing.name}.`,
          };
        }

        const isInsideBotHitbox = () => {
          const feet = bot.entity?.position?.floored?.();
          if (!feet) return false;
          return feet.x === x && feet.z === z && (y === feet.y || y === feet.y + 1);
        };

        if (isCreative(bot)) await reachBuildTarget(bot, targetPos, { abortSignal, config });

        if (!isCreative(bot) && isInsideBotHitbox() && typeof bot.pathfinder?.goto === 'function') {
          for (const stepDir of [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]) {
            const standPos = targetPos.plus(stepDir);
            const standBlock = bot.blockAt(standPos);
            const headBlock = bot.blockAt(standPos.offset(0, 1, 0));
            const floorBlock = bot.blockAt(standPos.offset(0, -1, 0));
            if (
              (!standBlock || standBlock.boundingBox === 'empty') &&
              (!headBlock || headBlock.boundingBox === 'empty') &&
              floorBlock &&
              floorBlock.boundingBox === 'block'
            ) {
              let stepTimer = null;
              try {
                await Promise.race([
                  bot.pathfinder.goto(new goals.GoalBlock(standPos.x, standPos.y, standPos.z)),
                  new Promise((_, reject) => {
                    stepTimer = setTimeout(() => reject(new Error('Step aside timed out')), 2500);
                  }),
                ]);
              } catch (_err) {
                bot.pathfinder?.setGoal?.(null);
              } finally {
                if (stepTimer) clearTimeout(stepTimer);
              }
              if (!isInsideBotHitbox()) break;
            }
          }
        }

        if (isInsideBotHitbox()) {
          return {
            ok: false,
            errorCode: 'POSITION_OCCUPIED_BY_BOT',
            error: `Cannot place ${targetName} at (${x}, ${y}, ${z}) because the bot is standing inside that block.`,
          };
        }

        if (!isCreative(bot) && bot.entity.position.distanceTo(targetPos) > 4.2) {
          let moveTimer = null;
          try {
            await Promise.race([
              bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3)),
              new Promise((_, reject) => {
                moveTimer = setTimeout(() => reject(new Error('Navigation timed out')), 5000);
              }),
            ]);
          } finally {
            if (moveTimer) clearTimeout(moveTimer);
          }
        }

        const offsets = [
          new Vec3(0, -1, 0),
          new Vec3(1, 0, 0),
          new Vec3(-1, 0, 0),
          new Vec3(0, 0, 1),
          new Vec3(0, 0, -1),
          new Vec3(0, 1, 0),
        ];

        let refBlock = null;
        let faceVec = null;
        for (const dir of offsets) {
          const neighbor = bot.blockAt(targetPos.plus(dir));
          if (neighbor && neighbor.boundingBox === 'block') {
            refBlock = neighbor;
            faceVec = dir.scaled(-1);
            break;
          }
        }

        if (!refBlock) {
          return {
            ok: false,
            errorCode: 'NO_REFERENCE_BLOCK',
            error: `Cannot place block in mid-air at (${x}, ${y}, ${z}) with no adjacent solid block.`,
          };
        }

        await bot.equip(item, 'hand');
        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(refBlock.position.offset(0.5, 0.5, 0.5).plus(faceVec.scaled(0.5)), true);
        }
        await bot.placeBlock(refBlock, faceVec);

        let placed = bot.blockAt(targetPos);
        if (placed?.name !== targetName) {
          await new Promise((r) => setTimeout(r, 80));
          placed = bot.blockAt(targetPos);
        }
        return {
          ...(placed?.name === targetName
            ? { placedBlock: placed.name }
            : {
                errorCode: 'PLACEMENT_NOT_VERIFIED',
                error: `Expected ${targetName} at (${x}, ${y}, ${z}); placement was not verified.`,
              }),
          ok: placed?.name === targetName,
          position: { x, y, z },
        };
      },
    },
    {
      name: 'edit_structure',
      category: 'building',
      description:
        'Repair or extend an existing structure in one batch. Operations: stairs (supported solid-block steps from x/y/z, steps, direction), walls, roof, floor, fill_air, place, clear. For upper floors, split floor rectangles around the stair opening and preserve headroom.',
      timeoutMs: 180000,
      parameters: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            minItems: 1,
            maxItems: 30,
            description: 'Ordered list of clear/repair/build operations.',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['walls', 'roof', 'floor', 'fill_air', 'clear', 'place', 'stairs'],
                  description: 'Edit action: walls fills missing border air gaps; roof/floor/fill_air fill air spans; clear digs debris; place sets one block.',
                },
                block: {
                  type: 'string',
                  description: 'Minecraft block name to place (required for walls, roof, floor, fill_air, place, stairs).',
                },
                pillarMaterial: {
                  type: 'string',
                  description: 'Optional corner pillar block (e.g. oak_log) for op="walls".',
                },
                minX: { type: 'integer' },
                minY: { type: 'integer' },
                minZ: { type: 'integer' },
                maxX: { type: 'integer' },
                maxY: { type: 'integer' },
                maxZ: { type: 'integer' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                z: { type: 'integer' },
                steps: { type: 'integer', minimum: 2, maximum: 16, description: 'For stairs: number of ascending solid-block steps.' },
                direction: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'For stairs: direction of ascent from x/y/z.' },
                onlyBlocks: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'For op="clear", restrict digging to these block types (e.g. ["cobblestone","dirt","grass_block"]).',
                },
                replaceNaturalGround: {
                  type: 'boolean',
                  default: false,
                  description: 'For op="floor", allow replacing dirt/grass_block/stone under the floor.',
                },
                replaceExisting: {
                  type: 'boolean',
                  default: false,
                  description: 'Allow replacing existing non-station blocks instead of only filling air.',
                },
              },
              required: ['op'],
              allOf: [{ if: { properties: { op: { const: 'stairs' } } }, then: { required: ['block', 'x', 'y', 'z', 'steps', 'direction'] } }],
              additionalProperties: false,
            },
          },
          authorizedStructureBreak: {
            type: 'boolean',
            default: false,
            description: 'Set true when user explicitly asked to remodel/remove blocks in a protected build.',
          },
        },
        required: ['operations'],
        additionalProperties: false,
      },
      async execute({ operations, authorizedStructureBreak = false }, { bot, abortSignal }) {
        return executeStructureEdits(
          bot,
          { operations, authorizedStructureBreak },
          { config, memoryManager, logger, abortSignal }
        );
      },
    },
    {
      name: 'list_build_generators',
      category: 'building',
      requiresBot: false,
      description: 'List all 23 procedural architectural generators (house, castle, tower, bridge, windmill, lighthouse, etc.) and their parameters.',
      parameters: {
        type: 'object',
        properties: {
          generator: {
            type: 'string',
            description: 'Optional generator name to inspect detailed parameters for.',
          },
        },
        additionalProperties: false,
      },
      async execute({ generator }) {
        const all = await listSkillGenerators();
        if (generator) {
          const clean = normalizeMinecraftName(generator);
          const found = all.find((g) => g.name === clean);
          if (!found) {
            return {
              ok: false,
              errorCode: 'UNKNOWN_GENERATOR',
              error: `Unknown generator "${generator}". Available: ${all.map((g) => g.name).join(', ')}`,
            };
          }
          return { ok: true, generator: found };
        }
        return {
          ok: true,
          count: all.length,
          generators: all.map((g) => ({
            name: g.name,
            description: g.description,
            paramNames: g.params.map((p) => p.name),
          })),
        };
      },
    },
    {
      name: 'inspect_build_area',
      category: 'building',
      description: `Inspect terrain suitability and calculate exact materials for a structure blueprint (${ALL_BUILD_TEMPLATES.join(', ')}).`,
      parameters: {
        type: 'object',
        properties: {
          template: {
            type: 'string',
            enum: ALL_BUILD_TEMPLATES,
            default: 'house',
          },
          originX: { type: 'integer' },
          originY: { type: 'integer' },
          originZ: { type: 'integer' },
          width: { type: 'integer', minimum: 2, maximum: 64 },
          length: { type: 'integer', minimum: 2, maximum: 64 },
          height: { type: 'integer', minimum: 1, maximum: 64 },
          radius: { type: 'integer', minimum: 2, maximum: 32 },
          facing: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
          style: { type: 'string' },
          roofStyle: { type: 'string' },
          text: { type: 'string' },
          seed: { type: 'integer' },
          material: { type: 'string' },
          wallMaterial: { type: 'string' },
          floorMaterial: { type: 'string' },
          roofMaterial: { type: 'string' },
          params: { type: 'object', additionalProperties: true },
        },
        additionalProperties: false,
      },
      async execute(args, { bot }) {
        const origin = resolveOrigin(bot, args.originX, args.originY, args.originZ);
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager });
        const inv = summarizeInventory(bot).counts;
        const materialCheck = BlueprintEngine.checkInventoryMaterials(blueprint, inv, bot);

        return {
          ok: true,
          blueprintName: blueprint.name,
          source: blueprint.source || 'builtin',
          lint: blueprint.lint || null,
          area,
          materials: materialCheck,
        };
      },
    },
    {
      name: 'build_blueprint',
      category: 'building',
      description: `Generate and build any architectural structure (${ALL_BUILD_TEMPLATES.join(', ')}) with lint validation, material checking, and verification.`,
      timeoutMs: 180000,
      parameters: {
        type: 'object',
        properties: {
          template: {
            type: 'string',
            enum: ALL_BUILD_TEMPLATES,
            default: 'house',
          },
          name: { type: 'string' },
          originX: { type: 'integer' },
          originY: { type: 'integer' },
          originZ: { type: 'integer' },
          width: { type: 'integer', minimum: 2, maximum: 64 },
          length: { type: 'integer', minimum: 2, maximum: 64 },
          height: { type: 'integer', minimum: 1, maximum: 64 },
          radius: { type: 'integer', minimum: 2, maximum: 32 },
          facing: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
          axis: { type: 'string', enum: ['x', 'z'] },
          style: { type: 'string' },
          roofStyle: { type: 'string' },
          text: { type: 'string' },
          seed: { type: 'integer' },
          material: { type: 'string' },
          wallMaterial: { type: 'string' },
          floorMaterial: { type: 'string' },
          roofMaterial: { type: 'string' },
          pillarMaterial: { type: 'string' },
          windowMaterial: { type: 'string' },
          doorMaterial: { type: 'string' },
          includeWindows: { type: 'boolean' },
          includeDoor: { type: 'boolean' },
          includeRoof: { type: 'boolean' },
          includeCraftingTable: { type: 'boolean' },
          includeFurnace: { type: 'boolean' },
          includeChest: { type: 'boolean' },
          includeTorch: { type: 'boolean' },
          allowPartial: {
            type: 'boolean',
            default: false,
            description: 'If true, builds what materials are currently available instead of failing upfront.',
          },
          params: {
            type: 'object',
            description: 'Optional extra parameters passed directly to the builder generator (e.g. tiers, chimney, stripes, sails).',
            additionalProperties: true,
          },
          blocks: {
            type: 'array',
            description: 'Custom block offsets when template="custom".',
            items: {
              type: 'object',
              properties: {
                dx: { type: 'integer' },
                dy: { type: 'integer' },
                dz: { type: 'integer' },
                block: { type: 'string' },
              },
              required: ['dx', 'dy', 'dz', 'block'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, abortSignal, task }) {
        const origin = resolveOrigin(bot, args.originX, args.originY, args.originZ);
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        if (task) {
          task.progress ||= {};
          task.progress.latestBlueprintTargets = blueprint.blocks.length <= (config?.safety?.maxBuildBlocks || 400)
            ? blueprint.blocks.filter((b) => !b.skipPlacement).map((b) => ({
                x: origin.x + b.dx,
                y: origin.y + b.dy,
                z: origin.z + b.dz,
                block: b.block,
                ...(b.item ? { item: b.item } : {}),
              }))
            : [];
        }
        const inv = summarizeInventory(bot).counts;
        const materialCheck = BlueprintEngine.checkInventoryMaterials(blueprint, inv, bot);

        if (!materialCheck.hasAllMaterials && !args.allowPartial) {
          return {
            ok: false,
            errorCode: 'MISSING_BUILD_MATERIALS',
            error: isCreative(bot)
              ? `Creative item access is unavailable for: ${Object.keys(materialCheck.missing).join(', ')}. Check the item names and creative inventory API.`
              : `Missing required materials to build "${blueprint.name}". Gather or craft missing items first.`,
            origin: { x: origin.x, y: origin.y, z: origin.z },
            missingMaterials: materialCheck.missing,
            requiredMaterials: materialCheck.required,
          };
        }

        const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager });
        if (area.protectedConflict) {
          return {
            ok: false,
            errorCode: 'PROTECTED_AREA_CONFLICT',
            error: `Build area overlaps protected zone: ${area.protectedConflict.reason}`,
          };
        }
        if (area.hazardCount > 0) {
          return {
            ok: false,
            errorCode: 'BUILD_AREA_HAZARD',
            error: `Build area contains ${area.hazardCount} water/lava/fire hazard blocks. Choose a clear flat site.`,
            area,
          };
        }

        const result = await BlueprintEngine.executeBlueprint(bot, origin, blueprint, {
          config,
          memoryManager,
          logger,
          abortSignal,
        });

        if (result.ok && memoryManager) {
          memoryManager.saveLocation({
            name: args.name || blueprint.name,
            category: 'structure',
            dimension: bot.game?.dimension || 'overworld',
            x: origin.x,
            y: origin.y,
            z: origin.z,
            notes: `Built ${blueprint.name} (${result.verifiedCount}/${result.totalPlanned} verified)`,
          });
        }

        return result;
      },
    },
    {
      name: 'find_flat_build_site',
      category: 'building',
      description:
        'Find the best flat, hazard-free, non-protected (originX, originY, originZ) footprint nearby for a schematic or structure without overlapping existing buildings.',
      parameters: {
        type: 'object',
        properties: {
          filename: {
            type: 'string',
            description: 'Optional local .schem filename (e.g. tropica-3.schem) to auto-read width/length/height.',
          },
          width: { type: 'integer', minimum: 2, maximum: 64, default: 10 },
          length: { type: 'integer', minimum: 2, maximum: 64, default: 10 },
          height: { type: 'integer', minimum: 1, maximum: 64, default: 8 },
          centerX: { type: 'integer' },
          centerY: { type: 'integer' },
          centerZ: { type: 'integer' },
          radius: { type: 'integer', minimum: 6, maximum: 48, default: 28 },
          saveAsBase: {
            type: 'boolean',
            default: true,
            description: 'Save the chosen flat site in memory as "fit_base" and "base" so return_to_base brings the bot back here.',
          },
        },
        additionalProperties: false,
      },
      async execute(args, { bot }) {
        let width = args.width || 10;
        let length = args.length || 10;
        let height = args.height || 8;
        if (args.filename) {
          const loaded = await loadSchematic(args.filename, bot.version || '1.21.11');
          width = loaded.dimensions.width;
          length = loaded.dimensions.length;
          height = loaded.dimensions.height;
        }

        const pos = bot.entity.position.floored();
        const cx = Number.isFinite(args.centerX) ? Math.floor(args.centerX) : pos.x;
        const cy = Number.isFinite(args.centerY) ? Math.floor(args.centerY) : pos.y;
        const cz = Number.isFinite(args.centerZ) ? Math.floor(args.centerZ) : pos.z;
        const r = Math.max(6, Math.min(48, Math.floor(args.radius || 28)));

        const HAZARDS = new Set(['lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire']);
        const PASSABLE = new Set([
          'air',
          'cave_air',
          'void_air',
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
          'moss_carpet',
          'snow',
          'vine',
          'leaf_litter',
        ]);
        const isCanopy = (n) => n.endsWith('_leaves') || n === 'bee_nest' || n === 'beehive';

        // Cache surface Y & flags in radius + plot extents so evaluating candidate windows is O(1) per cell
        const minX = cx - r - Math.floor(width / 2);
        const maxX = cx + r + width;
        const minZ = cz - r - Math.floor(length / 2);
        const maxZ = cz + r + length;
        const colCache = new Map();

        for (let x = minX; x <= maxX; x++) {
          for (let z = minZ; z <= maxZ; z++) {
            let surfaceY = null;
            let topLeafY = null;
            let hazard = false;
            let arch = false;
            for (let y = Math.min(319, cy + 8); y >= Math.max(-63, cy - 8); y--) {
              const blk = bot.blockAt(new Vec3(x, y, z));
              if (!blk) continue;
              const name = normalizeMinecraftName(blk.name);
              if (HAZARDS.has(name)) {
                hazard = true;
                break;
              }
              if (isCanopy(name)) {
                if (topLeafY === null) topLeafY = y;
                continue;
              }
              if (!PASSABLE.has(name) && blk.boundingBox !== 'empty') {
                surfaceY = y;
                if (isStrongArchitecturalBlock(name)) arch = true;
                break;
              }
            }
            colCache.set(`${x},${z}`, { surfaceY, topLeafY, hazard, arch });
          }
        }

        const step = width >= 14 || length >= 14 ? 3 : 1;
        const candidates = [];

        for (let ox = cx - r; ox <= cx + r; ox += step) {
          for (let oz = cz - r; oz <= cz + r; oz += step) {
            let hazards = 0;
            let archOverlap = 0;
            let unloaded = 0;
            let protectedOverlap = false;
            const yFreq = new Map();

            for (let dx = 0; dx < width; dx++) {
              for (let dz = 0; dz < length; dz++) {
                const col = colCache.get(`${ox + dx},${oz + dz}`);
                if (!col || col.surfaceY === null) {
                  unloaded += 1;
                  continue;
                }
                if (col.hazard) hazards += 1;
                if (col.arch) archOverlap += 1;
                yFreq.set(col.surfaceY, (yFreq.get(col.surfaceY) || 0) + 1);
                if (!protectedOverlap && memoryManager && (dx % 4 === 0 || dz % 4 === 0)) {
                  if (memoryManager.isProtectedPosition(new Vec3(ox + dx, col.surfaceY + 1, oz + dz)).protected) {
                    protectedOverlap = true;
                  }
                }
              }
            }

            if (hazards > 0 || archOverlap > 0 || protectedOverlap || unloaded > width * length * 0.25) {
              continue;
            }

            // Pick dominant surface Y -> candidate originY sits cleanly on surfaceY + 1
            let dominantSurfaceY = cy - 1;
            let bestCount = -1;
            for (const [sy, cnt] of yFreq.entries()) {
              if (cnt > bestCount) {
                bestCount = cnt;
                dominantSurfaceY = sy;
              }
            }
            const originY = dominantSurfaceY + 1;

            let airBelowCount = 0;
            let bumpCount = 0;
            let canopyCount = 0;
            for (let dx = 0; dx < width; dx++) {
              for (let dz = 0; dz < length; dz++) {
                const col = colCache.get(`${ox + dx},${oz + dz}`);
                if (!col || col.surfaceY === null) {
                  airBelowCount += 1;
                  continue;
                }
                if (col.surfaceY < dominantSurfaceY) airBelowCount += dominantSurfaceY - col.surfaceY;
                else if (col.surfaceY > dominantSurfaceY) bumpCount += col.surfaceY - dominantSurfaceY;
                if (col.topLeafY !== null && col.topLeafY >= originY && col.topLeafY < originY + height) {
                  canopyCount += 1;
                }
              }
            }

            const dist = Math.round(Math.hypot(ox + width / 2 - cx, oz + length / 2 - cz) * 10) / 10;
            const directBonus = airBelowCount === 0 && bumpCount === 0 && canopyCount === 0 ? -1000 : 0;
            const score = directBonus + airBelowCount * 12 + bumpCount * 4 + canopyCount * 15 + dist * 0.5;
            candidates.push({
              originX: ox,
              originY,
              originZ: oz,
              airBelowCount,
              terrainBumpBlocks: bumpCount,
              distanceFromCenter: dist,
              flatEnoughDirect: airBelowCount === 0 && bumpCount === 0,
              score,
            });
          }
        }

        candidates.sort((a, b) => a.score - b.score);
        if (candidates.length === 0) {
          return {
            ok: false,
            errorCode: 'NO_FLAT_SITE_FOUND',
            error: `No ${width}x${length} hazard-free, non-overlapping site found within ${r} blocks of (${cx}, ${cy}, ${cz}).`,
          };
        }

        const top = candidates.slice(0, 3).map(({ score: _score, ...rest }) => rest);
        const best = top[0];
        let savedBaseLocation = null;
        if (memoryManager && best) {
          const dim = bot.game?.dimension || 'overworld';
          const notes = `Chosen flat ${width}x${length} build/base site (airBelow=${best.airBelowCount}, bumps=${best.terrainBumpBlocks})`;
          savedBaseLocation = memoryManager.saveLocation({
            name: 'fit_base',
            category: 'base',
            dimension: dim,
            x: best.originX,
            y: best.originY,
            z: best.originZ,
            notes,
          });
          if (args.saveAsBase !== false) {
            savedBaseLocation = memoryManager.saveLocation({
              name: 'base',
              category: 'base',
              dimension: dim,
              x: best.originX,
              y: best.originY,
              z: best.originZ,
              notes,
            });
          }
        }
        return {
          ok: true,
          dimensions: { width, height, length },
          bestSite: best,
          savedBaseLocation,
          alternatives: top.slice(1),
        };
      },
    },
  ];
}

module.exports = {
  createBuildingTools,
};
