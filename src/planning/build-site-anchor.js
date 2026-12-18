'use strict';

const { getStructureObjective } = require('../ai/objective');
const { isCreative, flyTo } = require('../bot/creative');
const { travelToPosition } = require('../tools/movement');
const { explicitNew, leavingProject, resumeRequest } = require('../memory/build-projects');
const { requestedTemplates } = require('../memory/project-state');

function sameOrigin(a, b) {
  return Boolean(
    a &&
    b &&
    Math.floor(a.x) === Math.floor(b.x) &&
    Math.floor(a.y) === Math.floor(b.y) &&
    Math.floor(a.z) === Math.floor(b.z)
  );
}

function isLeaveProjectRequested(instruction) {
  return leavingProject(instruction);
}

function isRelocationRequested(instruction) {
  const text = String(instruction || '');
  if (explicitNew(text) || isLeaveProjectRequested(text)) return true;
  return /\b(new\s+(?:spot|site|location|place|plot|style|vibe)|somewhere\s+else|different\s+(?:spot|site|location|place|plot)|not\s+the\s+old\s+(?:one|build|house|project)|move\s+(?:the\s+)?build|start\s+over|from\s+scratch|abandon\s+(?:the\s+|this\s+)?build|cancel\s+(?:the\s+|this\s+)?build|reset\s+(?:the\s+)?build)\b/i.test(
    text
  );
}

function hasDistantTargetCoordinates(instruction, savedSite) {
  if (!savedSite?.origin) return false;
  const text = String(instruction || '');
  const matches = [...text.matchAll(/(?:^|[^\d-])(-?\d{1,6})\s*,\s*(-?\d{1,4})\s*,\s*(-?\d{1,6})\b|(-?\d{1,6})\s+(-?\d{2,4})\s+(-?\d{1,6})\b/g)];
  if (!matches.length) return false;
  let sawNear = false;
  let sawFar = false;
  for (const m of matches) {
    const x = Number(m[1] ?? m[4]);
    const z = Number(m[3] ?? m[6]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const dist = Math.hypot(x - savedSite.origin.x, z - savedSite.origin.z);
    if (dist <= 24) sawNear = true;
    else sawFar = true;
  }
  return sawFar && !sawNear;
}

function buildSiteMatchesRequest(instruction, savedSite) {
  const requested = requestedTemplates(instruction);
  if (!requested.length) return true;
  const template = requestedTemplates(savedSite?.template);
  const label = [savedSite?.blueprintName, savedSite?.filename, savedSite?.instruction]
    .filter(Boolean).join(' ').replace(/[_-]+/g, ' ').replace(/([a-z])(\d)/gi, '$1 $2');
  const saved = template.length ? template : requestedTemplates(label);
  return saved.length > 0 && requested.some(kind => saved.includes(kind));
}

function shouldResumePersistedBuild(task, savedSite) {
  if (!savedSite?.origin) return false;
  if (Number.isFinite(savedSite.remainingBlocks) && savedSite.remainingBlocks <= 0) return false;
  const instruction = String(task?.progress?.command || task?.instruction || '');
  if (hasDistantTargetCoordinates(instruction, savedSite)) return false;
  if (!buildSiteMatchesRequest(instruction, savedSite)) return false;
  const projectId = task?.progress?.projectId;
  if (projectId && savedSite.projectId && projectId !== savedSite.projectId) return false;
  const sameTask = Boolean(task?.id && savedSite.taskId === task.id && (!savedSite.instruction || savedSite.instruction === instruction));
  if (isRelocationRequested(instruction) && !sameTask) return false;
  const owned = Boolean(sameTask || (projectId && savedSite.projectId === projectId) ||
    (!savedSite.taskId && savedSite.instruction === instruction && task?.progress?.activeBuildSite === savedSite));
  // Historical builds become active only for their own task or a resume request.
  if (owned && (getStructureObjective(instruction) || task?.progress?.inferredConstruction)) return true;
  return resumeRequest(instruction) || ((task?.rerunAttempt || 0) > 0 && Boolean(getStructureObjective(instruction)));
}

function hydrateTaskBuildAnchor({ task = null, memoryManager = null, dimension = 'overworld' } = {}) {
  if (task && isRelocationRequested(task.progress?.command || task.instruction) &&
      !shouldResumePersistedBuild(task, task.progress?.activeBuildSite)) {
    if (task.progress) task.progress.activeBuildSite = null;
    memoryManager?.clearActiveBuildSite?.();
    return null;
  }
  if (task?.progress?.activeBuildSite) {
    const bound = task.progress.activeBuildSite;
    if ((!bound.dimension || bound.dimension === dimension) && shouldResumePersistedBuild(task, bound)) return bound;
    task.progress.activeBuildSite = null;
    // Persisted model turns/checklists may contain instructions generated from
    // this invalid anchor. Replan the current request without replaying them.
    task.progress.conversationHistory = [];
    if (task.progress.selectedBuildSite && sameOrigin(bound.origin, {
      x: task.progress.selectedBuildSite.originX, y: task.progress.selectedBuildSite.originY, z: task.progress.selectedBuildSite.originZ,
    })) delete task.progress.selectedBuildSite;
    task.plan = [];
    task.currentStep = 0;
  }
  if (!memoryManager || typeof memoryManager.getActiveBuildSite !== 'function') {
    return null;
  }
  const saved = memoryManager.getActiveBuildSite(dimension);
  if (!saved || !saved.origin) return null;
  if (task && !shouldResumePersistedBuild(task, saved)) {
    return null;
  }
  if (task) {
    task.progress ||= {};
    task.progress.activeBuildSite = saved;
  }
  return saved;
}

function getActiveBuildSite({ task = null, memoryManager = null, dimension = 'overworld' } = {}) {
  if (task) {
    return hydrateTaskBuildAnchor({ task, memoryManager, dimension });
  }
  return memoryManager?.getActiveBuildSite?.(dimension) || null;
}

function anchorPendingBuildSite({ task = null, memoryManager = null, dimension = 'overworld', site } = {}) {
  if (!site || !site.origin) return null;
  const existing = getActiveBuildSite({ task, memoryManager, dimension });
  if (existing && existing.committed && !sameOrigin(existing.origin, site.origin)) {
    return existing;
  }
  const normalized = {
    ...(existing || {}),
    ...site,
    dimension,
    taskId: task?.id || site.taskId || existing?.taskId || null,
    projectId: task?.progress?.projectId || site.projectId || existing?.projectId || null,
    instruction: task?.progress?.command || task?.instruction || site.instruction || existing?.instruction || null,
    committed: Boolean(existing?.committed || site.committed),
    origin: {
      x: Math.floor(site.origin.x),
      y: Math.floor(site.origin.y),
      z: Math.floor(site.origin.z),
    },
    updatedAt: new Date().toISOString(),
  };
  if (task) {
    task.progress ||= {};
    task.progress.activeBuildSite = normalized;
  }
  memoryManager?.setActiveBuildSite?.(normalized);
  return normalized;
}

function recordBuildProgress({ task = null, memoryManager = null, dimension = 'overworld', site = null, complete = false } = {}) {
  if (complete) {
    if (task?.progress) {
      task.progress.activeBuildSite = null;
    }
    memoryManager?.clearActiveBuildSite?.();
    return null;
  }
  if (!site || !site.origin) return null;
  const existing = task?.progress?.activeBuildSite || memoryManager?.getActiveBuildSite?.(dimension);
  const committed = Boolean(
    existing?.committed ||
    site.committed ||
    (site.placed || 0) > 0 ||
    (site.verifiedCount || 0) > 0 ||
    (site.alreadyCorrect || 0) > 0
  );
  const normalized = {
    ...(existing && sameOrigin(existing.origin, site.origin) ? existing : {}),
    ...site,
    dimension,
    taskId: task?.id || site.taskId || existing?.taskId || null,
    projectId: task?.progress?.projectId || site.projectId || existing?.projectId || null,
    instruction: task?.progress?.command || task?.instruction || site.instruction || existing?.instruction || null,
    committed,
    origin: {
      x: Math.floor(site.origin.x),
      y: Math.floor(site.origin.y),
      z: Math.floor(site.origin.z),
    },
    updatedAt: new Date().toISOString(),
  };
  if (task) {
    task.progress ||= {};
    task.progress.activeBuildSite = normalized;
  }
  memoryManager?.setActiveBuildSite?.(normalized);
  return normalized;
}

function clearUncommittedAnchor({ task = null, memoryManager = null, dimension = 'overworld' } = {}) {
  const existing = task?.progress?.activeBuildSite || memoryManager?.getActiveBuildSite?.(dimension);
  if (existing && !existing.committed) {
    if (task?.progress) {
      task.progress.activeBuildSite = null;
    }
    memoryManager?.clearActiveBuildSite?.();
    return true;
  }
  return false;
}

async function ensureNearBuildOrigin(bot, origin, { config = {}, abortSignal = null } = {}) {
  const pos = bot?.entity?.position;
  if (!pos || !origin) return;
  const dist = pos.distanceTo(origin);
  if (dist <= 28) return;
  const loaded = Boolean(bot.blockAt?.(origin));
  if (isCreative(bot)) {
    if (!loaded || dist > 32) {
      await flyTo(bot, origin.offset(0.5, 1, 0.5), {
        abortSignal,
        timeoutMs: Math.min(30000, config?.safety?.toolExecutionTimeoutMs || 25000),
        maxDistance: Math.max(dist + 16, config?.safety?.maxNavigationDistance || 250),
      });
    }
    return;
  }
  if ((!loaded || dist > 36) && typeof bot.pathfinder?.goto === 'function') {
    const res = await travelToPosition(bot, origin, {
      arriveRange: 6,
      config,
      abortSignal,
      label: `build site (${Math.floor(origin.x)}, ${Math.floor(origin.y)}, ${Math.floor(origin.z)})`,
    });
    if (res && !res.ok && res.error) {
      throw Object.assign(new Error(res.error), { code: res.errorCode || 'NAVIGATION_BLOCKED' });
    }
  }
}

function formatActiveBuildHint(site) {
  if (!site || !site.origin) return '';
  const name = site.blueprintName || site.template || site.filename || 'structure';
  const rem = Number.isFinite(site.remainingBlocks) ? `${site.remainingBlocks} block(s) remaining` : 'incomplete';
  const planNote = site.planId ? `, planId="${site.planId}"` : '';
  const originStr = `(${Math.floor(site.origin.x)}, ${Math.floor(site.origin.y)}, ${Math.floor(site.origin.z)})`;
  return [
    `ACTIVE BUILD ANCHOR (UNFINISHED — DO NOT ABANDON OR RELOCATE):`,
    `"${name}" at exact origin ${originStr} [${site.dimension || 'overworld'}] (${rem}${planNote}).`,
    `Return to ${originStr} (via return_to_base or move_to) and resume ${site.planId ? `build_schematic(planId="${site.planId}")` : `build_blueprint(originX=${Math.floor(site.origin.x)}, originY=${Math.floor(site.origin.y)}, originZ=${Math.floor(site.origin.z)})`} until remainingBlocks === 0. NEVER start a second copy at a new location.`,
  ].join(' ');
}

module.exports = {
  sameOrigin,
  isLeaveProjectRequested,
  isRelocationRequested,
  hasDistantTargetCoordinates,
  buildSiteMatchesRequest,
  shouldResumePersistedBuild,
  hydrateTaskBuildAnchor,
  getActiveBuildSite,
  anchorPendingBuildSite,
  recordBuildProgress,
  clearUncommittedAnchor,
  ensureNearBuildOrigin,
  formatActiveBuildHint,
};
