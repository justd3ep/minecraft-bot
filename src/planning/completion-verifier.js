'use strict';

const { getStructureCompletionIssue, getTaskStructureObjective, isUndoBuildObjective } = require('../ai/objective');
const { VoyagerCritic } = require('../memory/voyager-learner');

/**
 * Authoritative completion verifier shared across TaskExecutor and VoyagerLearner.
 * Prevents LLM narration or tool-reported counts from declaring unverified gameplay success.
 */
function verifyTaskCompletion(task, { strictQuantity = true } = {}) {
  const plan = Array.isArray(task?.plan) ? task.plan : [];
  const unresolvedStep = plan.find(
    (step) => step.status === 'partial' || (step.tool && step.status === 'pending')
  );
  if (unresolvedStep) {
    return {
      ok: false,
      verified: false,
      errorCode: 'CHECKLIST_INCOMPLETE',
      retrySuggested: true,
      critique: `Checklist step "${unresolvedStep.title}" is still ${unresolvedStep.status}. Complete or verify it before finishing.`,
    };
  }

  if (isUndoBuildObjective(task?.instruction)) {
    const rollback = [...(task?._toolHistory || [])].reverse()
      .find(entry => entry.name === 'rollback_structure_edits' && entry.args?.previewOnly !== true);
    if (!rollback?.ok || rollback.summary?.failedCount !== 0 ||
        rollback.summary?.restoredCount !== rollback.summary?.totalChanges ||
        !(rollback.summary?.totalChanges > 0)) {
      return {
        ok: false,
        verified: false,
        errorCode: 'ROLLBACK_UNVERIFIED',
        retrySuggested: false,
        critique: 'Undo is not complete. Preview alone is insufficient; the latest rollback must restore every recorded change.',
      };
    }
  }

  const structureIssue = getStructureCompletionIssue(task);
  if (structureIssue) {
    return {
      ok: false,
      verified: false,
      errorCode: 'NO_PROGRESS',
      retrySuggested: false,
      critique: structureIssue,
    };
  }

  const criticVerdict = new VoyagerCritic().evaluate(task, { strictQuantity });
  if (!criticVerdict.success) {
    return {
      ok: false,
      verified: false,
      errorCode: criticVerdict.partialDeficit ? 'QUANTITY_UNVERIFIED' : 'VERIFICATION_FAILED',
      retrySuggested: Boolean(criticVerdict.partialDeficit),
      critique: criticVerdict.critique || 'Task completion evidence failed strict verification.',
      remainingCount: criticVerdict.remainingCount ?? null,
      criticVerdict,
    };
  }

  // Additional post-condition check for combat objectives when no build/quantity failure caught them
  const goalSpec = criticVerdict.goalSpec;
  if (goalSpec?.kind === 'combat' && task?._toolHistory) {
    const combatTools = task._toolHistory.filter((t) =>
      ['attack_entity', 'hunt_food'].includes(t.name) && t.ok
    );
    const hasKillEvidence = combatTools.some((t) =>
      t.summary?.outcome === 'killed' ||
      (t.summary?.hunted && Number(t.summary.hunted) > 0) ||
      Boolean(t.summary?.target)
    );
    if (!hasKillEvidence && Object.keys(criticVerdict.deltas || {}).length === 0) {
      return {
        ok: false,
        verified: false,
        errorCode: 'VERIFICATION_FAILED',
        retrySuggested: true,
        critique: 'Combat objective lacks confirmed target engagement or kill/drop evidence.',
        criticVerdict,
      };
    }
  }

  // Ensure structure tasks have clear verified structure objective evidence
  const structureObj = getTaskStructureObjective(task);
  if (structureObj && !criticVerdict.verifiedSteps?.length && !task?.progress?.buildVerification && !task?.progress?.structureVerification?.isIntact && !task?.progress?.additionVerification?.complete) {
    return {
      ok: false,
      verified: false,
      errorCode: 'NO_PROGRESS',
      retrySuggested: false,
      critique: 'Structure task has no verified construction/repair evidence.',
      criticVerdict,
    };
  }

  return {
    ok: true,
    verified: true,
    errorCode: null,
    retrySuggested: false,
    critique: criticVerdict.critique || '',
    criticVerdict,
  };
}

module.exports = {
  verifyTaskCompletion,
};
