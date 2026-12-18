'use strict';

/**
 * Central game-mode policy.
 *
 * Survival and Creative are different games for planning purposes:
 *  - Survival: materials must be gathered/crafted, and health/death matter.
 *  - Creative: materials are unlimited, flight is available, and resource gain
 *    is not evidence of progress.
 *
 * Keep mode interpretation in one place so blueprint/structure checks, rewards,
 * and learned lessons agree with each other.
 */

const MODES = ['survival', 'creative', 'adventure', 'spectator'];

function normalizeGameMode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return MODES[value] || 'survival';
  }
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return 'survival';
  if (MODES.includes(raw)) return raw;
  if (/^[0-3]$/.test(raw)) return MODES[Number(raw)] || 'survival';
  if (raw === 'c' || raw === 'creative mode') return 'creative';
  if (raw === 's' || raw === 'survival mode') return 'survival';
  if (raw === 'a' || raw === 'adventure mode') return 'adventure';
  if (raw === 'sp' || raw === 'spectator mode') return 'spectator';
  return 'survival';
}

function gameModeFrom(target) {
  if (target && typeof target === 'object') {
    return normalizeGameMode(target.game?.gameMode ?? target.gameMode);
  }
  return normalizeGameMode(target);
}

// Survival values preserve the pre-existing reward math exactly.
const REWARD_PROFILES = {
  survival: {
    verifiedTaskBonus: 5,
    failedTaskPenalty: -5,
    diamondUnit: 10,
    diamondCap: 25,
    progressReward: 1,
    failedActionPenalty: -2,
    healthLossPerPoint: 100,
    criticalHealthPenalty: 1000,
    deathPenalty: -10000,
  },
  creative: {
    // Building/verification is the objective; infinite resources are not.
    verifiedTaskBonus: 2,
    failedTaskPenalty: -1,
    diamondUnit: 0,
    diamondCap: 0,
    progressReward: 1,
    failedActionPenalty: -1,
    healthLossPerPoint: 20,
    criticalHealthPenalty: 100,
    deathPenalty: -500,
  },
  adventure: {
    verifiedTaskBonus: 5,
    failedTaskPenalty: -5,
    diamondUnit: 10,
    diamondCap: 25,
    progressReward: 1,
    failedActionPenalty: -2,
    healthLossPerPoint: 100,
    criticalHealthPenalty: 1000,
    deathPenalty: -10000,
  },
  spectator: {
    verifiedTaskBonus: 0,
    failedTaskPenalty: 0,
    diamondUnit: 0,
    diamondCap: 0,
    progressReward: 0,
    failedActionPenalty: 0,
    healthLossPerPoint: 0,
    criticalHealthPenalty: 0,
    deathPenalty: 0,
  },
};

function getModeProfile(target) {
  const mode = gameModeFrom(target);
  const creative = mode === 'creative';
  const spectator = mode === 'spectator';
  return {
    mode,
    creative,
    spectator,
    survival: mode === 'survival' || mode === 'adventure',
    materialsMatter: !creative && !spectator,
    unlimitedMaterials: creative,
    canFly: creative,
    healthMatters: !creative && !spectator,
    resourceGatheringUseful: !creative && !spectator,
    reward: REWARD_PROFILES[mode] || REWARD_PROFILES.survival,
  };
}

/**
 * Decide whether required materials are actually missing for the active mode.
 *
 * Creative and spectator never block on inventory counts; survival/adventure
 * report the exact shortfall.
 */
function checkMaterialPolicy({ required = {}, available = {}, target = null } = {}) {
  const profile = getModeProfile(target);
  const itemsByName = target && typeof target === 'object' ? target.registry?.itemsByName : null;
  const canGrantCreative = Boolean(target && typeof target === 'object' && target.creative?.setInventorySlot);
  const normalizedAvailable = { ...available };
  const missing = {};
  for (const [item, needed] of Object.entries(required || {})) {
    const need = Math.max(0, Number(needed) || 0);
    const held = Math.max(0, Number(available?.[item]) || 0);
    normalizedAvailable[item] = held;
    if (profile.creative) {
      const catalogKnown = itemsByName ? Boolean(itemsByName[item]) : true;
      const grantAvailable = (!itemsByName && !target?.creative) || (canGrantCreative && catalogKnown);
      if (held < need && !grantAvailable) {
        missing[item] = need - held;
      }
    } else if (profile.materialsMatter && held < need) {
      missing[item] = need - held;
    }
  }
  return {
    mode: profile.mode,
    creative: profile.creative,
    spectator: profile.spectator,
    materialsMatter: profile.materialsMatter,
    requiresGathering: profile.materialsMatter,
    hasAllMaterials: Object.keys(missing).length === 0,
    ...(profile.creative ? {
      creativeCatalogAvailable: Object.keys(missing).length === 0,
      note: Object.keys(missing).length === 0
        ? 'Creative mode: all required items are available from the creative catalog; physical inventory counts (0) are ignored.'
        : 'Creative mode: one or more item names were not found in the creative item catalog.',
    } : {}),
    required: { ...required },
    available: normalizedAvailable,
    missing,
    source: profile.creative ? 'creative_inventory' : profile.spectator ? 'spectator_unavailable' : 'survival_inventory',
  };
}

/**
 * Strip misleading physical inventory zero counts in tool-facing Creative summaries
 * while keeping full `available` maps inside low-level material policy checks.
 */
function summarizeToolMaterials(materials) {
  if (!materials || typeof materials !== 'object') return materials;
  if ((materials.creative || materials.mode === 'creative') && materials.hasAllMaterials) {
    return {
      ...materials,
      available: {},
      availableSummary: 'Creative catalog provides all required blocks automatically; physical inventory counts are ignored.',
    };
  }
  return materials;
}

function describeMaterialPolicy(target, missing = {}) {
  const profile = getModeProfile(target);
  if (profile.creative) return 'Creative mode: materials are unlimited; skip gathering and craft steps.';
  if (profile.spectator) return 'Spectator mode: block placement and gathering are unavailable.';
  const names = Object.keys(missing || {});
  return names.length > 0
    ? `Survival mode: gather missing materials first (${names.join(', ')}).`
    : 'Survival mode: required materials are available in inventory.';
}

module.exports = {
  MODES,
  normalizeGameMode,
  gameModeFrom,
  getModeProfile,
  checkMaterialPolicy,
  summarizeToolMaterials,
  describeMaterialPolicy,
  REWARD_PROFILES,
};
