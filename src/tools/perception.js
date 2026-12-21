'use strict';

const { Vec3 } = require('vec3');
const { evaluateSurvivalState, HOSTILE_MOB_TYPES } = require('../utils/safety');
const { normalizeMinecraftName } = require('../utils/validation');
const { detectStructureBounds, scanStructureRegion, computeSavedBlueprintRepairDiff } = require('../planning/structure-inspector');
const { getEquippedSlots } = require('./inventory');
const { capabilities } = require('../bot/creative');
const { scanCoversProject } = require('../planning/construction-verifier');
const { isCreative } = require('../bot/creative');
const { logReachableFrom, logApproaches } = require('./mining');
const { navigationFailure } = require('../bot/navigation-failures');

function createPerceptionTools({ config, memoryManager }) {
  return [
    {
      name: 'get_player_status',
      category: 'perception',
      description: 'Get bot health, hunger, position, dimension, time of day, held item, and immediate threats.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const pos = bot.entity.position;
        const survival = evaluateSurvivalState(bot, config);
        return {
          ok: true,
          username: bot.username,
          version: bot.version,
          dimension: bot.game?.dimension || 'overworld',
          gameMode: bot.game?.gameMode || 'survival',
          capabilities: capabilities(bot),
          position: {
            x: Math.round(pos.x * 100) / 100,
            y: Math.round(pos.y * 100) / 100,
            z: Math.round(pos.z * 100) / 100,
          },
          health: survival.health,
          food: survival.food,
          oxygen: bot.oxygenLevel ?? 20,
          isDay: bot.time ? bot.time.isDay : true,
          timeOfDay: bot.time?.timeOfDay ?? 0,
          equipped: getEquippedSlots(bot),
          survival,
        };
      },
    },
    {
      name: 'look_around',
      category: 'perception',
      description: 'Survey nearby blocks, resource blocks, crafting stations, chests, entities, and players around the bot.',
      parameters: {
        type: 'object',
        properties: {
          radius: {
            type: 'integer',
            minimum: 4,
            maximum: 64,
            default: 32,
            description: 'Search radius in loaded blocks (4 to 64). Explore to load more terrain.',
          },
        },
        additionalProperties: false,
      },
      async execute({ radius = 32 }, { bot }) {
        const pos = bot.entity.position;
        const interestingBlockNames = [
          'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log',
          'coal_ore', 'deepslate_coal_ore', 'iron_ore', 'deepslate_iron_ore',
          'copper_ore', 'gold_ore', 'diamond_ore', 'deepslate_diamond_ore',
          'crafting_table', 'furnace', 'blast_furnace', 'chest', 'barrel', 'water', 'lava',
          'oak_door', 'spruce_door', 'birch_door', 'dark_oak_door', 'white_bed', 'red_bed',
        ];
        const blockCounts = {};
        const notableBlocks = [];

        const interestingIds = new Set(
          interestingBlockNames
            .map((name) => bot.registry.blocksByName[name]?.id)
            .filter((id) => id !== undefined)
        );

        const foundPositions = bot.findBlocks({
          matching: (blk) => interestingIds.has(blk.type),
          maxDistance: radius,
          count: 80,
        });

        for (const vec of foundPositions) {
          const blk = bot.blockAt(vec);
          if (!blk) continue;
          blockCounts[blk.name] = (blockCounts[blk.name] || 0) + 1;
          if (
            [
              'crafting_table',
              'furnace',
              'chest',
              'barrel',
              'iron_ore',
              'diamond_ore',
              'coal_ore',
              'oak_door',
              'spruce_door',
              'birch_door',
              'white_bed',
              'red_bed',
            ].includes(blk.name)
          ) {
            if (notableBlocks.length < 20) {
              notableBlocks.push({
                name: blk.name,
                x: vec.x,
                y: vec.y,
                z: vec.z,
                distance: Number(pos.distanceTo(vec).toFixed(1)),
              });
            }
          }
        }

        const nearbyEntities = [];
        for (const entity of Object.values(bot.entities || {})) {
          if (!entity || entity === bot.entity || !entity.position) continue;
          const dist = pos.distanceTo(entity.position);
          if (dist > radius) continue;
          nearbyEntities.push({
            id: entity.id,
            name: entity.username || entity.name || entity.displayName || 'entity',
            type: entity.type,
            distance: Number(dist.toFixed(1)),
            position: {
              x: Math.round(entity.position.x * 10) / 10,
              y: Math.round(entity.position.y * 10) / 10,
              z: Math.round(entity.position.z * 10) / 10,
            },
          });
        }
        nearbyEntities.sort((a, b) => a.distance - b.distance);

        const groundBlock = bot.blockAt(pos.offset(0, -1, 0));

        return {
          ok: true,
          position: {
            x: Math.round(pos.x * 10) / 10,
            y: Math.round(pos.y * 10) / 10,
            z: Math.round(pos.z * 10) / 10,
          },
          standingOn: groundBlock?.name || 'unknown',
          radius,
          nearbyBlockSummary: blockCounts,
          notableBlocks,
          nearbyEntities: nearbyEntities.slice(0, 20),
        };
      },
    },
    {
      name: 'inspect_block',
      category: 'perception',
      description: 'Inspect the exact block and properties at coordinates (x, y, z).',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ x, y, z }, { bot }) {
        const vec = new Vec3(x, y, z);
        const block = bot.blockAt(vec);
        if (!block) {
          return {
            ok: false,
            errorCode: 'CHUNK_NOT_LOADED',
            error: `Block at (${x}, ${y}, ${z}) is outside loaded chunks.`,
          };
        }
        const protectedInfo = memoryManager ? memoryManager.isProtectedPosition(vec) : { protected: false };
        return {
          ok: true,
          position: { x, y, z },
          name: block.name,
          displayName: block.displayName,
          diggable: block.diggable,
          hardness: block.hardness,
          boundingBox: block.boundingBox,
          canDig: bot.canDigBlock(block),
          protected: protectedInfo.protected,
          protectionReason: protectedInfo.reason || null,
        };
      },
    },
    {
      name: 'inspect_blocks',
      category: 'perception',
      description: 'Inspect up to 32 exact block coordinates in ONE call. Prefer this over multiple inspect_block calls for walls, columns or confirmed repair targets.',
      parameters: { type: 'object', properties: { positions: { type: 'array', minItems: 1, maxItems: 32,
        items: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'y', 'z'], additionalProperties: false } } }, required: ['positions'], additionalProperties: false },
      async execute({ positions }, { bot }) {
        const blocks = positions.map(position => {
          const pos = new Vec3(position.x, position.y, position.z);
          const block = bot.blockAt(pos);
          return { position, loaded: Boolean(block), name: block?.name || null, properties: block?.getProperties?.() || {},
            protected: memoryManager?.isProtectedPosition(pos)?.protected || false };
        });
        return { ok: true, blocks, unloadedCount: blocks.filter(b => !b.loaded).length };
      },
    },
    {
      name: 'scan_structure',
      category: 'perception',
      description:
        'Scan a building in 3D. Supplied min/max bounds are always honored; omitted bounds are inferred within the supplied footprint. Returns exact rescanArgs, structured defect coordinates, layer maps, wall/roof completeness, stations, and debris.',
      parameters: {
        type: 'object',
        properties: {
          centerX: { type: 'integer', description: 'Optional center X near target structure (defaults to bot X).' },
          centerY: { type: 'integer', description: 'Optional center Y near target structure (defaults to bot Y).' },
          centerZ: { type: 'integer', description: 'Optional center Z near target structure (defaults to bot Z).' },
          searchRadius: { type: 'integer', minimum: 4, maximum: 24, default: 14 },
          minX: { type: 'integer' },
          minY: { type: 'integer' },
          minZ: { type: 'integer' },
          maxX: { type: 'integer' },
          maxY: { type: 'integer' },
          maxZ: { type: 'integer' },
          maxLayers: { type: 'integer', minimum: 1, maximum: 12, default: 8 },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, task }) {
        let bounds = null;
        const hasExplicitBounds =
          args.minX !== undefined &&
          args.minY !== undefined &&
          args.minZ !== undefined &&
          args.maxX !== undefined &&
          args.maxY !== undefined &&
          args.maxZ !== undefined;

        if (hasExplicitBounds) {
          bounds = {
            minX: args.minX,
            minY: args.minY,
            minZ: args.minZ,
            maxX: args.maxX,
            maxY: args.maxY,
            maxZ: args.maxZ,
          };
        } else {
          const detected = detectStructureBounds(bot, {
            ...args,
            centerX: args.centerX,
            centerY: args.centerY,
            centerZ: args.centerZ,
            searchRadius: args.searchRadius ?? 14,
          });
          if (!detected.ok) {
            return detected;
          }
          bounds = { ...detected.bounds };
          for (const key of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ']) {
            if (args[key] !== undefined) bounds[key] = args[key];
          }
        }

        for (const [min, max, limit] of [['minX', 'maxX', 64], ['minY', 'maxY', 64], ['minZ', 'maxZ', 64]]) {
          if (bounds[min] > bounds[max] || bounds[max] - bounds[min] + 1 > limit) {
            return {
              ok: false,
              errorCode: 'INVALID_STRUCTURE_BOUNDS',
              error: `Invalid ${min}/${max}: supply ordered bounds spanning at most ${limit} blocks.`,
              bounds,
            };
          }
        }
        const result = scanStructureRegion(bot, bounds, { maxLayers: args.maxLayers ?? 12 });
        const project = memoryManager?.projects?.get(task?.progress?.projectId);
        if (project && result.damageReport && !scanCoversProject(result, project)) result.damageReport = { ...result.damageReport, enclosureIntact: result.damageReport.isIntact, isIntact: false, overallVerdict: 'PARTIAL_SCAN', issues: [...result.damageReport.issues, 'Scan bounds cover only part of the saved build. Use the full project bounds for completion verification.'] };
        const savedStructure = memoryManager?.findConstructedStructureNear?.({
          dimension: bot.game?.dimension || 'overworld',
          min: { x: bounds.minX, y: bounds.minY, z: bounds.minZ },
          max: { x: bounds.maxX, y: bounds.maxY, z: bounds.maxZ },
        }) || null;
        const exactBlueprintDiff = savedStructure ? computeSavedBlueprintRepairDiff(bot, savedStructure) : null;
        return {
          ...result,
          ...(exactBlueprintDiff
            ? { repairMode: 'exact_repair', repairConfidence: exactBlueprintDiff.confidence, exactBlueprintDiff }
            : {}),
          boundsSource: hasExplicitBounds ? 'explicit' : Object.keys(args).some((key) => /^(min|max)[XYZ]$/.test(key)) ? 'mixed' : 'detected',
          inferredBounds: Object.keys(bounds).filter((key) => args[key] === undefined),
          rescanArgs: { minX: bounds.minX, maxX: bounds.maxX, minY: bounds.minY, maxY: bounds.maxY, minZ: bounds.minZ, maxZ: bounds.maxZ },
        };
      },
    },
    {
      name: 'find_nearest_block',
      category: 'perception',
      description: 'Search nearby terrain for one or more block types (e.g. oak_log, iron_ore, stone, chest).',
      parameters: {
        type: 'object',
        properties: {
          blockType: {
            type: 'string',
            description: 'Block name to find (e.g. oak_log, iron_ore, coal_ore, cobblestone, crafting_table, furnace).',
          },
          maxDistance: {
            type: 'integer',
            minimum: 2,
            maximum: 96,
            default: 48,
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 5,
          },
        },
        required: ['blockType'],
        additionalProperties: false,
      },
      async execute({ blockType, maxDistance = 48, count = 5 }, { bot }) {
        const targetName = normalizeMinecraftName(blockType);
        const candidateNames = [targetName];
        // Automatically include deepslate variant for ores
        if (targetName.endsWith('_ore') && !targetName.startsWith('deepslate_')) {
          candidateNames.push(`deepslate_${targetName}`);
        }

        const ids = candidateNames
          .map((n) => bot.registry.blocksByName[n]?.id)
          .filter((id) => id !== undefined);

        if (ids.length === 0) {
          return {
            ok: false,
            errorCode: 'UNKNOWN_BLOCK_TYPE',
            error: `Unknown Minecraft block type "${blockType}".`,
          };
        }

        const woodSearch = !isCreative(bot) && /_(log|wood|stem|hyphae)$/.test(targetName);
        let positions = bot.findBlocks({
          matching: ids,
          maxDistance,
          count: woodSearch ? Math.max(32, count) : count,
        });

        if (!positions || positions.length === 0) {
          return {
            ok: false,
            errorCode: 'BLOCK_NOT_FOUND',
            error: `No "${targetName}" found within ${maxDistance} blocks.`,
            searchedTypes: candidateNames,
          };
        }

        const botPos = bot.entity.position;
        const approaches = new Map();
        if (woodSearch) {
          positions.sort((a, b) => botPos.distanceTo(a) + Math.max(0, a.y - botPos.y - 3) * 8 -
            botPos.distanceTo(b) - Math.max(0, b.y - botPos.y - 3) * 8);
          positions = positions.filter(p => {
            if (navigationFailure(bot, 'harvest', p) || p.y - botPos.y > 7) return false;
            const direct = logReachableFrom(bot, p);
            const stand = direct ? botPos.floored() : logApproaches(bot, p)[0];
            if (!stand) return false;
            approaches.set(p.toString(), { x: stand.x, y: stand.y, z: stand.z });
            return true;
          }).slice(0, count);
          if (!positions.length) return { ok: false, errorCode: 'NO_REACHABLE_BLOCKS', searchedTypes: candidateNames,
            error: 'Logs were detected, but none has usable mining footing near your elevation or their approaches recently failed. Find a different trunk or a different cave exit; do not move directly to canopy coordinates.' };
        }
        const matches = positions.map((p) => {
          const blk = bot.blockAt(p);
          return {
            name: blk?.name || targetName,
            x: p.x,
            y: p.y,
            z: p.z,
            distance: Number(botPos.distanceTo(p).toFixed(2)),
            ...(woodSearch ? { approachPosition: approaches.get(p.toString()), suggestedTool: 'mine_block' } : {}),
          };
        });

        if (memoryManager && matches.length > 0) {
          memoryManager.recordResourceDeposit({
            resourceType: targetName,
            dimension: bot.game?.dimension || 'overworld',
            x: matches[0].x,
            y: matches[0].y,
            z: matches[0].z,
            estimatedCount: matches.length,
          });
        }

        return {
          ok: true,
          blockType: targetName,
          countFound: matches.length,
          nearest: matches[0],
          matches,
        };
      },
    },
    {
      name: 'find_nearest_entity',
      category: 'perception',
      description: 'Find the nearest entity (hostile mob, passive mob, player, dropped item, or specific entity name).',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['any', 'hostile', 'passive', 'player', 'item'],
            default: 'any',
          },
          entityName: {
            type: 'string',
            description: 'Optional exact entity or player name (e.g. zombie, cow, creeper).',
          },
          maxDistance: {
            type: 'number',
            minimum: 1,
            maximum: 96,
            default: 32,
          },
        },
        additionalProperties: false,
      },
      async execute({ category = 'any', entityName, maxDistance = 32 }, { bot }) {
        const targetName = entityName ? normalizeMinecraftName(entityName) : null;
        const botPos = bot.entity.position;
        const matches = [];

        for (const e of Object.values(bot.entities || {})) {
          if (!e || e === bot.entity || !e.position) continue;
          const dist = botPos.distanceTo(e.position);
          if (dist > maxDistance) continue;

          const name = normalizeMinecraftName(e.username || e.name || '');
          if (targetName && name !== targetName) continue;

          const isHostile = e.type === 'hostile' || HOSTILE_MOB_TYPES.has(name);
          const isPlayer = e.type === 'player';
          const isItem = e.name === 'item' || e.type === 'object';

          if (category === 'hostile' && !isHostile) continue;
          if (category === 'player' && !isPlayer) continue;
          if (category === 'item' && !isItem) continue;
          if (category === 'passive' && (isHostile || isPlayer || isItem)) continue;

          matches.push({
            id: e.id,
            name: e.username || e.name || 'entity',
            type: e.type,
            distance: Number(dist.toFixed(2)),
            position: {
              x: Math.round(e.position.x * 100) / 100,
              y: Math.round(e.position.y * 100) / 100,
              z: Math.round(e.position.z * 100) / 100,
            },
          });
        }

        matches.sort((a, b) => a.distance - b.distance);
        if (matches.length === 0) {
          return {
            ok: false,
            errorCode: 'ENTITY_NOT_FOUND',
            error: `No matching ${entityName || category} entity found within ${maxDistance} blocks.`,
          };
        }

        return {
          ok: true,
          nearest: matches[0],
          matches: matches.slice(0, 10),
        };
      },
    },
    {
      name: 'get_nearby_players',
      category: 'perception',
      description: 'List players currently online and whether they are within visible range with coordinates.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, { bot }) {
        const botPos = bot.entity.position;
        const players = [];

        for (const [username, player] of Object.entries(bot.players || {})) {
          if (username === bot.username) continue;
          const entity = player?.entity;
          const entry = {
            username,
            inRange: Boolean(entity),
            ping: player?.ping ?? null,
            distance: entity ? Number(botPos.distanceTo(entity.position).toFixed(2)) : null,
            position: entity
              ? {
                  x: Math.round(entity.position.x * 100) / 100,
                  y: Math.round(entity.position.y * 100) / 100,
                  z: Math.round(entity.position.z * 100) / 100,
                }
              : null,
          };
          players.push(entry);

          if (memoryManager) {
            memoryManager.upsertPlayer({
              username,
              position: entity?.position || null,
            });
          }
        }

        return {
          ok: true,
          count: players.length,
          players,
        };
      },
    },
  ];
}

module.exports = {
  createPerceptionTools,
};
