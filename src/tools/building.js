'use strict';

const { stopPathfinder } = require('../bot/plugins');
const { gotoWithGuard } = require('../bot/navigation-guard');
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { normalizeMinecraftName } = require('../utils/validation');
const { BlueprintEngine, isReplaceableGroundCover, findReferenceCandidates, stepOutOfBlock, isInsideBotHitbox, isFixtureAliasMatch, tryApplySecondaryFixture } = require('../planning/blueprint-engine');
const { clickWithinReach, checkDoorPlacement, getSupportConstraint, placeBlockSafely, placeWithState, isHorizontalDirectionalBlock, inferDefaultFacing } = require('../builder/autobuild-policy');
const { executeStructureEdits, expandEditOperations, previewStructureEdits, isStrongArchitecturalBlock } = require('../planning/structure-inspector');
const { projectsFor } = require('../memory/build-projects');
const { runBlueprint } = require('../planning/project-runner');
const { requestedTemplates, ownedZone, activeComponents, pendingComponents } = require('../memory/project-state');
const { createProjectTools } = require('./projects');
const { loadSchematic } = require('../builder/schematic-library');
const { findBuildSites } = require('../planning/build-site-planner');
const { SKILL_GENERATOR_NAMES, listSkillGenerators, blockStateToSurvivalItem } = require('../builder/skill-adapter');
const { summarizeInventory } = require('./inventory');
const { planUpperFloor } = require('../planning/upper-floor-planner');
const { verifyAdditions } = require('../planning/addition-verifier');
const { getStructureObjective } = require('../ai/objective');
const { validateArchitecture } = require('../builder/architecture-validator');
const { isCreative, ensureBuildItem, reachBuildTarget, prepareCreativeBreak } = require('../bot/creative');
const { summarizeToolMaterials } = require('../utils/game-mode');
const {
  sameOrigin,
  isRelocationRequested,
  getActiveBuildSite,
  anchorPendingBuildSite,
  recordBuildProgress,
  clearUncommittedAnchor,
  ensureNearBuildOrigin,
} = require('../planning/build-site-anchor');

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

function matchesSavedBlock(block, snapshot) {
  if (!block || !snapshot || normalizeMinecraftName(block.name) !== normalizeMinecraftName(snapshot.name || 'air')) return false;
  const actual = block.getProperties?.() || {};
  return Object.entries(snapshot.properties || {}).every(([key, value]) => String(actual[key]) === String(value));
}

function previewRollbackBatch(bot, batch) {
  const byPosition = new Map();
  for (const change of batch.changes) {
    const pos = change.position;
    if (!pos) continue;
    const key = `${pos.x},${pos.y},${pos.z}`;
    const prior = byPosition.get(key);
    byPosition.set(key, { ...change, before: prior?.before || change.before });
  }
  const changes = [...byPosition.values()].map(change => {
    const live = bot.blockAt(new Vec3(change.position.x, change.position.y, change.position.z));
    const status = !live ? 'unloaded'
      : matchesSavedBlock(live, change.before) ? 'already_restored'
        : matchesSavedBlock(live, change.after) ? 'ready' : 'conflict';
    return { position: change.position, before: change.before, after: change.after,
      current: live ? { name: live.name, properties: live.getProperties?.() || {} } : null, status };
  });
  return {
    totalChanges: batch.changes.length,
    targetCount: changes.length,
    conflictCount: changes.filter(change => change.status === 'conflict').length,
    unloadedCount: changes.filter(change => change.status === 'unloaded').length,
    changes: changes.slice(0, 30),
    omittedCount: Math.max(0, changes.length - 30),
  };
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
        properties: {
          ...Object.fromEntries(['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'].map((k) => [k, { type: 'integer' }])),
          previewOnly: { type: 'boolean', description: 'When true, plan and report floorY, stair direction, steps, and missingMaterials without editing blocks.' },
        },
        required: ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'],
        additionalProperties: false,
      },
      async execute({ previewOnly = false, ...bounds }, { bot, task, abortSignal }) {
        if (task && getStructureObjective(task.instruction) !== 'modify') {
          return {
            ok: false,
            errorCode: 'ADDITION_NOT_REQUESTED',
            error: 'The active task does not request modifications to an existing structure.',
          };
        }
        const plan = planUpperFloor(bot, bounds, { maxBlocks: config?.safety?.maxBuildBlocks || 400 });
        if (!plan.ok) return plan;
        if (previewOnly) {
          return {
            ok: true,
            previewOnly: true,
            baseY: plan.baseY,
            floorY: plan.floorY,
            direction: plan.direction,
            steps: plan.steps,
            clearCount: plan.clearCount,
            newCount: plan.newCount,
            neededMaterials: plan.neededMaterials,
            missingMaterials: plan.missingMaterials,
          };
        }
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
          hanging: { type: 'boolean', description: 'Optional for lanterns: set true to hang from ceiling/fence above.' },
        },
        required: ['blockType', 'x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute({ blockType, x, y, z, facing, half, hanging }, { bot, abortSignal }) {
        const targetName = normalizeMinecraftName(blockType);
        const itemKey = blockStateToSurvivalItem(targetName, hanging !== undefined ? { hanging: String(hanging) } : {}).item || targetName;
        const item = await ensureBuildItem(bot, itemKey, { abortSignal });
        if (!item) {
          return {
            ok: false,
            errorCode: 'MISSING_ITEM',
            error: `No "${itemKey}" found in inventory.`,
          };
        }

        const targetPos = new Vec3(x, y, z);
        const isDoor = targetName.endsWith('_door');
        const doorCheck = checkDoorPlacement(bot, targetPos, targetName);
        if (!doorCheck.ok) return { ok: false, errorCode: doorCheck.errorCode, error: doorCheck.reason };
        const existing = bot.blockAt(targetPos);
        if (existing && existing.boundingBox === 'block' && !isReplaceableGroundCover(existing)) {
          return {
            ok: false,
            errorCode: 'POSITION_OCCUPIED',
            error: `Position (${x}, ${y}, ${z}) is already occupied by ${existing.name}.`,
          };
        }
        if (
          existing &&
          isReplaceableGroundCover(existing) &&
          typeof bot.dig === 'function' &&
          config?.safety?.allowBlockBreaking !== false
        ) {
          try {
            await prepareCreativeBreak(bot);
            await bot.dig(existing);
          } catch (_digErr) {
            // Best-effort clear; server may still replace grass/snow
          }
        }

        if (isCreative(bot)) {
          await reachBuildTarget(bot, targetPos, { abortSignal, config });
        } else {
          if (isInsideBotHitbox(bot, targetPos)) {
            await stepOutOfBlock(bot, targetPos, { abortSignal });
          }
          if (isInsideBotHitbox(bot, targetPos)) {
            return {
              ok: false,
              errorCode: 'POSITION_OCCUPIED_BY_BOT',
              error: `Cannot place ${targetName} at (${x}, ${y}, ${z}) because the bot is standing inside that block.`,
            };
          }
          if (bot.entity.position.distanceTo(targetPos) > 4.2) {
            await gotoWithGuard(bot, new goals.GoalNear(x, y, z, 3), {
              timeoutMs: 5000,
              timeoutMessage: 'Navigation timed out',
              abortSignal,
            });
          }
          if (isInsideBotHitbox(bot, targetPos)) {
            await stepOutOfBlock(bot, targetPos, { abortSignal });
            if (isInsideBotHitbox(bot, targetPos)) {
              return {
                ok: false,
                errorCode: 'POSITION_OCCUPIED_BY_BOT',
                error: `Cannot place ${targetName} at (${x}, ${y}, ${z}) because the bot is still inside that block.`,
              };
            }
          }
        }

        const propHints = {
          ...(half ? { half } : {}),
          ...(hanging !== undefined ? { hanging: String(hanging) } : {}),
        };
        const allRefs = findReferenceCandidates(bot, targetPos, Object.keys(propHints).length ? propHints : null, targetName);
        if (allRefs.length === 0) {
          const constraint = getSupportConstraint(targetName, propHints);
          const belowBlk = bot.blockAt(targetPos.offset(0, -1, 0));
          const aboveBlk = bot.blockAt(targetPos.offset(0, 1, 0));
          return {
            ok: false,
            errorCode: 'NO_REFERENCE_BLOCK',
            error: constraint.ceilingOnly || constraint.ceilingOrFloorOnly
              ? `Cannot place ${targetName} at (${x}, ${y}, ${z}): block below (${x}, ${y - 1}, ${z}) is "${belowBlk?.name || 'air'}" and block above (${x}, ${y + 1}, ${z}) is "${aboveBlk?.name || 'air'}". Place a supporting floor below or fence/solid ceiling above first.`
              : constraint.bottomOnly
                ? `Cannot place ${targetName} at (${x}, ${y}, ${z}) because block below (${x}, ${y - 1}, ${z}) is "${belowBlk?.name || 'air'}" instead of a valid supporting substrate. Place the supporting block (e.g. dirt/sand/solid block) at (${x}, ${y - 1}, ${z}) first.`
                : `Cannot place block in mid-air at (${x}, ${y}, ${z}) with no adjacent solid block.`,
          };
        }
        const reachableRefs = allRefs.filter((r) => clickWithinReach(bot, r.referenceBlock, r.faceVector));
        const tryRefs = (reachableRefs.length > 0 ? reachableRefs : allRefs).slice(0, 2);

        await bot.equip(item, 'hand');
        let placed = bot.blockAt(targetPos);
        const effectiveFacing = facing || (isHorizontalDirectionalBlock(targetName) ? inferDefaultFacing(bot, targetPos, targetName) : null);
        for (let attemptIdx = 0; attemptIdx < tryRefs.length; attemptIdx++) {
          const activeRef = tryRefs[attemptIdx];
          try {
            if (effectiveFacing || half || hanging !== undefined) {
              await placeWithState(
                bot,
                activeRef.referenceBlock,
                activeRef.faceVector,
                { block: targetName },
                { ...(effectiveFacing ? { facing: effectiveFacing } : {}), ...(half ? { half } : {}), ...(hanging !== undefined ? { hanging: String(hanging) } : {}) },
                activeRef.delta,
                { abortSignal }
              );
            } else {
              if (typeof bot.lookAt === 'function') {
                await bot.lookAt(activeRef.referenceBlock.position.offset(0.5, 0.5, 0.5).plus(activeRef.faceVector.scaled(0.5)), true);
              }
              await placeWithState(bot, activeRef.referenceBlock, activeRef.faceVector, { block: targetName }, {}, activeRef.delta, { abortSignal });
            }
          } catch (_err) {
            // Try alternative face if available
          }
          placed = bot.blockAt(targetPos);
          if (placed?.name !== targetName) {
            await new Promise((r) => setTimeout(r, 90));
            placed = bot.blockAt(targetPos);
          }
          if (placed && isFixtureAliasMatch(placed.name, targetName)) {
            await tryApplySecondaryFixture(bot, targetPos, targetName, { abortSignal });
            placed = bot.blockAt(targetPos);
          }
          if (placed?.name === targetName || (placed && isFixtureAliasMatch(placed.name, targetName))) break;
          if (placed && placed.boundingBox === 'block' && !isReplaceableGroundCover(placed)) break;
        }
        if (isDoor && bot.blockAt(targetPos.offset(0, 1, 0))?.name !== targetName) {
          await new Promise(r => setTimeout(r, 80));
          placed = bot.blockAt(targetPos);
        }
        const actualProps = placed?.getProperties?.() || {};
        const facingOk = !facing || String(actualProps.facing) === facing;
        const halfOk = !half || String(actualProps.half || actualProps.type) === half;
        const doorComplete = !isDoor || bot.blockAt(targetPos.offset(0, 1, 0))?.name === targetName;
        const verified = (placed?.name === targetName || isFixtureAliasMatch(placed?.name, targetName)) && facingOk && halfOk && doorComplete;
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
                steps: { type: 'integer', minimum: 2, maximum: 16, description: 'For stairs: number of ascending solid-block steps.' },
                direction: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'For stairs: direction of ascent from x/y/z.' },
                supportBlock: { type: 'string', description: 'For stairs when block ends in "_stairs": optional solid base block under each tread.' },
                facing: { type: 'string', enum: ['north', 'south', 'east', 'west'], description: 'Optional block facing for op="place" (chests, furnaces, doors, stairs).' },
                half: { type: 'string', enum: ['top', 'bottom'], description: 'Optional slab/stair half orientation.' },
                hanging: { type: 'boolean', description: 'Optional for op="place" with lanterns: set true to hang from ceiling/fence above.' },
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
          previewOnly: { type: 'boolean', default: false, description: 'Return the exact planned block changes without editing the world.' },
        },
        required: ['operations'],
        additionalProperties: false,
      },
      async execute({ operations, authorizedStructureBreak = false, previewOnly = false }, { bot, abortSignal, task }) {
        const preview = previewStructureEdits(bot, operations);
        if (previewOnly) return { ok: true, preview };
        const repair = getStructureObjective(task?.instruction) === 'repair';
        const explicitRemodel = /\b(remove|demolish|replace|tear down|rebuild)\b/i.test(task?.instruction || '');
        if (repair && !explicitRemodel) {
          const broad = operations.some(op =>
            !['place', 'clear', 'floor'].includes(op.op) ||
            op.replaceExisting ||
            (op.op === 'floor' && preview.changeCount > 6) ||
            (op.op === 'clear' && !Number.isInteger(op.x)));
          const clearsBuiltBlocks = preview.changes.some(change =>
            change.action === 'clear' && isStrongArchitecturalBlock(change.before));
          if (broad || clearsBuiltBlocks || preview.changeCount > 16 || preview.unloaded.length) {
            return { ok: false, errorCode: 'REPAIR_DESIGN_UNVERIFIED',
              error: 'This repair exceeds confirmed point changes. Use the original blueprint or identify individual defects before editing.',
              preview };
          }
          authorizedStructureBreak = false;
        }
        return applySavedEdits(
          bot,
          { operations, authorizedStructureBreak },
          { task, abortSignal }
        );
      },
    },
    {
      name: 'rollback_structure_edits',
      category: 'building',
      description: 'Preview or revert the most recent recorded building/repair edit batch in this dimension. Refuses changed or unloaded target blocks and keeps history if rollback fails.',
      timeoutMs: 120000,
      parameters: {
        type: 'object',
        properties: {
          previewOnly: { type: 'boolean', default: false, description: 'Show recorded before/after targets and conflicts without editing the world.' },
        },
        additionalProperties: false,
      },
      async execute({ previewOnly = false }, { bot, abortSignal }) {
        const dimension = bot.game?.dimension || 'overworld';
        const batch = memoryManager?.getLastBuildEditHistory?.(dimension);
        if (!batch || !Array.isArray(batch.changes) || batch.changes.length === 0) {
          return {
            ok: false,
            errorCode: 'NO_EDIT_HISTORY',
            error: 'No recorded structure edit batch is available to roll back in this dimension.',
          };
        }
        const preview = previewRollbackBatch(bot, batch);
        if (previewOnly) return { ok: true, previewOnly: true, dimension, description: batch.description, ...preview };
        if (preview.conflictCount || preview.unloadedCount) {
          return {
            ok: false,
            errorCode: 'ROLLBACK_CONFLICT',
            error: 'Rollback stopped before editing because saved targets changed or are unloaded.',
            dimension,
            description: batch.description,
            ...preview,
          };
        }
        let restored = 0;
        let failed = 0;
        let processed = 0;
        for (const change of [...batch.changes].reverse()) {
          if (abortSignal?.aborted) break;
          processed += 1;
          const pos = new Vec3(change.position.x, change.position.y, change.position.z);
          const targetName = normalizeMinecraftName(change.before?.name || 'air');
          const live = bot.blockAt(pos);
          if (matchesSavedBlock(live, change.before)) {
            restored += 1;
            continue;
          }
          if (['air', 'cave_air', 'void_air'].includes(targetName)) {
            if (live && !['air', 'cave_air', 'void_air'].includes(live.name) && typeof bot.dig === 'function') {
              try {
                if (isCreative(bot)) await reachBuildTarget(bot, pos, { abortSignal, config });
                await bot.dig(live);
                if (matchesSavedBlock(bot.blockAt(pos), change.before)) restored += 1;
                else failed += 1;
              } catch (_e) {
                failed += 1;
              }
            } else {
              failed += 1;
            }
            continue;
          }
          try {
            if (live && !['air', 'cave_air', 'void_air'].includes(live.name) && typeof bot.dig === 'function') {
              await bot.dig(live);
            }
            const item = await ensureBuildItem(bot, targetName, { abortSignal });
            if (!item) { failed += 1; continue; }
            const ref = [
              new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
              new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0),
            ].map((d) => ({ ref: bot.blockAt(pos.plus(d)), face: d.scaled(-1) }))
              .find((entry) => entry.ref && entry.ref.boundingBox === 'block');
            if (!ref) { failed += 1; continue; }
            if (isCreative(bot)) await reachBuildTarget(bot, pos, { referenceBlock: ref.ref, faceVector: ref.face, abortSignal, config });
            await bot.equip(item, 'hand');
            await placeBlockSafely(bot, ref.ref, ref.face);
            const after = bot.blockAt(pos);
            if (matchesSavedBlock(after, change.before)) restored += 1;
            else failed += 1;
          } catch (_e) {
            failed += 1;
          }
        }
        if (processed < batch.changes.length) failed += batch.changes.length - processed;
        if (failed === 0) memoryManager?.deleteBuildEditHistory?.(batch.id, dimension);
        return {
          ok: failed === 0,
          ...((abortSignal?.aborted) ? { errorCode: 'CANCELLED' } : failed > 0 ? { errorCode: 'ROLLBACK_INCOMPLETE' } : {}),
          dimension,
          description: batch.description,
          restoredCount: restored,
          failedCount: failed,
          totalChanges: batch.changes.length,
        };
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
      async execute(args, { bot, task }) {
        const dimension = bot.game?.dimension || 'overworld';
        const explicitRelocate = isRelocationRequested(task?.instruction);
        const activeSite = explicitRelocate ? null : getActiveBuildSite({ task, memoryManager, dimension });
        const explicitOrigin = args.originX !== undefined && args.originY !== undefined && args.originZ !== undefined
          ? new Vec3(Math.floor(args.originX), Math.floor(args.originY), Math.floor(args.originZ))
          : null;
        const origin = explicitOrigin || (activeSite?.origin ? new Vec3(activeSite.origin.x, activeSite.origin.y, activeSite.origin.z) : resolveOrigin(bot));
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        const existingProject = task?.progress?.projectId ? projects?.get(task.progress.projectId) : null;
        const hadExistingProject = Boolean(existingProject);
        const data = {
          origin: { x: origin.x, y: origin.y, z: origin.z },
          blueprint,
          allowPartial: args.allowPartial === true,
          identity: { origin, blocks: blueprint.blocks, air: blueprint.air || [] },
        };
        // Inspection is read-only with respect to an unrelated build. Persisting a
        // blueprint here must never hijack the task's project, otherwise inspecting
        // an old tower during a new house task locks the house task to the tower.
        const requestedDesign = requestedTemplates(task?.instruction);
        const mismatchedRequest = requestedDesign.length > 0 &&
          !requestedDesign.includes(blueprint.template) &&
          !['custom', 'schematic'].includes(blueprint.template);
        const pendingDesign = existingProject
          ? pendingComponents(existingProject).find(c => ['blueprint', 'schematic'].includes(c.kind))
          : null;
        const pendingTemplate = pendingDesign?.data?.blueprint?.template;
        const mismatchedPending = Boolean(
          pendingTemplate && blueprint.template &&
          pendingTemplate !== blueprint.template &&
          !['custom', 'schematic'].includes(pendingTemplate) &&
          !['custom', 'schematic'].includes(blueprint.template)
        );
        const saved = mismatchedRequest || mismatchedPending
          ? null
          : projects?.register(task, bot, 'blueprint', data);
        const allowedProtectionNames = saved?.project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data)) || [];
        const canReuseZone = Boolean(
          saved ||
          task?.progress?.resumeExistingProject ||
          (activeSite && sameOrigin(origin, activeSite.origin)) ||
          (hadExistingProject && !mismatchedPending)
        );
        const ownZonePrefix = canReuseZone ? `build_${blueprint.name}_${origin.x}_${origin.y}_${origin.z}`.toLowerCase() : null;
        const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager, ownZonePrefix, allowedProtectionNames });
        const inv = summarizeInventory(bot).counts;
        const materialCheck = BlueprintEngine.checkInventoryMaterials(blueprint, inv, bot);

        return {
          ok: true,
          blueprintName: blueprint.name,
          source: blueprint.source || 'builtin',
          lint: blueprint.lint || null,
          architecture: validateArchitecture(blueprint),
          area,
          materials: summarizeToolMaterials(materialCheck),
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
          clearArea: {
            type: 'boolean',
            description: 'If true, nukes all non-protected blocks inside the footprint before building; by default natural terrain/foliage obstacles in the build volume are cleared automatically.',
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
        const dimension = bot.game?.dimension || 'overworld';
        const savedProject = projects?.get(task?.progress?.projectId);
        const savedBlueprints = savedProject ? activeComponents(savedProject).filter(component => component.kind === 'blueprint') : [];
        const savedBlueprint = savedBlueprints.find(component => originValues.every(Number.isInteger) && sameOrigin({ x: args.originX, y: args.originY, z: args.originZ }, component.data.origin))
          || savedBlueprints.find(component => component.id === task?.progress?.activeComponentId)
          || savedBlueprints.find(component => !component.complete)
          || savedBlueprints.at(-1);
        const onlyResumeArguments = Object.keys(args).every(key => ['originX', 'originY', 'originZ', 'allowPartial'].includes(key));
        if (savedBlueprint && onlyResumeArguments) {
          const savedOrigin = savedBlueprint.data.origin;
          if (originValues.every(Number.isInteger) && !sameOrigin({ x: args.originX, y: args.originY, z: args.originZ }, savedOrigin)) {
            return { ok: false, complete: false, errorCode: 'PROJECT_SITE_LOCKED', error: 'Resume must use the saved project origin; request a new project to build elsewhere.', origin: savedOrigin };
          }
          if (typeof args.allowPartial === 'boolean') {
            savedBlueprint.data.allowPartial = args.allowPartial;
            projects.save(savedProject);
          }
          if (task?.progress && !savedBlueprint.complete) task.progress.activeComponentId = savedBlueprint.id;
          const continuation = createProjectTools({ config, memoryManager, logger }).find(tool => tool.name === 'continue_project');
          const result = await continuation.execute({ projectId: savedProject.id }, { bot, task, abortSignal });
          if (result.complete) recordBuildProgress({ task, memoryManager, dimension, complete: true });
          return { ...result, origin: savedOrigin };
        }
        const blueprint = await BlueprintEngine.resolveBlueprint(args, bot.version || '1.21.11');
        const requested = requestedTemplates(task?.instruction);
        if (requested.length && !requested.includes(blueprint.template) && !['custom', 'schematic'].includes(blueprint.template)) {
          return {
            ok: false,
            complete: false,
            errorCode: 'BUILD_DESIGN_MISMATCH',
            error: `Requested ${requested.join(' / ')} but the tool selected ${blueprint.template}. Choose the requested generator or an explicit custom design; no project or blocks were changed.`,
          };
        }

        const explicitRelocate = isRelocationRequested(task?.instruction);
        const activeSite = explicitRelocate ? null : getActiveBuildSite({ task, memoryManager, dimension });
        const hasExplicitOrigin =
          args.originX !== undefined && args.originY !== undefined && args.originZ !== undefined;
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 400;
        if ((blueprint.blocks || []).length > maxBuildBlocks) {
          return {
            ok: false,
            complete: false,
            errorCode: 'BLUEPRINT_TOO_LARGE',
            error: `Blueprint "${blueprint.name}" requires ${blueprint.blocks.length} blocks, exceeding MAX_BUILD_BLOCKS (${maxBuildBlocks}). Use smaller dimensions or split into smaller components.`,
          };
        }
        let origin = hasExplicitOrigin
          ? new Vec3(Math.floor(args.originX), Math.floor(args.originY), Math.floor(args.originZ))
          : activeSite?.origin
            ? new Vec3(activeSite.origin.x, activeSite.origin.y, activeSite.origin.z)
            : resolveOrigin(bot, args.originX, args.originY, args.originZ);

        const wantsAutoSite = (args.autoSite === true || (!hasExplicitOrigin && !activeSite?.origin)) &&
          !task?.progress?.resumeExistingProject &&
          blueprint.template !== 'custom';
        if (wantsAutoSite && bot?.entity) {
          const dims = blueprint.dimensions || { width: args.width || 10, height: args.height || 8, length: args.length || 10 };
          const pos = bot.entity.position.floored();
          const report = await findBuildSites(bot, {
            width: dims.width, length: dims.length, height: dims.height,
            centerX: pos.x, centerY: pos.y, centerZ: pos.z, radius: 48,
            memoryManager, abortSignal,
          });
          if (!report.ok || !report.sites?.length) return { ok: false, complete: false, errorCode: report.errorCode || 'NO_FLAT_SITE_FOUND', error: report.error || 'No loaded ground site was found. No build started; the current flight height is not a foundation.' };
          if (report.ok && report.sites?.length) {
            const eligible = report.sites.filter(s => !s.requiresTerraforming);
            const chosen = eligible[0];
            if (!chosen) {
              return {
                ok: false, complete: false, errorCode: 'NO_FLAT_SITE_FOUND',
                error: `No naturally level ${dims.width}x${dims.length} site found within 48 blocks.`,
                alternatives: report.sites.slice(0, 3),
              };
            }
            origin = new Vec3(chosen.originX, chosen.originY, chosen.originZ);
            if (task) {
              task.progress ||= {};
              task.progress.selectedBuildSite = { ...chosen, ...dims, dimension };
            }
            if (memoryManager) {
              const notes = `Auto-selected flat ${dims.width}x${dims.length} build site (airBelow=${chosen.airBelowCount}, bumps=${chosen.terrainBumpBlocks})`;
              memoryManager.saveLocation({ name: 'fit_base', category: 'base', dimension, x: chosen.originX, y: chosen.originY, z: chosen.originZ, notes });
            }
          }
        }

        if (activeSite && (activeSite.remainingBlocks === undefined || activeSite.remainingBlocks > 0) && hasExplicitOrigin && !sameOrigin(origin, activeSite.origin)) {
          return {
            ok: false,
            errorCode: 'ACTIVE_BUILD_IN_PROGRESS',
            error: `Unfinished "${activeSite.blueprintName}" (${activeSite.remainingBlocks ?? 'unknown'} blocks left) is already underway at (${activeSite.origin.x}, ${activeSite.origin.y}, ${activeSite.origin.z}). Resume that exact origin instead of building somewhere else.`,
            activeOrigin: activeSite.origin,
          };
        }

        const maxBatchMs = Math.min(config?.safety?.buildBatchDurationMs ?? 125000, 125000);
        const batchDeadlineAt = Date.now() + maxBatchMs;
        await ensureNearBuildOrigin(bot, origin, { config, abortSignal });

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

        // Only require inventory materials for blocks NOT already placed at this origin
        const remainingSteps = (blueprint.blocks || []).filter((step) => {
          if (step.skipPlacement) return false;
          const existing = bot.blockAt(origin.offset(step.dx, step.dy, step.dz));
          return !existing || normalizeMinecraftName(existing.name) !== normalizeMinecraftName(step.block);
        });
        const inv = summarizeInventory(bot).counts;
        const materialCheck = BlueprintEngine.checkInventoryMaterials(
          { ...blueprint, blocks: remainingSteps },
          inv,
          bot
        );

        const hadExistingProject = Boolean(task?.progress?.projectId && projects?.get(task.progress.projectId));
        const data = {
          origin: { x: origin.x, y: origin.y, z: origin.z },
          blueprint,
          allowPartial: args.allowPartial === true,
          allowFloating: /\b(?:floating|airborne|sky)\b/i.test(task?.instruction || ''),
          identity: { origin, blocks: blueprint.blocks, air: blueprint.air || [] },
        };
        const allowedProtectionNames = hadExistingProject
          ? projects.get(task.progress.projectId).components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data))
          : [];
        const canReuseZone = Boolean(
          task?.progress?.resumeExistingProject ||
          (activeSite && sameOrigin(origin, activeSite.origin)) ||
          hadExistingProject
        );
        const ownZonePrefix = canReuseZone ? `build_${blueprint.name}_${origin.x}_${origin.y}_${origin.z}`.toLowerCase() : null;
        const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager, ownZonePrefix, allowedProtectionNames });
        if (area.protectedConflict) {
          if (activeSite && !activeSite.committed && sameOrigin(origin, activeSite.origin)) {
            clearUncommittedAnchor({ task, memoryManager, dimension });
          }
          return {
            ok: false,
            errorCode: 'PROTECTED_AREA_CONFLICT',
            error: `Build area overlaps protected zone: ${area.protectedConflict.reason}`,
          };
        }
        if (!canReuseZone && !args.clearArea && blueprint.template !== 'custom' && typeof bot?.blockAt === 'function') {
          const dims = blueprint.dimensions || { width: 1, height: 1, length: 1 };
          let existingBuiltCount = 0;
          let firstBuiltSample = null;
          for (let dx = 0; dx < dims.width; dx++) {
            for (let dz = 0; dz < dims.length; dz++) {
              for (let dy = 0; dy < dims.height; dy++) {
                const pos = origin.offset(dx, dy, dz);
                const blk = bot.blockAt(pos);
                const bName = blk ? normalizeMinecraftName(blk.name) : '';
                if (bName && isStrongArchitecturalBlock(bName)) {
                  existingBuiltCount += 1;
                  if (!firstBuiltSample) firstBuiltSample = `${bName} at (${pos.x}, ${pos.y}, ${pos.z})`;
                }
              }
            }
          }
          if (existingBuiltCount >= 8) {
            return {
              ok: false,
              errorCode: 'EXISTING_STRUCTURE_CONFLICT',
              error: `Target area already contains ${existingBuiltCount} existing built block(s) (first: ${firstBuiltSample}). Pick an unoccupied flat site via find_flat_build_site instead of building over an existing house.`,
            };
          }
        }
        if (area.hazardCount > 0) {
          if (activeSite && !activeSite.committed && sameOrigin(origin, activeSite.origin)) {
            clearUncommittedAnchor({ task, memoryManager, dimension });
          }
          return {
            ok: false,
            errorCode: 'BUILD_AREA_HAZARD',
            error: `Build area contains ${area.hazardCount} water/lava/fire hazard blocks. Choose a clear flat site.`,
            area,
          };
        }
        const saved = projects?.register(task, bot, 'blueprint', data);
        const resolvedAllowedNames = saved?.project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data)) || allowedProtectionNames;

        if (!materialCheck.hasAllMaterials && !args.allowPartial) {
          anchorPendingBuildSite({
            task,
            memoryManager,
            dimension,
            site: {
              tool: 'build_blueprint',
              template: args.template || blueprint.name,
              blueprintName: blueprint.name,
              origin,
              remainingBlocks: remainingSteps.length,
            },
          });
          return {
            ok: false,
            errorCode: 'MISSING_BUILD_MATERIALS',
            error: isCreative(bot)
              ? `Creative item access is unavailable for: ${Object.keys(materialCheck.missing).join(', ')}. Check the item names and creative inventory API.`
              : `Missing required materials to build "${blueprint.name}". Gather or craft missing items first, then resume at (${origin.x}, ${origin.y}, ${origin.z}).`,
            origin: { x: origin.x, y: origin.y, z: origin.z },
            missingMaterials: materialCheck.missing,
            requiredMaterials: materialCheck.required,
          };
        }

        const clearMode = args.clearArea === false ? 'none' : args.clearArea === true ? 'nuke' : 'terrain';
        const result = saved
          ? await runBlueprint(bot, saved.component.data, {
              config, memoryManager, logger, abortSignal,
              allowedProtectionNames: resolvedAllowedNames, clearMode, project: saved.project,
              deadlineAt: Math.max(Date.now() + 5000, batchDeadlineAt),
            })
          : await BlueprintEngine.executeBlueprint(bot, origin, blueprint, {
              config, memoryManager, logger, abortSignal,
              clearMode, ownZonePrefix,
              deadlineAt: Math.max(Date.now() + 5000, batchDeadlineAt),
            });
        result.origin ||= data.origin;
        if (saved) {
          projects.update(saved.project.id, saved.component.id, result, task);
          result.projectId = saved.project.id;
        }

        const complete = Boolean(result.complete || result.remainingBlocks === 0);
        if (complete) {
          recordBuildProgress({ task, memoryManager, dimension, complete: true });
        } else if (result.placed > 0 || result.verifiedCount > 0 || activeSite?.committed) {
          recordBuildProgress({
            task,
            memoryManager,
            dimension,
            site: {
              tool: 'build_blueprint',
              template: args.template || blueprint.name,
              blueprintName: blueprint.name,
              origin,
              placed: result.placed,
              verifiedCount: result.verifiedCount,
              remainingBlocks: result.remainingBlocks,
            },
          });
        }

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
      name: 'clear_build_area',
      category: 'building',
      timeoutMs: 180000,
      description: 'Pre-clear / nuke terrain, trees, grass, and non-protected obstacles inside the exact (width x height x length) build footprint before constructing.',
      parameters: {
        type: 'object',
        properties: {
          originX: { type: 'integer' },
          originY: { type: 'integer' },
          originZ: { type: 'integer' },
          width: { type: 'integer', minimum: 1, maximum: 64 },
          length: { type: 'integer', minimum: 1, maximum: 64 },
          height: { type: 'integer', minimum: 1, maximum: 64, default: 8 },
          mode: { type: 'string', enum: ['nuke', 'terrain'], default: 'nuke' },
        },
        required: ['originX', 'originY', 'originZ', 'width', 'length'],
        additionalProperties: false,
      },
      async execute({ originX, originY, originZ, width, length, height = 8, mode = 'nuke' }, { bot, abortSignal }) {
        const origin = new Vec3(Math.floor(originX), Math.floor(originY), Math.floor(originZ));
        const maxBatchMs = Math.min(config?.safety?.buildBatchDurationMs ?? 125000, 125000);
        const batchDeadlineAt = Date.now() + maxBatchMs;
        await ensureNearBuildOrigin(bot, origin, { config, abortSignal });
        const volume = {
          name: 'clear_footprint',
          dimensions: {
            width: Math.floor(width),
            height: Math.floor(height),
            length: Math.floor(length),
          },
          blocks: [],
        };
        const res = await BlueprintEngine.clearBuildArea(bot, origin, volume, {
          config,
          memoryManager,
          logger,
          abortSignal,
          clearMode: mode === 'terrain' ? 'terrain' : 'nuke',
        });
        return {
          ...res,
          origin: { x: origin.x, y: origin.y, z: origin.z },
          dimensions: volume.dimensions,
        };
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
          radius: { type: 'integer', minimum: 6, maximum: 96, default: 48 },
          allowTerraforming: { type: 'boolean', default: false },
          saveAsBase: {
            type: 'boolean',
            default: true,
            description: 'Save the chosen flat site in memory as "fit_base" and "base" so return_to_base brings the bot back here.',
          },
        },
        additionalProperties: false,
      },
      async execute(args, { bot, task, abortSignal }) {
        const dimension = bot.game?.dimension || 'overworld';
        const activeSite = isRelocationRequested(task?.instruction) ? null : getActiveBuildSite({ task, memoryManager, dimension });
        if (activeSite && (activeSite.remainingBlocks === undefined || activeSite.remainingBlocks > 0) && activeSite.origin) {
          return {
            ok: true,
            resumedActiveBuild: true,
            bestSite: {
              originX: activeSite.origin.x,
              originY: activeSite.origin.y,
              originZ: activeSite.origin.z,
              flatEnoughDirect: true,
              note: `Unfinished "${activeSite.blueprintName}" (${activeSite.remainingBlocks ?? 'unknown'} blocks left) is already anchored here; resume at this exact origin instead of relocating.`,
            },
            ...(activeSite.planId ? { planId: activeSite.planId } : {}),
          };
        }

        let siteWidth = args.width || 10;
        let siteLength = args.length || 10;
        let siteHeight = args.height || 8;
        if (args.filename) {
          const loaded = await loadSchematic(args.filename, bot.version || '1.21.11');
          siteWidth = loaded.dimensions.width;
          siteLength = loaded.dimensions.length;
          siteHeight = loaded.dimensions.height;
        }
        const playerPos = bot.entity.position.floored();
        const report = await findBuildSites(bot, {
          width: siteWidth, length: siteLength, height: siteHeight,
          centerX: args.centerX ?? playerPos.x,
          centerY: args.centerY ?? playerPos.y,
          centerZ: args.centerZ ?? playerPos.z,
          radius: args.radius || 48, memoryManager, abortSignal,
        });
        if (!report.ok) return report;
        const eligible = args.allowTerraforming ? report.sites
          : report.sites.filter(site => !site.requiresTerraforming);
        if (!eligible.length) return {
          ok: false, errorCode: 'NO_FLAT_SITE_FOUND',
          error: 'No fully loaded, naturally level site found. Scout farther or explicitly allow terraforming.',
          dimensions: { width: siteWidth, height: siteHeight, length: siteLength },
          survey: report.survey, alternatives: report.sites.slice(0, 3),
        };
        const top = eligible.slice(0, 3);
        const best = top[0];
        if (task) {
          task.progress ||= {};
          task.progress.selectedBuildSite = { ...best, width: siteWidth,
            length: siteLength, height: siteHeight, dimension };
          if (task.id && task.status) memoryManager?.saveTask?.(task);
        }
        let savedBaseLocation = null;
        if (memoryManager && args.saveAsBase !== false) {
          const notes = 'Chosen flat ' + siteWidth + 'x' + siteLength
            + ' build/base site (airBelow=' + best.airBelowCount
            + ', bumps=' + best.terrainBumpBlocks + ')';
          memoryManager.saveLocation({ name: 'fit_base', category: 'base', dimension,
            x: best.originX, y: best.originY, z: best.originZ, notes });
          savedBaseLocation = memoryManager.saveLocation({ name: 'base', category: 'base', dimension,
            x: best.originX, y: best.originY, z: best.originZ, notes });
        }
        return { ok: true, dimensions: { width: siteWidth, height: siteHeight, length: siteLength },
          bestSite: best, survey: report.survey, savedBaseLocation, alternatives: top.slice(1) };

      },
    },
  ];
}

module.exports = {
  createBuildingTools,
};
