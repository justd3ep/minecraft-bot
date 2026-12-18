'use strict';

function isCompletionStatement(instruction) {
  const text = String(instruction || '').trim();
  if (/^(?:please\s+)?(?:make|build|construct|check|inspect|verify|ensure|finish|complete|repair|fix|resume|continue|can\s+you|could\s+you)\b/i.test(text)) return false;
  return /^[^?!.]{1,100}\b(?:is|was|has\s+been|already)\s+(?:already\s+)?(?:done|finished|complete|completed|built)\s*[.!]*$/i.test(text);
}

function isUndoExplanation(text) {
  return /\b(?:how to|how do i|how can i|explain how to|tell me how to)\b.*\b(?:undo|rollback|revert|roll\s+back)\b/i.test(text);
}

function isUndoBuildObjective(instruction) {
  const text = String(instruction || '').trim();
  if (/^(what|where|why|how|list|show|tell|explain)\b/i.test(text)) return false;
  if (isUndoExplanation(text)) return false;
  if (!/\b(undo|rollback|revert|roll\s+back)\b/i.test(text)) return false;
  return /\b(build|construction|house|home|structure|schematic|blueprint|wall|roof|floor|edit|changes?|work|last|previous|that|this|it)\b/i.test(text) ||
    /^(?:please\s+)?(?:undo|rollback|revert|roll\s+back)[.!?]?$/i.test(text);
}

function getStructureObjective(instruction) {
  const text = String(instruction || '').trim();
  if (isCompletionStatement(text)) return null;
  if (isUndoExplanation(text)) return null;
  if (isUndoBuildObjective(text)) return null;
  // A leading inspection/question clause does not cancel a later action:
  // "check the house and start fixing this" is a repair request.
  const actionClause = text.split(/\b(?:and|then)\b|[.;]/i).slice(1)
    .some(clause => /^\s*(?:please\s+)?(?:(?:start|begin|resume|continue|restart)\s+)?(?:fix|repair|patch|finish|restore|build|construct|rebuild|add|make|install|extend|expand|upgrade|put|place)/i.test(clause));
  if (/^(what|where|why|how|list|show|tell)\b/i.test(text) && !actionClause) return null;
  const wholeTarget = /\b(house|home|building|structure|shelter|cottage|bridge|tower|castle|schematics?)\b/i;
  const addonTarget = /\b(roofs?|walls?|floors?|stairs?|staircase|storeys?|stories|ceiling|balcony|doors?|windows?|porch|ladder|rooms?|wings?|extensions?)\b/i;
  const structureTarget = wholeTarget.test(text) || addonTarget.test(text);
  const repairVerb = /\b(complete|completing|fix(?:es|ed|ing)?|repair(?:s|ed|ing)?|patch(?:es|ed|ing)?|finish(?:es|ed|ing)?|restor(?:e[sd]?|ing)|remodel(?:s|ed|ing)?)\b/i;
  if (repairVerb.test(text) && (structureTarget || /\b(?:fix(?:ing)?|repair(?:ing)?|patch(?:ing)?|restor(?:e|ing))\s+(this|that|it)\b/i.test(text))) return 'repair';
  if (/^(check|inspect|scan)\b/i.test(text) && !actionClause) return null;
  const modifyOnlyVerb = /\b(add(?:ing)?|install(?:ing)?|extend(?:ing)?|expand(?:ing)?|upgrad(?:e|ing)|put(?:ting)?|plac(?:e|ing))\b/i;
  const makingAddon = /\bmak(?:e|ing)\b/i.test(text) &&
    (addonTarget.test(text) || /\b(?:another|extra|second|third|upper|upstairs|on\s+(?:this|the))\b/i.test(text));
  if (structureTarget && (modifyOnlyVerb.test(text) || makingAddon)) return 'modify';
  if (/\b(build(?:ing)?|construct(?:ing|ion)?|rebuild(?:ing)?)\b/i.test(text) ||
      (/\bmak(?:e|ing)\b/i.test(text) && wholeTarget.test(text)) ||
      /\b(resume|continue|restart|start)\b.*\b(house|home|shelter|cottage|structure|bridge|tower|castle|schematics?)\b/i.test(text)) return 'build';
  return null;
}

function isBuildObjective(instruction) {
  return getStructureObjective(instruction) === 'build';
}

function getTaskStructureObjective(task) {
  return getStructureObjective(task?.instruction) || task?.progress?.inferredConstruction || null;
}

function isGameplayObjective(instruction) {
  const text = String(instruction || '').trim();
  if (isCompletionStatement(text)) return false;
  if (isUndoExplanation(text)) return false;
  if (isUndoBuildObjective(text)) return true;
  if (getStructureObjective(text)) return true;
  if (/^(what|where|why|how|list|show|tell|describe|explain)\b/i.test(text)) return false;
  return /\b(fix(?:ing)?|repair(?:ing)?|patch|restore|finish|build(?:ing)?|construct|collect|gather|mine|mining|craft|smelt|add|make|create|install|extend|expand|upgrade|put|place|decorate|assemble|remove|schematics?|kill(?:ing)?|slay(?:ing)?|beat(?:ing)?|defeat(?:ing)?|hunt(?:ing)?|equip(?:ping)?|sleep(?:ing)?|trad(?:e|ing)|explor(?:e|ing)|get\s+back\s+to)\b/i.test(text);
}

function getStructureCompletionIssue(task) {
  if (task?.progress?.projectWorldVerification?.complete === false) return task.progress.projectWorldVerification.issue || 'The live project targets have not been verified.';
  if (task?.progress?.projectPendingComponents > 0) return 'The saved project still has unfinished components. Continue the same project and coordinates; do not start a new building.';
  if (Object.values(task?.progress?.clearAreaPlans || {}).some(plan => !plan.complete)) return 'Requested clearing is incomplete. Resume the same clear_area planId until every requested cell is verified clear, or report its exact blocker.';
  const objective = getTaskStructureObjective(task);
  if (objective === 'repair' && !task.progress?.structureVerification?.isIntact) return 'Repair has not been verified by an intact structure scan after the latest edits.';
  if (objective === 'repair' && !task.progress?.constructionChanged &&
      task.progress?.structureVerification?.method !== 'exact_schematic') {
    return 'No repair changes were verified. An intact scan alone does not prove the requested repair was performed.';
  }
  if (objective === 'build' && !task.progress?.buildVerification) return 'Build has not been verified.';
  if (objective === 'modify') {
    const required = getRequestedAdditions(task.instruction);
    const verification = task.progress?.additionVerification;
    if (!verification?.complete || required.some(feature => !verification.features?.[feature])) {
      return `Requested structure additions have not been verified: ${required.join(', ') || 'new blocks'}. An intact existing house is not proof that additions were made.`;
    }
  }
  return null;
}

function getRequestedAdditions(instruction) {
  // Location/context is not a requested component: "add a statue on the
  // upper floor" must not require building another floor as well.
  const text = String(instruction || '').split(/[,;]|\b(?:and|then)\b/i)
    .map(clause => clause.replace(/\b(?:on|inside|near|above|below|to|in|next to)\b.*$/i, '')).join(' ');
  const features = [];
  if (/\b(stairs?|staircase)\b/i.test(text)) features.push('stairs');
  if (/\b(floors?|storeys?|stories)\b/i.test(text)) features.push('floor');
  return features;
}

function isVerifiedBlueprint(result) {
  return result?.ok === true && Number.isInteger(result.totalPlanned) && result.totalPlanned > 0 &&
    result.verifiedCount === result.totalPlanned && result.failedCount === 0;
}

function isVerifiedSchematic(result) {
  return result?.ok === true && result.remainingBlocks === 0 && (result.conflictCount || 0) === 0;
}

module.exports = {
  isCompletionStatement,
  isUndoBuildObjective,
  getStructureObjective,
  getTaskStructureObjective,
  getStructureCompletionIssue,
  getRequestedAdditions,
  isGameplayObjective,
  isBuildObjective,
  isVerifiedBlueprint,
  isVerifiedSchematic,
};
