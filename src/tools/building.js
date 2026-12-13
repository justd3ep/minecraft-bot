'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { BlueprintEngine } = require('../planning/blueprint-engine');
const { executeStructureEdits } = require('../planning/structure-inspector');
const { SKILL_GENERATOR_NAMES, listSkillGenerators } = require('../builder/skill-adapter');
const { summarizeInventory } = require('./inventory');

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
      name: 'place_block',
      category: 'building',
      description: 'Place a single block from inventory at coordinates (x, y, z).',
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
      async execute({ blockType, x, y, z }, { bot }) {
        const targetName = normalizeMinecraftName(blockType);
        const item = (bot.inventory?.items() || []).find(
          (i) => normalizeMinecraftName(i.name) === targetName
        );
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

        if (bot.entity.position.distanceTo(targetPos) > 4.2) {
          await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3));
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
        await bot.placeBlock(refBlock, faceVec);

        const placed = bot.blockAt(targetPos);
        return {
          ok: true,
          placedBlock: placed?.name || targetName,
          position: { x, y, z },
        };
      },
    },
    {
      name: 'edit_structure',
      category: 'building',
      description:
        'Repair, patch, finish, or clean up an existing structure in one batch call. Supports operations: walls (preserves existing doors/logs/blocks), roof, floor, fill_air, place, and clear (removes doorway/interior debris like cobblestone or dirt).',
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
                  enum: ['walls', 'roof', 'floor', 'fill_air', 'clear', 'place'],
                  description: 'Edit action: walls fills missing border air gaps; roof/floor/fill_air fill air spans; clear digs debris; place sets one block.',
                },
                block: {
                  type: 'string',
                  description: 'Minecraft block name to place (required for walls, roof, floor, fill_air, place).',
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
        const materialCheck = BlueprintEngine.checkInventoryMaterials(blueprint, inv);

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
      async execute(args, { bot, abortSignal }) {
        const origin = resolveOrigin(bot, args.originX, args.originY, args.originZ);
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        const inv = summarizeInventory(bot).counts;
        const materialCheck = BlueprintEngine.checkInventoryMaterials(blueprint, inv);

        if (!materialCheck.hasAllMaterials && !args.allowPartial) {
          return {
            ok: false,
            errorCode: 'MISSING_BUILD_MATERIALS',
            error: `Missing required materials to build "${blueprint.name}". Gather or craft missing items first.`,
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
  ];
}

module.exports = {
  createBuildingTools,
};
