'use strict';

const fs = require('fs/promises');
const crypto = require('crypto');
const path = require('path');
const { Vec3 } = require('vec3');
const { LIBRARY, loadSchematic, matchesBlock, AIR } = require('../builder/schematic-library');
const { validateArchitecture } = require('../builder/architecture-validator');
const { BlueprintEngine, isReplaceableGroundCover, isNaturalSiteObstacle, isFixtureAliasMatch } = require('../planning/blueprint-engine');
const { summarizeInventory } = require('./inventory');
const { isCreative } = require('../bot/creative');
const { summarizeToolMaterials } = require('../utils/game-mode');
const { projectsFor } = require('../memory/build-projects');
const { clearCreativeTargets } = require('../planning/creative-clear');
const { runComponent } = require('../planning/project-runner');
const { ownedZone } = require('../memory/project-state');
const { checkBlockBreakPermission, isNaturalTerrainBlock } = require('../utils/safety');
const {
  sameOrigin,
  getActiveBuildSite,
  anchorPendingBuildSite,
  recordBuildProgress,
  clearUncommittedAnchor,
  ensureNearBuildOrigin,
} = require('../planning/build-site-anchor');

function getNbtFlags(blueprint) {
  const compat = blueprint?.compatibility;
  const unsupported = blueprint?.unsupported || [];
  const legacyBoth = unsupported.includes('entity or block-entity data');
  const hasEntities = Boolean(compat?.hasEntities ?? (unsupported.includes('entity data') || legacyBoth));
  const hasBlockEntities = Boolean(compat?.hasBlockEntities ?? (unsupported.includes('block-entity data') || legacyBoth));
  return { hasEntities, hasBlockEntities };
}

function inspectPlan(bot, plan, memoryManager, config = null) {
  const missing = [];
  const conflicts = [];
  const terrainConflicts = [];
  const ignoreProperties = plan.mode === 'survival_best_effort';
  const creativeAutoClear = plan.mode === 'creative' && isCreative(bot);
    const mismatches = [];
  const ownZonePrefix = `build_${plan.blueprint.name}_${plan.origin.x}_${plan.origin.y}_${plan.origin.z}`.toLowerCase();
  for (const cell of [...plan.blueprint.blocks, ...plan.blueprint.air]) {
    const pos = plan.origin.offset(cell.dx, cell.dy, cell.dz);
    const actual = bot.blockAt(pos);
    if (!actual) { conflicts.push({ ...pos, reason: 'Unloaded' }); continue; }
    if (actual.name === cell.block && !matchesBlock(actual, cell)) {
      mismatches.push({ x: pos.x, y: pos.y, z: pos.z, block: cell.block, reason: 'Different block state', cell });
      continue;
    }
    if (isFixtureAliasMatch(actual.name, cell.block)) {
      mismatches.push({ x: pos.x, y: pos.y, z: pos.z, block: cell.block, reason: 'Partial fixture pot/cauldron state', cell });
      continue;
    }
    if (matchesBlock(actual, cell) || (AIR.has(cell.block) && (AIR.has(actual.name) || isReplaceableGroundCover(actual)))) continue;
    const protection = memoryManager?.isProtectedPosition(pos);
    if (protection?.protected && !String(protection.reason || '').toLowerCase().startsWith(ownZonePrefix)) {
      conflicts.push({ ...pos, reason: 'Protected' });
      continue;
    }
    if (!AIR.has(actual.name) && !isReplaceableGroundCover(actual)) {
      if (creativeAutoClear && isNaturalTerrainBlock(actual.name) && checkBlockBreakPermission(bot, actual, config, memoryManager).allowed) {
        terrainConflicts.push(pos);
        if (!cell.skipPlacement) missing.push(cell);
        continue;
      }
      conflicts.push({ ...pos, actual: actual.name, reason: `Occupied by ${actual.name}, expected ${cell.block}` });
      continue;
    }
    if (cell.skipPlacement) mismatches.push({ x: pos.x, y: pos.y, z: pos.z, block: cell.block, reason: 'Missing automatic half', cell });
    else missing.push(cell);
  }
  const area = BlueprintEngine.inspectBuildArea(bot, plan.origin, plan.blueprint, { memoryManager, ownZonePrefix });
  const materials = BlueprintEngine.checkInventoryMaterials({ blocks: missing }, summarizeInventory(bot).counts, bot);
  return { missing, conflicts, terrainConflicts, area, materials, mismatches };
}

function createSchematicTools({ config, memoryManager, logger }) {
  const projects = projectsFor(memoryManager, config);
  const plans = new Map();
  const fileHash = async filename => crypto.createHash('sha256')
    .update(await fs.readFile(path.join(LIBRARY, filename))).digest('hex');
  return [
    { name: 'list_schematics', category: 'building', requiresBot: false,
      description: 'List local schematic building plans (.schem, .nbt, .schematic, .litematic) with dimensions, compatibility, and recommended survival mode.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, context) {
        await fs.mkdir(LIBRARY, { recursive: true });
        const files = (await fs.readdir(LIBRARY)).filter((f) => /\.(?:schem|nbt|schematic|litematic)$/i.test(f));
        const summaries = [];
        const version = context?.bot?.version || '1.21.11';
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 4000;
        for (const filename of files) {
          try {
            const loaded = await loadSchematic(filename, version);
            const activeBlockCount = (loaded.blocks || []).filter((b) => !b.skipPlacement).length;
            summaries.push({
              filename,
              format: loaded.format || 'sponge_schem',
              dimensions: loaded.dimensions,
              blockCount: activeBlockCount,
              maxBuildBlocks,
              exceedsMaxBuildBlocks: activeBlockCount > maxBuildBlocks,
              compatibility: loaded.compatibility || null,
              recommendedMode: loaded.unsupported.length > 0 ? 'survival_best_effort' : 'strict',
            });
          } catch (_err) {
            summaries.push({ filename });
          }
        }
        return { ok: true, files, schematics: summaries };
      } },
    { name: 'inspect_schematic', category: 'building',
      description: 'Load a local .schem at an explicit origin. Automatically uses creative inventory/flight when in creative; previews dimensions, conflicts and material requirements. Returns an immutable planId. In survival, use survival_best_effort for directional designs.',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          originX: { type: 'integer' },
          originY: { type: 'integer' },
          originZ: { type: 'integer' },
          mode: {
            type: 'string',
            enum: ['auto', 'strict', 'survival_best_effort', 'creative'],
            default: 'auto',
            description: 'auto uses the live game mode. creative selects unlimited items, flies and verifies exact states; strict uses survival constraints; survival_best_effort permits approximate directional states.',
          },
        },
        required: ['filename', 'originX', 'originY', 'originZ'],
        additionalProperties: false,
      },
      async execute(args, { bot, task, abortSignal }) {
        const dimension = bot.game?.dimension || 'overworld';
        const activeSite = getActiveBuildSite({ task, memoryManager, dimension });
        const requestedOrigin = { x: Math.floor(args.originX), y: Math.floor(args.originY), z: Math.floor(args.originZ) };
        if (
          activeSite &&
          (activeSite.remainingBlocks === undefined || activeSite.remainingBlocks > 0) &&
          activeSite.origin &&
          !sameOrigin(requestedOrigin, activeSite.origin)
        ) {
          return {
            ok: false,
            errorCode: 'ACTIVE_BUILD_IN_PROGRESS',
            error: `Unfinished "${activeSite.blueprintName}" (${activeSite.remainingBlocks ?? 'unknown'} blocks left) is already underway at (${activeSite.origin.x}, ${activeSite.origin.y}, ${activeSite.origin.z}). Resume${activeSite.planId ? ` planId="${activeSite.planId}"` : ''} at that exact origin.`,
            activeOrigin: activeSite.origin,
            ...(activeSite.planId ? { activePlanId: activeSite.planId } : {}),
          };
        }
        const mode = !args.mode || args.mode === 'auto' ? (isCreative(bot) ? 'creative' : 'strict') : args.mode;
        if (mode === 'creative' && !isCreative(bot)) {
          return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'Creative schematic mode requires creative game mode.' };
        }
        const blueprint = await loadSchematic(args.filename, bot.version);
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 4000;
        const activeBlockCount = (blueprint.blocks || []).filter((b) => !b.skipPlacement).length;
        if (activeBlockCount > maxBuildBlocks) {
          return {
            ok: false,
            errorCode: 'BLUEPRINT_TOO_LARGE',
            error: `Schematic "${args.filename}" requires ${activeBlockCount} blocks, exceeding MAX_BUILD_BLOCKS (${maxBuildBlocks}).`,
          };
        }
        const schematicHash = await fileHash(args.filename);
        const planOrigin = new Vec3(requestedOrigin.x, requestedOrigin.y, requestedOrigin.z);
        await ensureNearBuildOrigin(bot, planOrigin, { config, abortSignal });
        const plan = { blueprint, origin: planOrigin, filename: args.filename, dimension, version: bot.version, mode, schematicHash };
        const saved = projects?.register(task, bot, 'schematic', { origin: planOrigin, blueprint, mode, filename: args.filename, identity: { origin: planOrigin, blueprint } });
        const planId = saved ? `${saved.project.id}:${saved.component.id}` : crypto.randomUUID();
        if (plans.size >= 20) {
          const evictKey = [...plans.keys()].find((k) => k !== activeSite?.planId);
          if (evictKey) plans.delete(evictKey);
        }
        plans.set(planId, plan);
        memoryManager?.saveSchematicPlan?.({
          planId,
          filename: args.filename,
          schematicHash,
          origin: plan.origin,
          dimension,
          version: bot.version,
          mode,
        });
        const report = inspectPlan(bot, plan, memoryManager, config);
        if (!report.conflicts.length && !report.area.hazardCount && (!activeSite || sameOrigin(plan.origin, activeSite.origin))) {
          anchorPendingBuildSite({
            task,
            memoryManager,
            dimension,
            site: {
              tool: 'build_schematic',
              filename: args.filename,
              blueprintName: blueprint.name,
              planId,
              mode,
              version: bot.version,
              schematicHash,
              origin: plan.origin,
              remainingBlocks: report.missing.length,
            },
          });
        }
        const { hasEntities, hasBlockEntities } = getNbtFlags(blueprint);
        const footprint = Math.max(1, blueprint.dimensions.width * blueprint.dimensions.length);
        const severeAirGap = !isCreative(bot) && report.area.airBelowCount > Math.floor(footprint * 0.15);
        const strictBuildable = !blueprint.unsupported.length && !report.conflicts.length && (isCreative(bot) || report.area.airBelowCount === 0) && report.materials.hasAllMaterials;
        const survivalBestEffortBuildable = !report.conflicts.length && !severeAirGap && report.materials.hasAllMaterials;
        const creativeBuildable = isCreative(bot) && !hasEntities && !report.conflicts.length && !report.area.hazardCount && report.materials.hasAllMaterials;
        const hint = mode === 'strict' && blueprint.unsupported.length
          ? 'Re-inspect with mode="survival_best_effort" to build this multi-state schematic in survival.'
          : report.conflicts.length
            ? 'Clear conflicting blocks with edit_structure op="clear" or pick another flat site via find_flat_build_site.'
            : !isCreative(bot) && report.area.airBelowCount > 0
              ? 'Minor ground dips below origin; fill foundation or pick a flatter site via find_flat_build_site.'
              : !report.materials.hasAllMaterials
                ? (isCreative(bot)
                  ? 'Check creative item names and inventory API access; these materials are unavailable in the creative catalog.'
                  : 'Gather missing materials or try a procedural build_blueprint (wooden_house / house / shelter) matching inventory.')
                : mode === 'creative' && hasEntities
                  ? 'Schematic contains non-block entities (e.g. armor stands or item frames) that player placement cannot spawn; pass allowPartial=true to build_schematic to place all blocks without entities.'
                  : mode === 'creative' && hasBlockEntities
                    ? 'Block-entity NBT (such as container contents or custom sign text) is omitted; all blocks can still be placed normally via build_schematic.'
                    : null;
        return {
          ok: true,
          planId,
          ...(saved ? { projectId: saved.project.id } : {}),
          mode,
          dimensions: blueprint.dimensions,
          origin: plan.origin,
          unsupported: blueprint.unsupported,
          buildable: mode === 'creative' ? creativeBuildable : mode === 'survival_best_effort' ? survivalBestEffortBuildable : strictBuildable,
          creativeBuildable,
          strictBuildable,
          survivalBestEffortBuildable,
          stateIssues: report.mismatches.slice(0, 8).map(({ cell: _cell, ...rest }) => rest),
          missingCount: report.missing.length,
          conflictCount: report.conflicts.length,
          conflicts: report.conflicts.slice(0, 15),
          materials: summarizeToolMaterials(report.materials),
          area: report.area,
          compatibility: blueprint.compatibility || null,
          architecture: validateArchitecture(blueprint),
          ...(hint ? { hint } : {}),
        };
      } },
    { name: 'build_schematic', category: 'building', timeoutMs: 180000,
      description: 'Execute an inspected immutable schematic plan. Only fills missing planned blocks; never clears or replaces existing blocks. Retry the SAME planId to resume.',
      parameters: {
        type: 'object',
        properties: {
          planId: { type: 'string' },
          allowPartial: { type: 'boolean', default: false, description: 'In creative or survival_best_effort mode, place all buildable blocks when non-block entities or missing exotic items exist.' },
          clearArea: { type: 'boolean', default: false, description: 'If true, nukes all non-protected, non-hazard obstacles (e.g. dirt, trees, stones, stray blocks) inside the schematic bounds before building.' },
        },
        required: ['planId'],
        additionalProperties: false,
      },
      async execute({ planId, allowPartial = false, clearArea = false }, { bot, abortSignal, task }) {
        const dimension = bot.game?.dimension || 'overworld';
        let plan = plans.get(planId);
        const [projectId, componentId] = String(planId).split(':');
        const project = projectId ? projects?.get(projectId) : null;
        const component = project?.components.find(c => c.id === componentId && c.kind === 'schematic');
        if (!plan && component) {
          plan = {
            ...component.data,
            origin: new Vec3(component.data.origin.x, component.data.origin.y, component.data.origin.z),
            dimension: project.dimension,
            version: project.version,
          };
          plans.set(planId, plan);
        }
        const savedActive = getActiveBuildSite({ task, memoryManager, dimension });
        if (plan?.filename) {
          const expectedHash = (savedActive?.planId === planId && savedActive.schematicHash) || plan.schematicHash;
          if (expectedHash && (await fileHash(plan.filename)) !== expectedHash) {
            return { ok: false, errorCode: 'SCHEMATIC_CHANGED', error: 'The saved schematic file changed. Inspect it again before building.' };
          }
        }
        if (!plan) {
          const persistedPlan = memoryManager?.getSchematicPlan?.(planId);
          const saved = persistedPlan || (savedActive?.planId === planId ? savedActive : null);
          const expectedHash = (savedActive?.planId === planId && savedActive.schematicHash) || saved?.schematicHash;
          if (saved && saved.filename && expectedHash &&
              saved.version === bot.version && saved.dimension === dimension) {
            const blueprint = await loadSchematic(saved.filename, bot.version);
            if (await fileHash(saved.filename) !== expectedHash) {
              return { ok: false, errorCode: 'SCHEMATIC_CHANGED', error: 'The saved schematic file changed. Inspect it again before building.' };
            }
            plan = { blueprint, origin: new Vec3(saved.origin.x, saved.origin.y, saved.origin.z),
              filename: saved.filename, dimension, version: bot.version, mode: saved.mode || 'strict', schematicHash: expectedHash };
            if (plans.size >= 20) {
              const evictKey = [...plans.keys()].find((k) => k !== savedActive?.planId && k !== planId);
              if (evictKey) plans.delete(evictKey);
            }
            plans.set(planId, plan);
          }
        }
        if (!plan || plan.version !== bot.version || plan.dimension !== bot.game?.dimension) return { ok: false, errorCode: 'INVALID_BUILD_PLAN', error: 'Inspect the schematic in this world first.' };
        if (component) { component.data.allowPartial = Boolean(allowPartial); projects.save(project); }
        const activeSite = getActiveBuildSite({ task, memoryManager, dimension });
        if (activeSite && (activeSite.remainingBlocks === undefined || activeSite.remainingBlocks > 0) && activeSite.origin && !sameOrigin(plan.origin, activeSite.origin)) {
          return {
            ok: false,
            errorCode: 'ACTIVE_BUILD_IN_PROGRESS',
            error: `Unfinished "${activeSite.blueprintName}" (${activeSite.remainingBlocks ?? 'unknown'} blocks left) is already underway at (${activeSite.origin.x}, ${activeSite.origin.y}, ${activeSite.origin.z}). Resume that exact origin instead of building somewhere else.`,
            activeOrigin: activeSite.origin,
          };
        }
        const batchStartedAt = Date.now();
        // Reserve an 80s safety buffer below ToolRegistry's 180s timeout so partial batches save & return cleanly.
        const maxBatchMs = Math.min(config?.safety?.buildBatchDurationMs ?? 100000, 100000);
        const batchDeadlineAt = batchStartedAt + maxBatchMs;
        await ensureNearBuildOrigin(bot, plan.origin, { config, abortSignal });
        const isBestEffort = plan.mode === 'survival_best_effort';
        const creativePlan = plan.mode === 'creative';
        if (!component && creativePlan && !isCreative(bot)) {
          return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'Creative schematic mode requires creative game mode.' };
        }
        if (component && creativePlan !== isCreative(bot)) {
          const { hasEntities } = getNbtFlags(plan.blueprint);
          if (hasEntities && !allowPartial) return { ok: false, errorCode: 'SCHEMATIC_PREFLIGHT_FAILED', error: 'Saved schematic contains non-block entities; player placement cannot reproduce them. The original design was retained.' };
          // Execution capabilities follow the live player; the saved design and
          // plan ID do not need re-importing or a second, conflicting project.
          const result = await runComponent(bot, { ...component, data: { ...component.data, allowPartial } }, {
            config, memoryManager, logger, abortSignal, project, clearMode: clearArea ? 'nuke' : 'none',
            allowedProtectionNames: project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data)),
          });
          projects.update(project.id, component.id, result, task);
          return { ...result, planId, projectId: project.id, mode: isCreative(bot) ? 'creative' : 'strict', pendingComponents: projects.get(project.id).components.filter(c => !c.complete && !c.supersededBy).length };
        }
        let report = inspectPlan(bot, plan, memoryManager, config);
        const ownZonePrefix = `build_${plan.blueprint.name}_${plan.origin.x}_${plan.origin.y}_${plan.origin.z}`.toLowerCase();
        const hasNaturalConflict = report.conflicts.some((c) => c.actual && isNaturalSiteObstacle({ name: c.actual, boundingBox: 'block' }));
        if (clearArea === true || hasNaturalConflict) {
          const clearDeadlineAt = Math.min(batchDeadlineAt - 20000, Date.now() + 35000);
          if (clearDeadlineAt > Date.now()) {
            const cleared = await BlueprintEngine.clearBuildArea(bot, plan.origin, plan.blueprint, {
              config,
              memoryManager,
              logger,
              abortSignal,
              ownZonePrefix,
              clearMode: clearArea === true ? 'nuke' : 'terrain',
              deadlineAt: clearDeadlineAt,
            });
            if (cleared.clearedCount > 0) {
              report = inspectPlan(bot, plan, memoryManager, config);
            }
          }
        }
        const { hasEntities, hasBlockEntities } = getNbtFlags(plan.blueprint);
        const footprint = Math.max(1, plan.blueprint.dimensions.width * plan.blueprint.dimensions.length);
        const severeAirGap = !isCreative(bot) && (report.area.airBelowCount > Math.floor(footprint * 0.15) || report.area.solidGroundCount === 0);
        const missingMaterialsNow = !report.materials.hasAllMaterials && !(isBestEffort && allowPartial);
        const blocksOnEntities = creativePlan && hasEntities && !allowPartial;
        if (
          (!isBestEffort && !creativePlan && plan.blueprint.unsupported.length) ||
          blocksOnEntities ||
          report.conflicts.length ||
          severeAirGap ||
          report.area.hazardCount ||
          missingMaterialsNow
        ) {
          const failureReasons = [];
          if (blocksOnEntities) {
            failureReasons.push('non-block entity data cannot be spawned by player placement (pass allowPartial=true to place all blocks without entities)');
          }
          if (!isBestEffort && !creativePlan && plan.blueprint.unsupported.length) {
            failureReasons.push('design uses directional/state blocks (re-inspect with mode="survival_best_effort")');
          }
          if (report.conflicts.length) {
            failureReasons.push(`${report.conflicts.length} site conflict(s): ${report.conflicts.slice(0, 3).map((c) => `(${c.x},${c.y},${c.z}) ${c.reason}`).join('; ')}`);
          }
          if (severeAirGap) {
            failureReasons.push(`${report.area.airBelowCount} air/unloaded foundation gap(s) below origin`);
          }
          if (report.area.hazardCount) {
            failureReasons.push(`${report.area.hazardCount} water/lava/fire hazard(s)`);
          }
          if (missingMaterialsNow) {
            failureReasons.push(`missing materials: ${JSON.stringify(report.materials.missing)}`);
          }
          if ((report.conflicts.length || severeAirGap || report.area.hazardCount) && !missingMaterialsNow) {
            clearUncommittedAnchor({ task, memoryManager, dimension });
          } else if (missingMaterialsNow) {
            anchorPendingBuildSite({
              task,
              memoryManager,
              dimension,
              site: {
                tool: 'build_schematic',
                filename: plan.filename || null,
                blueprintName: plan.blueprint.name,
                planId,
                mode: plan.mode,
                version: plan.version,
                schematicHash: plan.schematicHash,
                origin: plan.origin,
                remainingBlocks: report.missing.length,
              },
            });
          }
          return {
            ok: false,
            errorCode: 'SCHEMATIC_PREFLIGHT_FAILED',
            error: `No changes made: ${failureReasons.join(' | ')}.`,
            mode: plan.mode,
            unsupported: plan.blueprint.unsupported,
            conflictCount: report.conflicts.length,
            conflicts: report.conflicts.slice(0, 15),
            materials: summarizeToolMaterials(report.materials),
            area: report.area,
          };
        }
        if (report.terrainConflicts?.length > 0 && creativePlan) {
          const sweep = await clearCreativeTargets(bot, report.terrainConflicts, {
            config,
            memoryManager,
            logger,
            abortSignal,
            maxBlocks: config?.safety?.projectBatchPlacements || 512,
            durationMs: config?.safety?.creativeClearBatchDurationMs || 120000,
          });
          if (!sweep.complete) {
            if (sweep.status === 'in_progress') {
              const outcome = {
                ok: true,
                complete: false,
                status: 'in_progress',
                pauseReason: 'BATCH_LIMIT',
                clearedCount: sweep.clearedCount,
                placed: 0,
                verifiedCount: 0,
                mode: plan.mode,
                planId,
                remainingBlocks: report.missing.length,
              };
              if (component) { projects.update(project.id, component.id, outcome, task); outcome.projectId = project.id; }
              return outcome;
            }
            return {
              ok: false,
              errorCode: sweep.errorCode || 'SCHEMATIC_PREFLIGHT_FAILED',
              error: sweep.failedSample?.[0] ? `Schematic terrain clearing blocked at (${sweep.failedSample[0].x},${sweep.failedSample[0].y},${sweep.failedSample[0].z}): ${sweep.failedSample[0].reason}` : sweep.error || 'Could not clear natural terrain obstructions.',
              mode: plan.mode,
              planId,
            };
          }
        }
        let targetBlocks = report.missing;
        if (isBestEffort && allowPartial && !report.materials.hasAllMaterials) {
          const inv = summarizeInventory(bot).counts;
          targetBlocks = report.missing.filter((step) => {
            const key = step.item || step.block;
            const needed = step.itemCount || 1;
            if ((inv[key] || 0) < needed) return false;
            inv[key] -= needed;
            return true;
          });
        }
        const execDeadlineAt = Math.max(Date.now() + 250, batchDeadlineAt - Math.min(8000, Math.floor(maxBatchMs * 0.1)));
        const result = await BlueprintEngine.executeBlueprint(
          bot,
          plan.origin,
          { ...plan.blueprint, blocks: targetBlocks },
          { config, memoryManager, logger, abortSignal, survivalBestEffort: isBestEffort, deadlineAt: execDeadlineAt }
        );
        let after = inspectPlan(bot, plan, memoryManager, config);
        let correctedStates = 0;
        if (
          after.mismatches.length > 0 &&
          typeof bot.dig === 'function' &&
          result.errorCode !== 'CANCELLED' &&
          Date.now() + 2000 < batchDeadlineAt
        ) {
          plan.attemptedStateFixes ||= new Set();
          const correction = await BlueprintEngine.correctMismatchedStates(bot, plan.origin, after.mismatches, {
            config,
            memoryManager,
            logger,
            abortSignal,
            deadlineAt: batchDeadlineAt,
            survivalBestEffort: isBestEffort,
            skipKeys: plan.attemptedStateFixes,
          });
          correctedStates = correction.correctedCount || 0;
          if (correctedStates > 0) {
            after = inspectPlan(bot, plan, memoryManager, config);
          }
        }
        const remaining = after.missing.length + after.mismatches.length;
        const partialOk = remaining > 0 && (result.placed > 0 || correctedStates > 0) && !after.conflicts.length &&
          (result.status === 'in_progress' || ((isBestEffort || creativePlan) && allowPartial && result.errorCode !== 'CANCELLED'));
        const finished = result.ok && !remaining && !after.conflicts.length;
        if (finished) {
          recordBuildProgress({ task, memoryManager, dimension, complete: true });
          memoryManager?.deleteSchematicPlan?.(planId);
        } else if (result.placed > 0 || result.alreadyCorrect > 0 || correctedStates > 0 || activeSite?.committed) {
          recordBuildProgress({
            task,
            memoryManager,
            dimension,
            site: {
              tool: 'build_schematic',
              filename: plan.filename || null,
              blueprintName: plan.blueprint.name,
              planId,
              mode: plan.mode,
              version: plan.version,
              schematicHash: plan.schematicHash,
              origin: plan.origin,
              placed: result.placed,
              alreadyCorrect: result.alreadyCorrect,
              remainingBlocks: remaining,
            },
          });
        }
        const outcome = {
          ...result,
          ok: finished || partialOk,
          complete: finished,
          status: finished ? 'complete' : result.status === 'in_progress' && result.placed > 0 ? 'in_progress' : 'paused',
          partial: !finished && (result.placed > 0 || correctedStates > 0),
          correctedStates,
          stateIssueCount: after.mismatches.length,
          stateIssues: after.mismatches.slice(0, 8).map(({ cell: _cell, ...rest }) => rest),
          ...(!finished && !partialOk && !result.errorCode ? { errorCode: 'BUILD_INCOMPLETE', error: 'Check remaining materials, conflicts and block states before resuming.' } : {}),
          mode: plan.mode,
          planId,
          remainingBlocks: remaining,
          conflictCount: after.conflicts.length,
          missingMaterials: after.materials.missing,
          ...((hasEntities || hasBlockEntities) ? {
            omittedNbtWarning: hasEntities
              ? 'Entities and block-entity NBT (e.g. container contents/sign text) were omitted during player placement.'
              : 'Block-entity NBT (e.g. container contents/sign text) was omitted; blocks themselves were placed normally.',
          } : {}),
        };
        if (component) {
          projects.update(project.id, component.id, outcome, task);
          outcome.projectId = project.id;
        }
        return outcome;
      } },
  ];
}

module.exports = { createSchematicTools, inspectPlan };
