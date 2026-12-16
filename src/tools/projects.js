'use strict';

const { projectsFor, resumeRequest } = require('../memory/build-projects');
const { runComponent } = require('../planning/project-runner');
const { activeComponents, pendingComponents, ownedZone, intentScore, selectNextComponent, isFlatFloorOnlyProject } = require('../memory/project-state');
const { verifyProject, reopenChangedComponents, verificationInstruction } = require('../planning/construction-verifier');

function createProjectTools({ config, memoryManager, logger }) {
  const projects = projectsFor(memoryManager, config);
  return [{ name: 'continue_project', category: 'building', timeoutMs: 180000,
    description: 'Continue an existing saved construction/clearing project at its ORIGINAL coordinates using its exact persisted block plans. Skips verified blocks, preserves the design, and does not survey a new site. Known batches run locally without extra model decisions. Use projectId from project memory or omit it for the active task project.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } }, additionalProperties: false },
    async execute({ projectId }, { bot, task, abortSignal }) {
      if (task?.progress) task.progress.localProjectPending = false;
      const resumeIntent = [task?.instruction, task?.progress?.resumeRequest, task?.progress?.command]
        .some(text => text && resumeRequest(text));
      const id = projectId || task?.progress?.projectId;
      const project = projects?.get(id);
      if (!project) return {
        ok: false,
        complete: false,
        errorCode: 'PROJECT_NOT_FOUND',
        error: resumeIntent
          ? 'No saved project with this ID in the current server/player scope. Inspect the original structure or recover its coordinates; do not invent a new build site.'
          : 'No saved project is attached to this task. Build the requested structure with build_blueprint/build_schematic at the chosen site instead of continuing a project.',
      };
      if (project.dimension !== (bot.game?.dimension || 'overworld') || project.version !== (bot.version || 'unknown')) return { ok: false, complete: false, errorCode: 'PROJECT_WORLD_MISMATCH', error: 'Return to the original world dimension and Minecraft version before continuing.' };
      if (!Number.isFinite(intentScore(project, task?.instruction || project.instruction))) {
        const correct = resumeIntent
          ? projects.findResume('resume ' + (task?.instruction || project.instruction), { dimension: bot.game?.dimension, version: bot.version })
          : null;
        if (task?.progress) task.progress.suggestedProjectId = correct?.id || null;
        return {
          ok: false,
          complete: false,
          errorCode: 'PROJECT_DESIGN_MISMATCH',
          error: resumeIntent
            ? 'The saved geometry does not match the requested structure. Resume the matching saved design instead of this mislabeled project.'
            : 'This saved project does not match the current objective. Build the requested design at its requested site instead of continuing an unrelated project.',
          suggestedProjectId: correct?.id || null,
        };
      }
      if (task) {
        task.progress ||= {}; task.progress.projectId = id; task.progress.resumeExistingProject = true;
        task.progress.suggestedProjectId = null;
      }
      if (reopenChangedComponents(project, bot)) projects.save(project);
      const component = selectNextComponent(project, {
        activeComponentId: task?.progress?.activeComponentId,
        maxBuildBlocks: config?.safety?.maxBuildBlocks || 4000,
      });
      if (!component) {
        if (task?.progress) task.progress.projectPendingComponents = 0;
        const verification = verifyProject(project, bot, { instruction: verificationInstruction(task, project) });
        if (!verification.complete) return { ok: false, complete: false, projectId: id, errorCode: 'PROJECT_NOT_VERIFIED', error: verification.issue, verification };
        return { ok: true, complete: true, projectId: id, remainingBlocks: 0, knownComponentsComplete: true, hint: 'All saved components are complete. Check the original objective for any further requested components; do not create another building.' };
      }
      const allowedProtectionNames = project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data));
      const result = await runComponent(bot, component, { config, memoryManager, logger, abortSignal, allowedProtectionNames, project });
      projects.update(id, component.id, result, task);
      const after = projects.get(id);
      let complete = pendingComponents(after).length === 0;
      if (complete) {
        const verification = verifyProject(after, bot, { instruction: verificationInstruction(task, project) });
        if (task) task.progress.projectWorldVerification = verification;
        if (!verification.complete) {
          complete = false;
          if (task) task.progress.buildVerification = null;
          Object.assign(result, { ok: false, complete: false, errorCode: 'PROJECT_NOT_VERIFIED', error: verification.issue, remainingBlocks: verification.missingCount, verification });
        }
      }
      const flatFloorOnly = complete && isFlatFloorOnlyProject(after, task?.instruction || project.instruction);
      if (task) {
        task.progress ||= {}; task.progress.projectId = id;
        const advanced = result.complete || result.placed > 0 || result.placedCount > 0 || result.clearedCount > 0;
        task.progress.localProjectPending = result.ok === true && !complete && Boolean(advanced);
        if (activeComponents(after).filter(c => c.kind === 'clear').every(c => c.complete)) {
          for (const state of Object.values(task.progress.clearAreaPlans || {})) state.complete = true;
        }
        if (complete && !flatFloorOnly && activeComponents(after).some(c => ['blueprint', 'schematic'].includes(c.kind) || c.kind === 'edit' && c.data.placeTargets?.length)) {
          task.progress.buildVerification = { projectId: id, method: 'saved_project_targets', components: activeComponents(after).length };
        } else if (flatFloorOnly) {
          task.progress.buildVerification = null;
        }
        if (result.ok && result.complete && task._checklistManaged && Array.isArray(task.plan)) {
          const activePlanStep = task.plan.find(p => ['in_progress', 'partial'].includes(p.status));
          if (activePlanStep) activePlanStep.status = 'done';
        }
        if (task.id && task.status) memoryManager.saveTask(task);
      }
      return { ...result, complete, projectId: id, componentId: component.id,
        status: complete ? 'complete' : result.ok ? 'in_progress' : 'blocked',
        pendingComponents: pendingComponents(after).length,
        hint: flatFloorOnly
          ? 'Only a flat floor/base layer is built so far. Build the requested walls, doors, windows, and roof on top before claiming completion.'
          : complete ? 'Saved components verified. Keep the original objective/site; do not create a new house.' : result.ok ? 'Continue this same saved project locally.' : 'Resolve this saved project blocker without choosing a new site.' };
    },
  }];
}

module.exports = { createProjectTools };
