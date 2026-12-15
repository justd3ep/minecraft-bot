'use strict';

const { projectsFor } = require('../memory/build-projects');
const { runComponent } = require('../planning/project-runner');
const { activeComponents, pendingComponents, ownedZone, intentScore } = require('../memory/project-state');

function createProjectTools({ config, memoryManager, logger }) {
  const projects = projectsFor(memoryManager, config);
  return [{ name: 'continue_project', category: 'building', timeoutMs: 180000,
    description: 'Continue an existing saved construction/clearing project at its ORIGINAL coordinates using its exact persisted block plans. Skips verified blocks, preserves the design, and does not survey a new site. Known batches run locally without extra model decisions. Use projectId from project memory or omit it for the active task project.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } }, additionalProperties: false },
    async execute({ projectId }, { bot, task, abortSignal }) {
      if (task?.progress) task.progress.localProjectPending = false;
      const id = projectId || task?.progress?.projectId;
      const project = projects?.get(id);
      if (!project) return { ok: false, complete: false, errorCode: 'PROJECT_NOT_FOUND', error: 'No saved project with this ID in the current server/player scope. Inspect the original structure; do not create a different house.' };
      if (project.dimension !== (bot.game?.dimension || 'overworld') || project.version !== (bot.version || 'unknown')) return { ok: false, complete: false, errorCode: 'PROJECT_WORLD_MISMATCH', error: 'Return to the original world dimension and Minecraft version before continuing.' };
      if (!Number.isFinite(intentScore(project, task?.instruction || project.instruction))) {
        const correct = projects.findResume('resume ' + (task?.instruction || project.instruction), { dimension: bot.game?.dimension, version: bot.version });
        return { ok: false, complete: false, errorCode: 'PROJECT_DESIGN_MISMATCH', error: 'The saved geometry does not match the requested structure. Resume the matching saved design instead of this mislabeled project.', suggestedProjectId: correct?.id || null };
      }
      if (task) {
        task.progress ||= {}; task.progress.projectId = id; task.progress.resumeExistingProject = true;
      }
      const component = pendingComponents(project)[0];
      if (!component) {
        if (task?.progress) task.progress.projectPendingComponents = 0;
        return { ok: true, complete: true, projectId: id, remainingBlocks: 0, knownComponentsComplete: true, hint: 'All saved components are complete. Check the original objective for any further requested components; do not create another building.' };
      }
      const allowedProtectionNames = project.components.filter(c => c.data.blueprint && c.data.origin).map(c => ownedZone(c.data));
      const result = await runComponent(bot, component, { config, memoryManager, logger, abortSignal, allowedProtectionNames });
      projects.update(id, component.id, result, task);
      const after = projects.get(id), complete = pendingComponents(after).length === 0;
      if (task) {
        task.progress ||= {}; task.progress.projectId = id;
        const advanced = result.complete || result.placed > 0 || result.placedCount > 0 || result.clearedCount > 0;
        task.progress.localProjectPending = result.ok === true && !complete && Boolean(advanced);
        if (activeComponents(after).filter(c => c.kind === 'clear').every(c => c.complete)) {
          for (const state of Object.values(task.progress.clearAreaPlans || {})) state.complete = true;
        }
        if (complete && activeComponents(after).some(c => ['blueprint', 'schematic'].includes(c.kind) || c.kind === 'edit' && c.data.placeTargets?.length)) task.progress.buildVerification = { projectId: id, method: 'saved_project_targets', components: activeComponents(after).length };
        if (task.id && task.status) memoryManager.saveTask(task);
      }
      return { ...result, complete, projectId: id, componentId: component.id,
        status: complete ? 'complete' : result.ok ? 'in_progress' : 'blocked',
        pendingComponents: pendingComponents(after).length,
        hint: complete ? 'Saved components verified. Keep the original objective/site; do not create a new house.' : result.ok ? 'Continue this same saved project locally.' : 'Resolve this saved project blocker without choosing a new site.' };
    },
  }];
}

module.exports = { createProjectTools };
