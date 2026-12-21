'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getStructureCompletionIssue, getTaskStructureObjective, isGameplayObjective, isUndoBuildObjective } = require('../ai/objective');
const { isPortableWorkflow } = require('./portable-workflow');
const { EVIDENCE_VERSION, observeProcedure, isPromotedProcedure } = require('./reusable-procedure');
const { retireUnverifiedSkills } = require('./skill-cleanup');
const { scopeFor } = require('../bot/runtime-context');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'please', 'now',
  'some', 'more', 'your', 'about', 'can', 'you', 'bot', 'just', 'get', 'then',
]);

const READ_ONLY_TOOLS = new Set([
  'get_player_status',
  'get_inventory',
  'look_around',
  'look_snapshot',
  'inspect_block',
  'inspect_blocks',
  'scan_structure',
  'find_nearest_block',
  'find_nearest_entity',
  'get_nearby_players',
  'recall_memory',
  'stop_current_task',
  'get_task_status',
  'run_checklist',
  'inspect_build_area',
  'list_build_generators',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
  'get_villager_trades',
]);

const GATHER_ALIASES = {
  diamond: ['diamond'],
  diamond_ore: ['diamond'],
  iron: ['raw_iron', 'iron_ore', 'iron_ingot'],
  iron_ore: ['raw_iron', 'iron_ore', 'iron_ingot'],
  raw_iron: ['raw_iron', 'iron_ingot'],
  gold: ['raw_gold', 'gold_ore', 'gold_ingot'],
  gold_ore: ['raw_gold', 'gold_ore', 'gold_ingot'],
  raw_gold: ['raw_gold', 'gold_ingot'],
  copper: ['raw_copper', 'copper_ore', 'copper_ingot'],
  copper_ore: ['raw_copper', 'copper_ore', 'copper_ingot'],
  coal: ['coal', 'charcoal'],
  coal_ore: ['coal'],
  stone: ['cobblestone', 'stone', 'cobbled_deepslate'],
  cobble: ['cobblestone', 'cobbled_deepslate'],
  cobblestone: ['cobblestone', 'cobbled_deepslate'],
  log: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'],
  logs: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'],
  wood_log: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'],
  wood: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'oak_planks'],
  planks: ['oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks'],
};

const CURRICULUM_NODES = [
  {
    key: 'wood_logs',
    tier: 1,
    title: 'Collect 6 wood logs',
    context: 'Chop trees nearby with collect_blocks(blockType="oak_log" or nearest tree log, count=6).',
    isSatisfied: (inv) => sumBySuffix(inv, '_log') >= 6 || sumBySuffix(inv, '_planks') >= 12 || sumBySuffix(inv, '_pickaxe') >= 1,
  },
  {
    key: 'wooden_pickaxe_table',
    tier: 2,
    title: 'Craft a crafting table and wooden pickaxe',
    context: 'Craft planks, sticks, crafting_table, and wooden_pickaxe using craft_item.',
    isSatisfied: (inv) => ['wooden', 'stone', 'iron', 'diamond', 'netherite'].some((t) => (inv[`${t}_pickaxe`] || 0) >= 1),
  },
  {
    key: 'stone_tools_furnace',
    tier: 3,
    title: 'Mine 16 cobblestone and craft stone pickaxe, stone axe, stone sword, and furnace',
    context: 'Dig stone for cobblestone, craft a stone_pickaxe, stone_axe, stone_sword, and a furnace.',
    isSatisfied: (inv) =>
      (['stone', 'iron', 'diamond', 'netherite'].some((t) => (inv[`${t}_pickaxe`] || 0) >= 1) && (inv.furnace || 0) >= 1) ||
      (inv.iron_pickaxe || 0) >= 1 ||
      (inv.diamond_pickaxe || 0) >= 1,
  },
  {
    key: 'coal_fuel',
    tier: 4,
    title: 'Collect 8 coal for fuel and torches',
    context: 'Use collect_blocks(blockType="coal_ore", count=8) or smelt charcoal if needed.',
    isSatisfied: (inv) => (inv.coal || 0) + (inv.charcoal || 0) >= 8 || (inv.iron_ingot || 0) >= 6 || (inv.diamond_pickaxe || 0) >= 1,
  },
  {
    key: 'iron_smelt',
    tier: 5,
    title: 'Mine 12 iron ore and smelt iron ingots',
    context: 'Collect iron_ore underground and smelt raw_iron into iron_ingot using a furnace.',
    isSatisfied: (inv) => (inv.iron_ingot || 0) >= 10 || ((inv.iron_pickaxe || 0) >= 1 && (inv.shield || 0) >= 1),
  },
  {
    key: 'iron_tools_shield_bucket',
    tier: 6,
    title: 'Craft iron pickaxe, shield, and water bucket',
    context: 'Craft iron_pickaxe, shield, and bucket (fill with water_bucket for lava/Nether survival).',
    isSatisfied: (inv, eq) =>
      ['iron', 'diamond', 'netherite'].some((t) => (inv[`${t}_pickaxe`] || 0) >= 1) &&
      ((inv.shield || 0) >= 1 || eq?.offHand === 'shield') &&
      ((inv.water_bucket || 0) >= 1 || (inv.bucket || 0) >= 1),
  },
  {
    key: 'iron_armor_and_bed',
    tier: 7,
    title: 'Craft iron armor and sleep in a bed to set spawn',
    context: 'Craft iron armor pieces, equip them, and use sleep_in_bed at night.',
    isSatisfied: (_inv, eq) => Boolean(eq?.torso && eq?.legs),
  },
  {
    key: 'diamonds_and_gear',
    tier: 8,
    title: 'Mine 5 diamonds at deep Y levels and craft diamond pickaxe and diamond sword',
    context: 'Use excavate_pattern stairs_down to reach Y=-58 or deep caves, then collect diamond_ore safely.',
    isSatisfied: (inv) =>
      (inv.diamond_pickaxe || 0) >= 1 || (inv.diamond || 0) >= 5,
  },
  {
    key: 'obsidian_and_flint',
    tier: 9,
    title: 'Collect 10 obsidian and craft flint_and_steel to light a Nether portal',
    context: 'Mine obsidian with diamond_pickaxe, build portal frame, and ignite with use_item_on(itemName="flint_and_steel", targetName="obsidian").',
    isSatisfied: (inv) => (inv.obsidian || 0) >= 10 && (inv.flint_and_steel || 0) >= 1,
  },
  {
    key: 'nether_blaze_rods',
    tier: 10,
    title: 'Collect 6 blaze rods in the Nether fortress',
    context: 'Enter Nether portal with shield and bow/sword, hunt blaze for blaze_rod.',
    isSatisfied: (inv) => (inv.blaze_rod || 0) >= 6 || (inv.ender_eye || 0) >= 12,
  },
  {
    key: 'ender_eyes',
    tier: 11,
    title: 'Collect 12 ender pearls and craft 12 eyes of ender',
    context: 'Trade with cleric villagers (get_villager_trades / trade_with_villager) or hunt endermen, craft blaze_powder + ender_eye.',
    isSatisfied: (inv) => (inv.ender_eye || 0) >= 12,
  },
  {
    key: 'defeat_ender_dragon',
    tier: 12,
    title: 'Locate Stronghold with eyes of ender, enter the End, and defeat the Ender Dragon',
    context: 'Use use_item_on(itemName="ender_eye", targetType="air") to track Stronghold, fill portal frame, destroy End Crystals, and slay Dragon.',
    isSatisfied: () => false,
  },
];

function sumBySuffix(counts = {}, suffix = '') {
  let total = 0;
  for (const [k, v] of Object.entries(counts || {})) {
    if (k.endsWith(suffix)) total += Number(v || 0);
  }
  return total;
}

function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  const out = new Set();
  for (const w of words) {
    out.add(w);
    if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) out.add(w.slice(0, -1));
    if (w.endsWith('ing') && w.length > 5) out.add(w.slice(0, -3));
    if (w.endsWith('ed') && w.length > 4) out.add(w.slice(0, -2));
    for (const part of w.split('_')) {
      if (part.length >= 3 && !STOP_WORDS.has(part)) out.add(part);
    }
  }
  return [...out].slice(0, 30);
}

function parseGoalSpec(instruction) {
  const text = String(instruction || '').trim().toLowerCase();
  if (!text) return { kind: 'general', target: '', aliases: [], count: null };

  const structKind = getTaskStructureObjective({ instruction });
  if (structKind) {
    return { kind: 'build', target: structKind, aliases: [], count: null };
  }

  let kind = 'general';
  if (/\b(mine|collect|gather|chop|cut|dig|get|obtain|harvest)\b/.test(text)) kind = 'gather';
  else if (/\b(craft|make|create|brew)\b/.test(text)) kind = 'craft';
  else if (/\b(smelt|cook)\b/.test(text)) kind = 'smelt';
  else if (/\b(eat|feed|food|hunger)\b/.test(text)) kind = 'eat';
  else if (/\b(equip|wear|hold)\b/.test(text)) kind = 'equip';
  else if (/\b(sleep|bed|rest)\b/.test(text)) kind = 'sleep';
  else if (/\b(store|deposit|put\s+away|stash)\b/.test(text)) kind = 'store';
  else if (/\b(trade|villager)\b/.test(text)) kind = 'trade';
  else if (/\b(kill|slay|hunt|defeat|attack)\b/.test(text)) kind = 'combat';

  const countMatch = text.match(/\b(\d+)\s+(?:more\s+)?([a-z][a-z0-9_\s-]{1,32})\b/);
  let count = null;
  let target = '';
  if (countMatch) {
    count = Math.max(1, Math.min(256, parseInt(countMatch[1], 10)));
    target = countMatch[2].trim().split(/\s+(?:with|using|from|for|and|in|at|near|to)\b/)[0].trim().replace(/\s+/g, '_');
  } else {
    const nounMatch = text.match(/\b(?:mine|collect|gather|chop|craft|make|smelt|cook|equip|wear|kill|slay|hunt)\s+(?:a|an|one|the|some)?\s*([a-z][a-z0-9_\s-]{1,28})\b/);
    if (nounMatch) {
      target = nounMatch[1].trim().split(/\s+(?:with|using|from|for|and|in|at|near|to)\b/)[0].trim().replace(/\s+/g, '_');
    }
  }

  if (target.endsWith('s') && !target.endsWith('ss') && !GATHER_ALIASES[target] && !target.endsWith('boots') && !target.endsWith('leggings') && !target.endsWith('shears') && !target.endsWith('stairs') && !target.endsWith('planks') && target.length > 3) {
    const singular = target.slice(0, -1);
    target = singular;
  }

  let aliases = target ? (GATHER_ALIASES[target] || [target]) : [];
  if (kind === 'smelt' && target) {
    if (target.includes('iron')) aliases = ['iron_ingot'];
    else if (target.includes('gold')) aliases = ['gold_ingot'];
    else if (target.includes('copper')) aliases = ['copper_ingot'];
    else if (target.includes('beef') || target.includes('steak')) aliases = ['cooked_beef'];
    else if (target.includes('pork')) aliases = ['cooked_porkchop'];
    else if (target.includes('mutton')) aliases = ['cooked_mutton'];
    else if (target.includes('chicken')) aliases = ['cooked_chicken'];
  }

  return { kind, target, aliases, count };
}

function normalizeSkillName(instruction, goalSpec) {
  if (goalSpec?.kind && goalSpec?.target) {
    return `${goalSpec.kind}_${goalSpec.target}`.replace(/[^a-z0-9_]/g, '_').slice(0, 48);
  }
  const tokens = tokenize(instruction).slice(0, 4);
  return tokens.length > 0 ? tokens.join('_').slice(0, 48) : 'general_task';
}

function buildVoyagerCodePreview(skillName, steps) {
  const lines = [`async function ${skillName}(bot) {`];
  for (const step of steps) {
    const argStr = Object.keys(step.args || {}).length > 0 ? JSON.stringify(step.args) : '';
    lines.push(`  await tools.${step.tool}(${argStr});`);
  }
  lines.push('}');
  return lines.join('\n');
}

/**
 * Voyager CriticAgent: verifies completed or finished tasks against actual state snapshots,
 * inventory/equipment deltas, execution history, and safety outcomes.
 */
class VoyagerCritic {
  evaluate(task, { strictQuantity = false } = {}) {
    const history = Array.isArray(task?._toolHistory) ? task._toolHistory : [];
    const goalSpec = parseGoalSpec(task?.instruction || '');
    const actionTools = history.filter((t) => t.ok && t.summary?.learning?.verified !== false && !READ_ONLY_TOOLS.has(t.name) &&
      !(t.name === 'rollback_structure_edits' && t.args?.previewOnly === true));

    const startInv = task?._startSnapshot?.inventoryCounts || {};
    const endInv = task?._endSnapshot?.inventoryCounts || {};
    const deltas = {};
    for (const key of new Set([...Object.keys(startInv), ...Object.keys(endInv)])) {
      const diff = (endInv[key] || 0) - (startInv[key] || 0);
      if (diff !== 0) deltas[key] = diff;
    }

    const startHp = Number.isFinite(task?._startSnapshot?.health) ? task._startSnapshot.health : null;
    const endHp = Number.isFinite(task?._endSnapshot?.health) ? task._endSnapshot.health : null;
    const healthDelta = startHp != null && endHp != null ? endHp - startHp : 0;
    const deaths = Number(task?._deaths || 0);
    const harmful = deaths > 0 || healthDelta < 0 || (task._experienceHealthLoss || 0) > 0;

    // 1. Structure tasks obey strict construction verification already enforced
    const structureIssue = getStructureCompletionIssue(task);
    if (structureIssue) {
      return {
        success: false,
        safe: !harmful,
        score: 0,
        partialDeficit: false,
        critique: structureIssue,
        goalSpec,
        deltas,
        verifiedSteps: [],
      };
    }

    if (isUndoBuildObjective(task?.instruction)) {
      const rollback = [...history].reverse().find(t => t.name === 'rollback_structure_edits' && t.args?.previewOnly !== true);
      if (!rollback?.ok || rollback.summary?.failedCount !== 0 ||
          rollback.summary?.restoredCount !== rollback.summary?.totalChanges ||
          !(rollback.summary?.totalChanges > 0)) {
        return {
          success: false, safe: !harmful, score: 0, partialDeficit: false,
          critique: 'Undo has no fully verified rollback result.', goalSpec, deltas, verifiedSteps: [],
        };
      }
    }

    if (task?.status === 'failed' || task?.status === 'cancelled') {
      const lastErr = [...history].reverse().find((t) => t.ok === false);
      return {
        success: false,
        safe: !harmful,
        score: 0,
        partialDeficit: false,
        critique: task.errorMessage || (lastErr ? `${lastErr.name} failed (${lastErr.errorCode || lastErr.error || 'error'})` : 'Task did not finish.'),
        goalSpec,
        deltas,
        verifiedSteps: [],
      };
    }

    // 2. Check quantitative progress when goal specifies a quantity + item target
    let invGainForTarget = 0;
    let toolReportedForTarget = 0;
    for (const alias of goalSpec.aliases) {
      invGainForTarget += Math.max(0, deltas[alias] || 0);
    }
    for (const t of actionTools) {
      const s = t.summary || {};
      if (goalSpec.kind === 'gather' && Number.isFinite(s.minedCount)) {
        const blk = String(s.minedBlock || s.blockType || t.args?.blockType || '').toLowerCase();
        if (!goalSpec.target || blk.includes(goalSpec.target) || goalSpec.aliases.some((a) => blk.includes(a) || a.includes(blk.replace(/_ore$/, '')))) {
          toolReportedForTarget += Number(s.minedCount || 0);
        }
      } else if (goalSpec.kind === 'craft' && Number.isFinite(s.craftedCount)) {
        toolReportedForTarget += Number(s.craftedCount || 0);
      } else if (goalSpec.kind === 'smelt' && Number.isFinite(s.smeltedCount)) {
        toolReportedForTarget += Number(s.smeltedCount || 0);
      }
    }

    const achievedCount = strictQuantity ? invGainForTarget : Math.max(invGainForTarget, toolReportedForTarget);
    if (goalSpec.count != null && goalSpec.count > 1 && ['gather', 'craft', 'smelt'].includes(goalSpec.kind)) {
      if (achievedCount < goalSpec.count) {
        const remaining = goalSpec.count - achievedCount;
        return {
          success: false,
          safe: !harmful,
          score: Number((achievedCount / goalSpec.count).toFixed(2)),
          partialDeficit: true,
          remainingCount: remaining,
          critique: `Inventory confirms ${achievedCount}/${goalSpec.count} ${goalSpec.target} (${remaining} remaining). Tool reports claimed ${toolReportedForTarget}; continue or explain where the items went.`,
          goalSpec,
          deltas,
          verifiedSteps: [],
        };
      }
    }

    // 3. Guard read-only completion on clear action gameplay tasks
    const isQuestion = /^(what|where|check|list|status|inv|how many|tell|show|who)\b/i.test(String(task?.instruction || '').trim());
    const structureVerified = Boolean(getTaskStructureObjective(task) && !structureIssue &&
      (task?.progress?.buildVerification || task?.progress?.additionVerification?.complete ||
        (task?.progress?.constructionChanged && task?.progress?.structureVerification?.isIntact)));
    if (!isQuestion && isGameplayObjective(task?.instruction || '') && !structureVerified &&
        actionTools.length === 0 && Object.keys(deltas).length === 0) {
      return {
        success: false,
        safe: !harmful,
        score: 0,
        partialDeficit: false,
        critique: 'Task finished without any verified state-changing tool calls or inventory deltas.',
        goalSpec,
        deltas,
        verifiedSteps: [],
      };
    }

    const verifiedSteps = actionTools.map((t) => ({
      tool: t.name,
      args: { ...(t.args || {}) },
    }));

    return {
      success: true,
      safe: !harmful,
      score: harmful ? 0.4 : 1.0,
      partialDeficit: false,
      critique: harmful ? `Objective succeeded, but lost significant health (${healthDelta} HP). Prefer safer gear/food.` : '',
      goalSpec,
      deltas,
      verifiedSteps,
    };
  }
}

/**
 * Voyager Skill Library + Automatic Curriculum + Critic Integration.
 */
class VoyagerLearner extends EventEmitter {
  constructor({ memoryManager, config = {}, logger } = {}) {
    super();
    this.memory = memoryManager;
    this.db = memoryManager?.db || null;
    this.config = config;
    this.logger = logger;
    this.enabled = config.learning?.voyagerEnabled !== false && config.learning?.enabled !== false && Boolean(this.db);
    this.criticRetryEnabled = config.learning?.voyagerCriticRetryEnabled !== false;
    this.writeSkills = config.learning?.writeSkills !== false;
    this.skillsDir = path.resolve(
      config.storage?.voyagerSkillsDir ||
        path.join(path.dirname(path.resolve(config.storage?.brainSkillsDir || './data/brain-skills')), 'voyager-skills')
    );
    this.scope = scopeFor(config);
    this.critic = new VoyagerCritic();
    this.closed = false;

    if (this.enabled) retireUnverifiedSkills(this.db, { apply: true });

    if (this.enabled && this.writeSkills) {
      fs.mkdirSync(this.skillsDir, { recursive: true });
    }
  }

  /**
   * Pre-completion check inside TaskExecutor: only triggers a corrective retry when
   * Critic spots a concrete, recoverable quantitative deficit (e.g. partial mining/crafting).
   */
  checkMidExecutionCompletion(task) {
    if (!this.enabled || !this.criticRetryEnabled || this.closed || !this.db?.open) {
      return { verified: true, retrySuggested: false };
    }
    const { verifyTaskCompletion } = require('../planning/completion-verifier');
    const verdict = verifyTaskCompletion(task, { strictQuantity: true });
    if (!verdict.verified) {
      return {
        verified: false,
        retrySuggested: Boolean(verdict.retrySuggested),
        critique: verdict.critique,
        remainingCount: verdict.remainingCount ?? undefined,
      };
    }
    return { verified: true, retrySuggested: false, critique: verdict.critique || '' };
  }

  /**
   * Observe final task outcome (completed or failed):
   * run Critic -> store/upgrade verified skill -> update Curriculum progress.
   */
  recordTaskOutcome(task, { reward = 0, durationMs = 0, recordFailure = true } = {}) {
    if (!this.enabled || this.closed || !this.db?.open || !task?.instruction) return null;

    const strictVerdict = this.critic.evaluate(task, { strictQuantity: true });
    const isVerifiedSuccess = task.status === 'completed' && strictVerdict.success && strictVerdict.safe;

    // 1. Update Curriculum state
    this._updateCurriculum(task, strictVerdict, isVerifiedSuccess);

    // 2. Only Critic-verified, safe runs with constructive, portable steps enter the executable Skill Library
    let savedSkill = null;
    const candidate = isVerifiedSuccess ? observeProcedure(this.db, this.scope, task, strictVerdict.goalSpec) : null;
    if (candidate?.promoted) {
      savedSkill = this._upsertSkill(task, { ...strictVerdict, verifiedSteps: candidate.steps }, { reward, durationMs, candidate });
    } else if (recordFailure && (!strictVerdict.success || task.status === 'failed')) {
      // Existing skills need failure evidence even when a goal parser cannot
      // extract an item target, as with many building objectives.
      this.db
        .prepare("UPDATE voyager_skills SET fail_count = fail_count + 1 WHERE scope = ? AND json_extract(preconditions_json,'$.procedureFingerprint') = ?")
        .run(task.progress?.localThoughtScope || this.scope, task.progress?.procedureFingerprint || '');
      const affected = this.db.prepare("SELECT * FROM voyager_skills WHERE scope=? AND json_extract(preconditions_json,'$.procedureFingerprint')=?")
        .get(task.progress?.localThoughtScope || this.scope, task.progress?.procedureFingerprint || '');
      if (affected) this._exportSkill(affected);
    }

    return {
      critic: strictVerdict,
      skill: savedSkill,
      candidate,
    };
  }

  _upsertSkill(task, criticResult, { reward = 0, durationMs = 0, candidate } = {}) {
    const now = new Date().toISOString();
    const skillName = `${criticResult.goalSpec.kind}_${candidate.goal.target.replace(/[^a-z0-9_]/g, '_').slice(0, 32)}_${candidate.fingerprint.slice(0, 12)}`;
    const existing = this.db
      .prepare('SELECT * FROM voyager_skills WHERE scope = ? AND skill_name = ?')
      .get(this.scope, skillName);
    if (existing && existing.success_count >= candidate.successCount) { this._exportSkill(existing); return existing; }

    const startInv = task._startSnapshot?.inventoryCounts || {};
    const pickaxeTier = ['netherite', 'diamond', 'iron', 'stone', 'wooden'].find(
      (t) => (startInv[`${t}_pickaxe`] || 0) > 0
    ) || null;
    const preconditions = {
      evidenceVersion: EVIDENCE_VERSION,
      procedureFingerprint: candidate.fingerprint,
      portable: isPortableWorkflow(criticResult.verifiedSteps),
      ...(pickaxeTier ? { minPickaxeTier: pickaxeTier } : {}),
      ...candidate.preconditions,
      hadCraftingTable: Boolean((startInv.crafting_table || 0) > 0),
      hadFurnace: Boolean((startInv.furnace || 0) > 0),
    };

    const steps = criticResult.verifiedSteps;
    const keywords = [...new Set([
      ...tokenize(task.instruction),
      ...tokenize(skillName),
      ...steps.map((s) => s.tool),
    ])];
    const description = `Verified ${criticResult.goalSpec.kind} workflow for "${skillName}" (${steps.map((s) => s.tool).join(' -> ')})`;

    let version = 1;
    let chosenSteps = steps;
    let bestReward = reward;
    let avgDuration = durationMs > 0 ? durationMs : 0;

    if (existing) {
      const prevSteps = JSON.parse(existing.steps_json || '[]');
      const totalRuns = (existing.success_count || 1) + 1;
      avgDuration = existing.avg_duration_ms > 0 && durationMs > 0
        ? Math.round((existing.avg_duration_ms * existing.success_count + durationMs) / totalRuns)
        : durationMs || existing.avg_duration_ms;

      const isUpgrade =
        JSON.parse(existing.preconditions_json || '{}').gameMode !== preconditions.gameMode ||
        reward > existing.best_reward ||
        steps.length < prevSteps.length ||
        (durationMs > 0 && existing.avg_duration_ms > 0 && durationMs < existing.avg_duration_ms * 0.85);

      if (isUpgrade) {
        version = existing.version + 1;
        bestReward = Math.max(existing.best_reward, reward);
        chosenSteps = steps;
      } else {
        version = existing.version;
        bestReward = existing.best_reward;
        chosenSteps = prevSteps;
      }
    }

    let skillPath = existing?.skill_path || null;
    if (this.writeSkills) {
      const scopeDir = require('crypto').createHash('sha256').update(this.scope).digest('hex').slice(0, 16);
      skillPath = path.join(this.skillsDir, scopeDir, `${skillName}.v${version}.json`);
    }

    const tx = this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO voyager_skills (
            scope, skill_name, version, description, keywords, preconditions_json,
            steps_json, expected_deltas_json, critic_score, success_count, fail_count,
            best_reward, avg_duration_ms, code_preview, skill_path, updated_at
          ) VALUES (
            @scope, @skill_name, @version, @description, @keywords, @preconditions_json,
            @steps_json, @expected_deltas_json, @critic_score, @success_count, 0,
            @best_reward, @avg_duration_ms, @code_preview, @skill_path, @updated_at
          )
          ON CONFLICT(scope, skill_name) DO UPDATE SET
            version = @version,
            description = @description,
            keywords = @keywords,
            preconditions_json = @preconditions_json,
            steps_json = @steps_json,
            expected_deltas_json = @expected_deltas_json,
            critic_score = ROUND((voyager_skills.critic_score * voyager_skills.success_count + @critic_score) / (voyager_skills.success_count + 1), 3),
            success_count = @success_count,
            best_reward = @best_reward,
            avg_duration_ms = @avg_duration_ms,
            code_preview = @code_preview,
            skill_path = COALESCE(@skill_path, voyager_skills.skill_path),
            updated_at = @updated_at
        `)
        .run({
          scope: this.scope,
          skill_name: skillName,
          version,
          description,
          keywords: keywords.join(' '),
          preconditions_json: JSON.stringify(preconditions),
          steps_json: JSON.stringify(chosenSteps),
          expected_deltas_json: JSON.stringify(criticResult.deltas || {}),
          critic_score: criticResult.score,
          success_count: candidate.successCount,
          best_reward: bestReward,
          avg_duration_ms: avgDuration,
          code_preview: buildVoyagerCodePreview(skillName, chosenSteps),
          skill_path: skillPath,
          updated_at: now,
        });

      const tokenStmt = this.db.prepare(
        'INSERT OR IGNORE INTO voyager_skill_tokens(scope, token, skill_name) VALUES (?, ?, ?)'
      );
      for (const tok of keywords) {
        tokenStmt.run(this.scope, tok, skillName);
      }
    });
    tx();

    const record = this.db
      .prepare('SELECT * FROM voyager_skills WHERE scope = ? AND skill_name = ?')
      .get(this.scope, skillName);

    this._exportSkill(record);

    this.emit('voyager_skill_learned', {
      skillName,
      version,
      upgraded: Boolean(existing && version > existing.version),
      successCount: record?.success_count || 1,
    });

    return record;
  }

  _exportSkill(record) {
    if (!this.writeSkills || !record) return;
    const preconditions = JSON.parse(record.preconditions_json), steps = JSON.parse(record.steps_json);
    if (!isPromotedProcedure(this.db, record.scope, preconditions, steps)) return;
    const scopeDir = require('crypto').createHash('sha256').update(record.scope).digest('hex').slice(0, 16);
    const root = path.join(this.skillsDir, scopeDir);
    const status = record.fail_count >= 2 ? 'paused after repeated failures' : 'verified';
    const payload = { name: record.skill_name, version: record.version, description: record.description, preconditions, steps,
      expectedDeltas: JSON.parse(record.expected_deltas_json), codePreview: record.code_preview,
      learningEvidence: { status, verifiedEpisodes: record.success_count, failures: record.fail_count,
        promotionRule: 'At least two distinct safe episodes with observed objective evidence.' }, updatedAt: record.updated_at };
    const markdownPath = path.join(root, record.skill_name, 'SKILL.md');
    const markdown = [`# ${record.skill_name}`, '', 'Automatically maintained from verified execution evidence. This is a reusable procedure, not a task to execute now.', '',
      `Status: ${status}. Version: ${record.version}. Verified episodes: ${record.success_count}. Failures: ${record.fail_count}.`,
      'Updated after work; daily journal entries preserve individual outcomes. Additional failures can pause reuse without rewriting the proven steps.', '',
      '## Preconditions', '', '```json', JSON.stringify(preconditions, null, 2), '```', '',
      '## Procedure', '', ...steps.map((step,i) => `${i+1}. \`${step.tool}(${JSON.stringify(step.args || {})})\``), '',
      preconditions.parameterizedCount ? 'The single operation count may follow the current requested quantity.' : 'Keep these proven quantities; intermediate recipe counts are not scaled automatically.', '',
      '## Evidence', '', 'Expected inventory changes from the latest verified episode (other observations may have different requested quantities):', '',
      '```json', JSON.stringify(payload.expectedDeltas, null, 2), '```', '',
      'Re-check current resources and world context before reuse. A successful transcript alone does not verify a new skill.', ''].join('\n');
    try {
      for (const [file,body] of [[path.join(root, `${record.skill_name}.v${record.version}.json`), JSON.stringify(payload,null,2)], [markdownPath,markdown]]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (fs.existsSync(file) && fs.readFileSync(file,'utf8') === body) continue;
        const temporary = `${file}.${require('crypto').randomUUID()}.tmp`;
        try { fs.writeFileSync(temporary,body); fs.renameSync(temporary,file); }
        finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      }
    } catch (error) { this.logger?.warn(`Verified skill saved in SQLite; file export failed: ${error.message}`); }
  }

  refreshSkillFiles(task) {
    if (!this.enabled || !this.db?.open || !task.progress?.procedureFingerprint) return null;
    const scope = task.progress.localThoughtScope || this.scope, fingerprint = task.progress.procedureFingerprint;
    const cached = this.db.prepare("SELECT success_count,fail_count FROM brain_thought_processes WHERE scope=? AND json_extract(preconditions_json,'$.procedureFingerprint')=?")
      .get(scope, fingerprint);
    if (cached) this.db.prepare("UPDATE voyager_skills SET success_count=MAX(success_count,?),fail_count=MAX(fail_count,?) WHERE scope=? AND json_extract(preconditions_json,'$.procedureFingerprint')=?")
      .run(cached.success_count, cached.fail_count, scope, fingerprint);
    const record = this.db.prepare("SELECT * FROM voyager_skills WHERE scope=? AND json_extract(preconditions_json,'$.procedureFingerprint')=?").get(scope, fingerprint);
    if (record) this._exportSkill(record);
    return record || null;
  }

  _updateCurriculum(task, criticResult, isVerifiedSuccess) {
    const now = new Date().toISOString();
    const matchedNode = CURRICULUM_NODES.find((node) => {
      const nodeWords = tokenize(node.title);
      const taskWords = new Set(tokenize(task.instruction));
      const overlap = nodeWords.filter((w) => taskWords.has(w)).length;
      return overlap >= Math.min(2, nodeWords.length);
    });
    // Conversation and arbitrary task titles are not progression milestones.
    if (!matchedNode) return;

    const taskKey = matchedNode
      ? matchedNode.key
      : normalizeSkillName(task.instruction, criticResult.goalSpec);
    const tier = matchedNode ? matchedNode.tier : 0;
    const end = task._endSnapshot;
    const status = isVerifiedSuccess && end && matchedNode.isSatisfied(end.inventoryCounts || {}, end.equipped || {}) ? 'completed' : 'failed';

    this.db
      .prepare(`
        INSERT INTO voyager_curriculum(scope, task_key, task_title, status, attempts, last_critique, tier, updated_at)
        VALUES (@scope, @task_key, @task_title, @status, 1, @last_critique, @tier, @updated_at)
        ON CONFLICT(scope, task_key) DO UPDATE SET
          status = CASE WHEN voyager_curriculum.status = 'completed' THEN 'completed' ELSE excluded.status END,
          attempts = voyager_curriculum.attempts + 1,
          last_critique = excluded.last_critique,
          updated_at = excluded.updated_at
      `)
      .run({
        scope: this.scope,
        task_key: taskKey,
        task_title: String(task.instruction).slice(0, 140),
        status,
        last_critique: String(criticResult.critique || '').slice(0, 220),
        tier,
        updated_at: now,
      });
  }

  /**
   * Top-K semantic skill retrieval (Voyager SkillManager.retrieve_skills).
   */
  retrieveSkills(query = '', limit = 4) {
    if (!this.enabled || this.closed || !this.db?.open) return [];
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) {
      return this.listSkills(limit);
    }

    const placeholders = queryTokens.map(() => '?').join(',');
    const candidates = this.db
      .prepare(`
        SELECT DISTINCT s.*
        FROM voyager_skills s
        JOIN voyager_skill_tokens t
          ON s.scope = t.scope AND s.skill_name = t.skill_name
        WHERE (s.scope = ? OR (json_extract(s.preconditions_json,'$.evidenceVersion') >= 2 AND json_extract(s.preconditions_json,'$.portable')=1))
          AND t.token IN (${placeholders})
        LIMIT 50
      `)
      .all(this.scope, ...queryTokens);

    const scored = candidates.map((row) => {
      const steps = JSON.parse(row.steps_json || '[]');
      const preconditions = JSON.parse(row.preconditions_json || '{}');
      if (preconditions.retiredByAudit || !isPromotedProcedure(this.db, row.scope, preconditions, steps)) return { row, score: -Infinity };
      if (row.scope !== this.scope && !isPortableWorkflow(steps)) return { row, score: -Infinity };
      // Filter stale non-portable single-project continue_project chains saved before projectId stripping
      if (steps.length > 0 && steps.every((s) => s.tool === 'continue_project')) {
        return { row, score: -Infinity };
      }
      const text = `${row.skill_name} ${row.description} ${row.keywords}`.toLowerCase();
      let overlap = 0;
      for (const tok of queryTokens) {
        if (text.includes(tok)) overlap += 1;
      }
      // A single successful run is weak evidence. Smooth the estimate and
      // stop recommending skills after repeated unsuccessful attempts.
      const reliability = (row.success_count + 1) / (row.success_count + row.fail_count + 2);
      const score = overlap * 3 + reliability * 2 + row.critic_score + Math.min(2, row.version * 0.5);
      return { row, score, reliability };
    });

    return scored
      .filter(({ row, score }) => score > -Infinity && row.fail_count < 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, reliability }) => ({
        shared: row.scope !== this.scope,
        name: row.skill_name,
        version: row.version,
        description: row.description,
        criticScore: row.critic_score,
        successCount: row.success_count,
        failCount: row.fail_count,
        reliability: Number(reliability.toFixed(3)),
        preconditions: JSON.parse(row.preconditions_json || '{}'),
        steps: JSON.parse(row.steps_json || '[]'),
      }));
  }

  /**
   * Propose the next concrete survival/progression task from state & curriculum history
   * (Voyager CurriculumAgent.propose_next_task).
   */
  proposeNextTask({ stateSnapshot = null } = {}) {
    if (!this.enabled || this.closed || !this.db?.open) return null;
    if (['creative', 'spectator', 1, 3].includes(stateSnapshot?.gameMode)) return null;

    const inv = stateSnapshot?.inventoryCounts || {};
    const eq = stateSnapshot?.equipped || {};
    const stacksUsed = Object.values(inv).reduce((n, c) => n + Math.ceil((Number(c) || 0) / 64), 0);

    if (stateSnapshot && (stateSnapshot.health <= 8 || stateSnapshot.food <= 10)) {
      return {
        key: 'survival_recover',
        tier: 0,
        task: 'Eat cooked food or hunt animals to restore health and hunger',
        context: 'Survival priority overrides progression until health > 15 and hunger > 14.',
        relevantSkills: this.retrieveSkills('eat food hunt', 2),
      };
    }

    if (stacksUsed >= 32) {
      return {
        key: 'inventory_cleanup',
        tier: 0,
        task: 'Deposit excess dirt, cobblestone, and duplicate low-tier tools into a chest',
        context: `Inventory is nearly full (~${stacksUsed}/36 stacks). Store excess items or craft/place a chest first.`,
        relevantSkills: this.retrieveSkills('store chest', 2),
      };
    }

    const rows = this.db
      .prepare('SELECT task_key, status, attempts, last_critique FROM voyager_curriculum WHERE scope = ?')
      .all(this.scope);
    const statusByKey = new Map(rows.map((r) => [r.task_key, r]));

    // Pick lowest-tier uncompleted node that is not yet satisfied by live inventory and hasn't repeatedly failed
    let fallbackNode = null;
    for (const node of CURRICULUM_NODES) {
      const record = statusByKey.get(node.key);
      if (record?.status === 'completed') continue;
      if (node.isSatisfied(inv, eq)) continue;

      if (record?.status === 'failed' && record.attempts >= 2) {
        if (!fallbackNode) fallbackNode = { node, record };
        continue;
      }

      return {
        key: node.key,
        tier: node.tier,
        task: node.title,
        context: node.context,
        priorCritique: record?.last_critique || null,
        relevantSkills: this.retrieveSkills(node.title, 2),
      };
    }

    if (fallbackNode) {
      return {
        key: fallbackNode.node.key,
        tier: fallbackNode.node.tier,
        task: fallbackNode.node.title,
        context: `${fallbackNode.node.context} (Previous critique: ${fallbackNode.record.last_critique || 'retry with upgraded gear'})`,
        priorCritique: fallbackNode.record.last_critique || null,
        relevantSkills: this.retrieveSkills(fallbackNode.node.title, 2),
      };
    }

    return null;
  }

  listSkills(limit = 15) {
    if (!this.enabled || !this.db?.open) return [];
    const rows = this.db
      .prepare('SELECT * FROM voyager_skills WHERE scope = ? ORDER BY updated_at DESC, version DESC LIMIT ?')
      .all(this.scope, limit);
    return rows.filter(row => isPromotedProcedure(this.db, row.scope, JSON.parse(row.preconditions_json), JSON.parse(row.steps_json))).map((row) => ({
      name: row.skill_name,
      version: row.version,
      description: row.description,
      criticScore: row.critic_score,
      successCount: row.success_count,
      failCount: row.fail_count,
      preconditions: JSON.parse(row.preconditions_json || '{}'),
      steps: JSON.parse(row.steps_json || '[]'),
      skillPath: row.skill_path,
    }));
  }

  getCurriculumProgress() {
    if (!this.enabled || !this.db?.open) {
      return { completed: [], failed: [], totalMilestones: CURRICULUM_NODES.length };
    }
    const rows = this.db
      .prepare('SELECT task_key, task_title, status, attempts, last_critique, tier FROM voyager_curriculum WHERE scope = ? AND tier > 0 ORDER BY tier ASC, updated_at DESC')
      .all(this.scope);
    return {
      completed: rows.filter((r) => r.status === 'completed'),
      failed: rows.filter((r) => r.status === 'failed'),
      totalMilestones: CURRICULUM_NODES.length,
    };
  }

  getStats() {
    if (!this.enabled || !this.db?.open) {
      return { skills: 0, upgradedVersions: 0, curriculumCompleted: 0, curriculumFailed: 0 };
    }
    const skillAgg = this.db
      .prepare('SELECT COUNT(*) AS skills, COALESCE(SUM(MAX(0, version - 1)), 0) AS upgrades FROM voyager_skills WHERE scope = ?')
      .get(this.scope);
    const currCompleted = this.db
      .prepare("SELECT COUNT(*) AS n FROM voyager_curriculum WHERE scope = ? AND tier > 0 AND status = 'completed'")
      .get(this.scope);
    const currFailed = this.db
      .prepare("SELECT COUNT(*) AS n FROM voyager_curriculum WHERE scope = ? AND tier > 0 AND status = 'failed'")
      .get(this.scope);
    const pending = this.db.prepare(`SELECT COUNT(*) AS n FROM reusable_procedures p WHERE scope=?
      AND (SELECT COUNT(*) FROM reusable_procedure_evidence e WHERE e.scope=p.scope AND e.fingerprint=p.fingerprint)=1`).get(this.scope);
    return {
      skills: skillAgg?.skills || 0,
      upgradedVersions: skillAgg?.upgrades || 0,
      curriculumCompleted: currCompleted?.n || 0,
      curriculumFailed: currFailed?.n || 0,
      pendingCandidates: pending?.n || 0,
    };
  }

  getPromptContext({ query = '', stateSnapshot = null, limit = 3 } = {}) {
    if (!this.enabled || this.closed || !this.db?.open) return null;
    const mode = typeof stateSnapshot?.gameMode === 'number'
      ? ['survival', 'creative', 'adventure', 'spectator'][stateSnapshot.gameMode]
      : stateSnapshot?.gameMode;
    const skills = this.retrieveSkills(query, limit * 3)
      .filter(s => !mode || (s.preconditions.gameMode ? s.preconditions.gameMode === mode : !['creative', 'spectator'].includes(mode)))
      .filter(s => !s.preconditions.dimension || s.preconditions.dimension === (stateSnapshot?.dimension || 'overworld'))
      .slice(0, limit)
      .map((s) => ({
      name: `${s.name}@v${s.version}`,
      criticScore: s.criticScore,
      successes: s.successCount,
      shared: s.shared,
      steps: s.steps,
    }));
    const curriculumProgress = this.getCurriculumProgress();
    const isProgressionQuery = /\b(beat\s+the\s+game|survival|progress|curriculum|dragon|nether|gear\s+up|next\s+step)\b/i.test(query);
    const nextProposal = isProgressionQuery ? this.proposeNextTask({ stateSnapshot }) : null;

    if (skills.length === 0 && curriculumProgress.completed.length === 0 && !nextProposal) {
      return null;
    }

    return {
      skills,
      completedCount: curriculumProgress.completed.length,
      failedCount: curriculumProgress.failed.length,
      ...(nextProposal ? { suggestedNextTask: nextProposal } : {}),
    };
  }
}

module.exports = {
  VoyagerLearner,
  VoyagerCritic,
  CURRICULUM_NODES,
  parseGoalSpec,
  normalizeSkillName,
};
