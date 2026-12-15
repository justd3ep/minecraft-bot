'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { placeWithState, checkDoorPlacement, isHorizontalDirectionalBlock, inferDefaultFacing } = require('../builder/autobuild-policy');
const { BlueprintEngine } = require('../planning/blueprint-engine');
const { executeStructureEdits, expandEditOperations } = require('../planning/structure-inspector');
const { projectsFor } = require('../memory/build-projects');
const { runBlueprint } = require('../planning/project-runner');
const { requestedTemplates, ownedZone } = require('../memory/project-state');
const { loadSchematic } = require('../builder/schematic-library');
const { SKILL_GENERATOR_NAMES, listSkillGenerators } = require('../builder/skill-adapter');
const { summarizeInventory } = require('./inventory');
const { planUpperFloor } = require('../planning/upper-floor-planner');
const { verifyAdditions } = require('../planning/addition-verifier');
const { getStructureObjective } = require('../ai/objective');
const { isCreative, ensureBuildItem, reachBuildTarget } = require('../bot/creative');
const { findBuildSites } = require('../planning/build-site-planner');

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
  const projects = projectsFor(memoryManager, config);
  const applySavedEdits = async (bot, args, { task, abortSignal }) => {
    const maxOpBlocks = Math.max(1500, config?.safety?.maxBuildBlocks || 2500);
    const expanded = expandEditOperations(bot, args.operations, { maxOpBlocks });
    if ((expanded.clearTargets.length || expanded.placeTargets.length) && expanded.warnings.some(w => /^Skipped /i.test(w))) return { ok: false, complete: false, errorCode: 'INVALID_STRUCTURE_EDITS', error: expanded.warnings.filter(w => /^Skipped /i.test(w)).join(' '), warnings: expanded.warnings };
    if (expanded.clearTargets.length === 0 && expanded.placeTargets.length === 0) {
      return {
        ok: false,
        errorCode: 'NO_VALID_EDITS',
        error: expanded.warnings[0] || 'No valid clear or placement operations specified.',
        warnings: expanded.warnings,
      };
    }
    const saved = projects?.register(task, bot, 'edit', { ...args, clearTargets: expanded.clearTargets, placeTargets: expanded.placeTargets, stairFlights: expanded.stairFlights,
      identity: { operations: args.operations, authorizedStructureBreak: args.authorizedStructureBreak } });
    const allowedProtectionNames = saved?.project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data)) || [];
    const result = await executeStructureEdits(bot, args, { config, memoryManager, logger, abortSignal, allowedProtectionNames, expandedPlan: expanded });
    const complete = result.complete === true;
    if (saved) projects.update(saved.project.id, saved.component.id, { ...result, complete }, task);
    return { ...result, complete, ...(saved ? { projectId: saved.project.id } : {}) };
  };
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
        const result = await applySavedEdits(
          bot,
          { operations: plan.operations, authorizedStructureBreak: true },
          { task, abortSignal }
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
          facing: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'Optional block facing (for stairs, doors, furnaces, chests).' },
          half: { type: 'string', enum: ['top', 'bottom'], description: 'Optional slab/stair half orientation.' },
        },
        required: ['blockType', 'x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ blockType, x, y, z, facing, half }, { bot, abortSignal }) {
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
        const doorCheck = checkDoorPlacement(bot, targetPos, targetName);
        if (!doorCheck.ok) {
          return {
            ok: false,
            errorCode: doorCheck.errorCode,
            error: doorCheck.reason,
          };
        }

        const isDoor = targetName.endsWith('_door') || targetName === 'iron_door';
        const isInsideBotHitbox = () => {
          const feet = bot.entity?.position?.floored?.();
          if (!feet) return false;
          return feet.x === x && feet.z === z && (y === feet.y || y === feet.y + 1 || (isDoor && y + 1 === feet.y));
        };

        const offsets = half === 'top'
          ? [
              new Vec3(0, 1, 0),
              new Vec3(1, 0, 0),
              new Vec3(-1, 0, 0),
              new Vec3(0, 0, 1),
              new Vec3(0, 0, -1),
              new Vec3(0, -1, 0),
            ]
          : [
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
          if ((half === 'top' && dir.y === -1) || (half === 'bottom' && dir.y === 1)) continue;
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

        if (isCreative(bot)) {
          await reachBuildTarget(bot, targetPos, {
            referenceBlock: refBlock,
            faceVector: faceVec,
            abortSignal,
            config,
            blockHeight: isDoor ? 2 : 1,
          });
        }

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

        if (!isCreative(bot) && (bot.entity.position.distanceTo(targetPos) > 3.9 || (bot.entity.position.y - targetPos.y) > 2)) {
          let moveTimer = null;
          try {
            await Promise.race([
              bot.pathfinder.goto(new goals.GoalNear(x, y, z, 2)),
              new Promise((_, reject) => {
                moveTimer = setTimeout(() => reject(new Error('Navigation timed out')), 5000);
              }),
            ]);
          } finally {
            if (moveTimer) clearTimeout(moveTimer);
          }
        }

        await bot.equip(item, 'hand');
        const effectiveFacing = facing || (isHorizontalDirectionalBlock(targetName) ? inferDefaultFacing(bot, targetPos, targetName) : null);
        if (effectiveFacing || half) {
          await placeWithState(
            bot,
            refBlock,
            faceVec,
            { block: targetName },
            { ...(effectiveFacing ? { facing: effectiveFacing } : {}), ...(half ? { half } : {}) },
            { abortSignal }
          );
        } else {
          await placeWithState(bot, refBlock, faceVec, { block: targetName }, {}, { abortSignal });
        }

        let placed = bot.blockAt(targetPos);
        if (placed?.name !== targetName) {
          await new Promise((r) => setTimeout(r, 80));
          placed = bot.blockAt(targetPos);
        }
        if (isDoor && bot.blockAt(targetPos.offset(0, 1, 0))?.name !== targetName) {
          await new Promise(r => setTimeout(r, 80));
          placed = bot.blockAt(targetPos);
        }
        const actualProps = placed?.getProperties?.() || {};
        const facingOk = !facing || String(actualProps.facing) === facing;
        const halfOk = !half || String(actualProps.half || actualProps.type) === half;
        const doorComplete = !isDoor || bot.blockAt(targetPos.offset(0, 1, 0))?.name === targetName;
        const verified = placed?.name === targetName && facingOk && halfOk && doorComplete;
        return {
          ...(verified
            ? { placedBlock: placed.name, ...(actualProps.facing ? { facing: actualProps.facing } : {}) }
            : {
                errorCode: !doorComplete ? 'DOOR_NOT_VERIFIED' : placed?.name === targetName ? 'BLOCK_FACING_MISMATCH' : 'PLACEMENT_NOT_VERIFIED',
                error: !doorComplete ? `The upper half of ${targetName} at (${x}, ${y + 1}, ${z}) was not verified.` : placed?.name === targetName
                  ? `Placed state at (${x}, ${y}, ${z}) does not match requested facing=${facing || 'any'}, half=${half || 'any'}; got ${JSON.stringify(actualProps)}.`
                  : `Expected ${targetName} at (${x}, ${y}, ${z}); placement was not verified.`,
              }),
          ok: verified,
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
                steps: { type: 'integer', minimum: 2, maximum: 16, description: 'For stairs: number of ascending steps.' },
                direction: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'For stairs: direction of ascent from x/y/z.' },
                supportBlock: { type: 'string', description: 'For stairs when block ends in "_stairs": optional solid base block under each tread.' },
                facing: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'Optional block facing for op="place" (chests, furnaces, doors, stairs).' },
                half: { type: 'string', enum: ['top', 'bottom'], description: 'Optional slab/stair half orientation.' },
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
      async execute({ operations, authorizedStructureBreak = false }, { bot, abortSignal, task }) {
        return applySavedEdits(
          bot,
          { operations, authorizedStructureBreak },
          { task, abortSignal }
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
          autoSite: {
            type: 'boolean',
            default: false,
            description: 'When true (or when origin coordinates are omitted), automatically finds the best nearby flat site in one call.',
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
        const originValues = [args.originX, args.originY, args.originZ];
        if (originValues.some(v => v !== undefined) && !originValues.every(Number.isInteger)) return { ok: false, complete: false, errorCode: 'INVALID_BUILD_ORIGIN', error: 'Supply all three origin coordinates or select a ground site automatically; partial coordinates cannot be used.' };
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        const requested = requestedTemplates(task?.instruction);
        if (requested.length && !requested.includes(blueprint.template) && !['custom', 'schematic'].includes(blueprint.template)) return { ok: false, complete: false, errorCode: 'BUILD_DESIGN_MISMATCH', error: `Requested ${requested.join(' / ')} but the tool selected ${blueprint.template}. Choose the requested generator or an explicit custom design; no project or blocks were changed.` };
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 400;
        if ((blueprint.blocks || []).length > maxBuildBlocks) {
          return {
            ok: false,
            complete: false,
            errorCode: 'BLUEPRINT_TOO_LARGE',
            error: `Blueprint "${blueprint.name}" requires ${blueprint.blocks.length} blocks, exceeding MAX_BUILD_BLOCKS (${maxBuildBlocks}). Use smaller dimensions or split into smaller components.`,
          };
        }
        let origin = resolveOrigin(bot, args.originX, args.originY, args.originZ);
        const wantsAutoSite = (args.autoSite === true || (args.originX === undefined && args.originZ === undefined)) &&
          !task?.progress?.resumeExistingProject &&
          blueprint.template !== 'custom';
        if (wantsAutoSite && bot?.entity) {
          const dims = blueprint.dimensions || { width: args.width || 10, height: args.height || 8, length: args.length || 10 };
          const pos = bot.entity.position.floored();
          const report = await findBuildSites(bot, {
            width: dims.width,
            length: dims.length,
            height: dims.height,
            centerX: pos.x,
            centerY: pos.y,
            centerZ: pos.z,
            radius: 48,
            memoryManager,
            abortSignal,
          });
          if (!report.ok || !report.sites?.length) return { ok: false, complete: false, errorCode: report.errorCode || 'NO_FLAT_SITE_FOUND', error: report.error || 'No loaded ground site was found. No build started; the current flight height is not a foundation.' };
          if (report.ok && report.sites?.length) {
            const eligible = report.sites.filter(s => !s.requiresTerraforming);
            const chosen = eligible[0];
            if (!chosen) {
              return {
                ok: false,
                complete: false,
                errorCode: 'NO_FLAT_SITE_FOUND',
                error: `No naturally level ${dims.width}x${dims.length} site found within 48 blocks.`,
                alternatives: report.sites.slice(0, 3),
              };
            }
            origin = new Vec3(chosen.originX, chosen.originY, chosen.originZ);
            if (task) {
              task.progress ||= {};
              task.progress.selectedBuildSite = { ...chosen, ...dims, dimension: bot.game?.dimension || 'overworld' };
            }
            if (memoryManager) {
              const dim = bot.game?.dimension || 'overworld';
              const notes = `Auto-selected flat ${dims.width}x${dims.length} build site (airBelow=${chosen.airBelowCount}, bumps=${chosen.terrainBumpBlocks})`;
              memoryManager.saveLocation({ name: 'fit_base', category: 'base', dimension: dim, x: chosen.originX, y: chosen.originY, z: chosen.originZ, notes });
            }
          }
        }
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
        const data = { origin: { x: origin.x, y: origin.y, z: origin.z }, blueprint, allowPartial: args.allowPartial === true, allowFloating: /\b(?:floating|airborne|sky)\b/i.test(task?.instruction || ''),
          identity: { origin, blocks: blueprint.blocks, air: blueprint.air || [] } };
        const saved = projects?.register(task, bot, 'blueprint', data);
        const allowedProtectionNames = saved?.project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data)) || [];
        const result = await runBlueprint(bot, saved?.component.data || data, { config, memoryManager, logger, abortSignal, allowedProtectionNames, project: saved?.project });
        result.origin ||= data.origin;
        if (saved) { projects.update(saved.project.id, saved.component.id, result, task); result.projectId = saved.project.id; }

        if (result.ok && memoryManager) {
          memoryManager.saveLocation({
            name: args.name || blueprint.name,
            category: 'structure',
            dimension: bot.game?.dimension || 'overworld',
            x: origin.x,
            y: origin.y,
            z: origin.z,
            notes: `${result.complete ? 'Built' : 'Unfinished'} ${blueprint.name} (${result.verifiedCount}/${result.totalPlanned} verified)`,
          });
        }

        return result;
      },
    },
    {
      name: 'find_flat_build_site',
      category: 'building',
      description:
        'Compare nearby terrain at different elevations and return a naturally level, fully loaded footprint with minimal clearing. Surveys the whole requested plot, not just corners. Does not authorize flattening hills; allowTerraforming must be explicit for uneven sites.',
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
          radius: { type: 'integer', minimum: 6, maximum: 96, default: 48 },
          allowTerraforming: { type: 'boolean', default: false, description: 'Only true when the user wants terrain reshaped. Otherwise never recommend a hill or a footprint needing cut/fill work.' },
          saveAsBase: {
            type: 'boolean',
            default: true,
            description: 'Save the chosen flat site in memory as "fit_base" and "base" so return_to_base brings the bot back here.',
          },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, abortSignal, task }) {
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
        const radius = args.radius || 48;
        const report = await findBuildSites(bot, {
          width, length, height,
          centerX: args.centerX ?? pos.x, centerY: args.centerY ?? pos.y, centerZ: args.centerZ ?? pos.z,
          radius, memoryManager, abortSignal,
        });
        if (!report.ok) return report;
        const eligible = args.allowTerraforming ? report.sites : report.sites.filter(site => !site.requiresTerraforming);
        if (!eligible.length) return {
          ok: false, errorCode: 'NO_FLAT_SITE_FOUND',
          error: `No fully loaded, naturally level ${width}x${length} site found in the surveyed area. Scout or survey farther instead of clearing the current hill.`,
          dimensions: { width, height, length }, survey: report.survey,
          alternatives: report.sites.slice(0, 3),
          hint: 'Nearby uneven sites are estimates only. Set allowTerraforming=true only when terrain reshaping is explicitly wanted.',
        };
        const top = eligible.slice(0, 3), best = top[0];
        if (task) { task.progress ||= {}; task.progress.selectedBuildSite = { ...best, width, length, height, dimension: bot.game?.dimension || 'overworld' };
          if (task.id && task.status) memoryManager?.saveTask?.(task); }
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
          survey: report.survey,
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
