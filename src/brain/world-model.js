'use strict';

const { shouldResumePersistedBuild } = require('../planning/build-site-anchor');

function buildWorldModel({ stateSnapshot = null, memoryContext = null, task = null, usage = null } = {}) {
  const dimension = stateSnapshot?.dimension || memoryContext?.baseLocation?.dimension || 'overworld';
  const remembered = memoryContext || {};
  const sameDimension = (entry) => !entry?.dimension || entry.dimension === dimension;
  const candidate = task?.progress?.activeBuildSite || remembered.activeBuildSite;
  const activeBuild = candidate && sameDimension(candidate) && (!task || shouldResumePersistedBuild(task, candidate)) ? candidate : null;
  const plan = Array.isArray(task?.plan) ? task.plan : [];
  const done = plan.filter(step => step.status === 'done').length;
  const unresolved = plan.filter(step => !['done', 'skipped'].includes(step.status));
  const current = plan[task?.currentStep];
  const next = current?.milestone && current.status === 'in_progress' ? current : unresolved[0];
  const lastEvidence = (task?.progress?.evidence || []).at(-1) || null;
  const noProgressCycles = task?.progress?.noProgressCycles || 0;
  const percent = plan.length > 0 ? Math.round((done / plan.length) * 100) : (activeBuild?.remainingBlocks === 0 ? 100 : 0);
  const decision = Number(stateSnapshot?.health) > 0 && Number(stateSnapshot.health) <= 6
    ? { action: 'survive', reason: 'Health is critical' }
    : next?.status === 'partial'
      ? { action: 'resume_step', reason: next.title }
      : activeBuild && unresolved.length
        ? { action: 'continue_build', reason: 'Saved build site and unfinished steps' }
        : unresolved.length
          ? { action: 'run_next_step', reason: next.title }
          : lastEvidence?.outcome === 'failed'
            ? { action: 'diagnose_failure', reason: lastEvidence.detail || lastEvidence.tool }
            : { action: 'verify_goal', reason: 'No unfinished checklist step' };
  const nowMs = Date.now();
  return {
    observedAt: new Date().toISOString(),
    dimension,
    position: stateSnapshot?.position || null,
    health: stateSnapshot?.health ?? null,
    food: stateSnapshot?.food ?? null,
    activeBuild,
    noProgressCycles,
    providerCooldowns: usage?.cooldowns || null,
    knownLocations: (remembered.locations || []).filter(sameDimension).slice(0, 5).map(({ name, category, x, y, z, updated_at }) => ({
      name,
      category,
      x,
      y,
      z,
      observedAt: updated_at || null,
      ageSec: updated_at ? Math.max(0, Math.round((nowMs - Date.parse(updated_at)) / 1000)) : null,
    })),
    knownChests: (remembered.chests || []).filter(sameDimension).slice(0, 4).map(({ label, x, y, z, last_inspected_at }) => ({ label, x, y, z, observedAt: last_inspected_at || null })),
    checklist: { done, total: plan.length, next: next?.title || null },
    checklistPercent: percent,
    decision,
    evidence: (task?.progress?.evidence || []).slice(-3),
  };
}

module.exports = { buildWorldModel };
