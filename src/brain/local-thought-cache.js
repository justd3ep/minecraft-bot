'use strict';

const crypto = require('crypto');
const { getTaskStructureObjective } = require('../ai/objective');
const { verifyTaskCompletion } = require('../planning/completion-verifier');
const { isPortableWorkflow } = require('../memory/portable-workflow');
const { parseGoalSpec } = require('../memory/voyager-learner');
const { EVIDENCE_VERSION, evaluateReusableProcedure, observeProcedure, isPromotedProcedure } = require('../memory/reusable-procedure');
const { retireUnverifiedSkills } = require('../memory/skill-cleanup');
const { scopeFor } = require('../bot/runtime-context');

const PICKAXE_TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'please', 'now',
  'some', 'more', 'your', 'about', 'can', 'you', 'bot', 'just', 'get', 'then',
  'to', 'a', 'an', 'me', 'my', 'go', 'back',
]);

const TARGET_SYNONYMS = {
  oak_log: ['oak_log', 'oak_logs', 'oak_wood'],
  birch_log: ['birch_log', 'birch_logs', 'birch_wood'],
  spruce_log: ['spruce_log', 'spruce_logs', 'spruce_wood'],
  jungle_log: ['jungle_log', 'jungle_logs', 'jungle_wood'],
  acacia_log: ['acacia_log', 'acacia_logs', 'acacia_wood'],
  dark_oak_log: ['dark_oak_log', 'dark_oak_logs'],
  diamond: ['diamond', 'diamonds', 'diamond_ore'],
  iron: ['iron', 'iron_ore', 'raw_iron', 'iron_ingot', 'iron_ingots'],
  gold: ['gold', 'gold_ore', 'raw_gold', 'gold_ingot', 'gold_ingots'],
  coal: ['coal', 'coal_ore'],
  cobblestone: ['cobble', 'cobblestone', 'stone'],
  sand: ['sand'],
  dirt: ['dirt'],
  gravel: ['gravel'],
  log: ['log', 'logs', 'wood', 'tree', 'trees'],
};

function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  const out = new Set();
  for (const w of words) {
    out.add(w);
    if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) out.add(w.slice(0, -1));
    if (w.endsWith('ing') && w.length > 5) out.add(w.slice(0, -3));
    if (w.endsWith('ed') && w.length > 4) out.add(w.slice(0, -2));
    for (const part of w.split('_')) {
      if (part.length >= 2 && !STOP_WORDS.has(part)) out.add(part);
    }
  }
  return [...out].slice(0, 32);
}

function normalizeTargetToken(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  if (!clean) return '';
  for (const [canon, variants] of Object.entries(TARGET_SYNONYMS)) {
    if (variants.includes(clean)) return canon;
  }
  if (clean.endsWith('s') && !clean.endsWith('ss') && clean.length > 3) {
    const singular = clean.slice(0, -1);
    for (const [canon, variants] of Object.entries(TARGET_SYNONYMS)) {
      if (variants.includes(singular)) return canon;
    }
    return singular;
  }
  return clean;
}

function parseThoughtIntent(instruction) {
  const raw = String(instruction || '').trim();
  const lower = raw.toLowerCase();
  if (!lower) {
    return { cacheable: false, kind: 'empty', target: '', count: null, thoughtKey: '', tokens: [] };
  }

  // Structure builds/repairs/modifications depend on live block geometry and P0 inspection rules.
  if (getTaskStructureObjective({ instruction: raw })) {
    return {
      cacheable: false,
      kind: 'structure',
      target: '',
      count: null,
      thoughtKey: '',
      tokens: tokenize(lower),
    };
  }

  let kind = 'general';
  if (/^(eat|eat food|eat something|heal up|restore hunger)[.!?\s]*$/i.test(lower)) {
    kind = 'eat';
  } else if (/^(sleep|sleep in (?:a )?bed|go to sleep|take a nap)[.!?\s]*$/i.test(lower)) {
    kind = 'sleep';
  } else if (/^(?:return|go|walk|head)\s+(?:back\s+)?(?:to\s+)?(?:my\s+|our\s+|the\s+)?(?:base|home)[.!?\s]*$/i.test(lower)) {
    kind = 'return_base';
  } else if (/^(?:follow\s+me|come\s+here|come\s+to\s+me|follow\s+[a-z0-9_]{2,20})[.!?\s]*$/i.test(lower)) {
    kind = 'follow';
  } else if (/\b(mine|collect|gather|chop|cut|dig|harvest)\b/.test(lower)) {
    kind = 'gather';
  } else if (/\b(craft|make|create|brew)\b/.test(lower)) {
    kind = 'craft';
  } else if (/\b(smelt|cook)\b/.test(lower)) {
    kind = 'smelt';
  } else if (/\b(equip|wear|hold)\b/.test(lower)) {
    kind = 'equip';
  } else if (/\b(store|deposit|put\s+away|stash)\b/.test(lower)) {
    kind = 'store';
  } else if (/\b(explore|scout|roam)\b/.test(lower)) {
    kind = 'explore';
  } else if (/\b(attack|kill|slay|hunt|fight|defeat)\b/.test(lower)) {
    kind = 'combat';
  }

  let count = null;
  let target = '';
  const countMatch = lower.match(/\b(\d+)\s+(?:more\s+)?([a-z][a-z0-9_\s-]{1,36})\b/);
  if (countMatch) {
    count = Math.max(1, Math.min(512, parseInt(countMatch[1], 10)));
    target = normalizeTargetToken(
      countMatch[2].replace(/\b(and|then|please|now|for|from|in|at|to|back|return|home|base)\b.*/g, '').trim()
    );
  } else if (kind === 'follow') {
    const playerMatch = raw.match(/\bfollow\s+([a-zA-Z0-9_]{2,20})\b/i);
    if (playerMatch && playerMatch[1].toLowerCase() !== 'me') {
      target = playerMatch[1];
    }
  } else if (['gather', 'craft', 'smelt', 'equip', 'combat', 'store'].includes(kind)) {
    const targetMatch = lower.match(/\b(?:mine|collect|gather|chop|cut|dig|harvest|craft|make|create|smelt|cook|equip|wear|kill|slay|hunt|store|deposit)\s+(?:a|an|some|the)?\s*([a-z][a-z0-9_\s-]{1,32})/);
    if (targetMatch) {
      target = normalizeTargetToken(
        targetMatch[1].replace(/\b(and|then|please|now|for|from|in|at|to|back|return|home|base)\b.*/g, '').trim()
      );
    }
  }

  const toks = tokenize(lower);
  const isSingleClause = !/\b(and|then|after|before|if|when|unless|except|or)\b/.test(lower);
  const canParameterize = Boolean(isSingleClause && ['gather', 'craft', 'smelt'].includes(kind) && target);

  let thoughtKey;
  if (canParameterize) {
    thoughtKey = `${kind}:${target}`;
  } else {
    const canonicalSig = toks.join('_') || lower.replace(/\s+/g, '_').slice(0, 64);
    thoughtKey = `${kind}:h_${crypto.createHash('sha256').update(canonicalSig).digest('hex').slice(0, 16)}`;
  }

  return {
    cacheable: true,
    kind,
    target,
    count,
    isSingleClause,
    canParameterize,
    thoughtKey,
    tokens: toks,
  };
}

function getBestPickaxeTier(inventoryCounts = {}) {
  for (let i = PICKAXE_TIERS.length - 1; i >= 0; i--) {
    const tier = PICKAXE_TIERS[i];
    if ((inventoryCounts[`${tier}_pickaxe`] || 0) > 0) return tier;
  }
  return null;
}

function meetsPickaxeTier(requiredTier, actualTier) {
  if (!requiredTier) return true;
  const reqIdx = PICKAXE_TIERS.indexOf(requiredTier);
  const actIdx = PICKAXE_TIERS.indexOf(actualTier);
  return actIdx >= reqIdx;
}

function extractPortableSteps(task, intent, verdict = evaluateReusableProcedure(task, parseGoalSpec(task.instruction))) {
  if (!verdict.accepted) return [];
  return verdict.steps.map(step => ({ ...step, title: step.tool,
    // Scaling one independent operation is safe. Scaling every ingredient or
    // intermediate recipe by the final goal count is not.
    countArgKey: verdict.steps.length === 1 && intent.canParameterize &&
      Number.isFinite(intent.count) && step.args.count === intent.count ? 'count' : null }));
}

/**
 * Persistent SQLite + memory cache of verified thought processes & tool plans.
 * Allows repeated or predictable commands to execute immediately locally with zero LLM API wait,
 * while falling back safely to full LLM reasoning on precondition mismatch or failure.
 */
class LocalThoughtCache {
  constructor({ memoryManager, config = {}, logger = null, now = Date.now } = {}) {
    this.memoryManager = memoryManager;
    this.db = memoryManager?.db || null;
    this.config = config;
    this.logger = logger;
    this.now = now;
    this.scope = scopeFor(config);
    if (this.isEnabled()) retireUnverifiedSkills(this.db, { apply: true });
  }

  isEnabled() {
    return Boolean(this.db && this.db.open && this.config?.ai?.localThoughtCache !== false);
  }

  saveFromTask(task, { durationMs = 0 } = {}) {
    if (!this.isEnabled() || !task?.instruction) return null;
    if (task.status !== 'completed') return null;
    const observedHarm = task.id ? this.db.prepare(`SELECT COALESCE(SUM(health_loss),0)+COALESCE(SUM(deaths),0) AS harm
      FROM brain_experiences WHERE scope=? AND task_id=?`).get(this.scope, task.id)?.harm : 0;
    if (observedHarm || task._deaths || task._experienceHealthLoss ||
        ((task._startSnapshot?.health ?? 20) > (task._endSnapshot?.health ?? 20))) return null;

    const intent = parseThoughtIntent(task.instruction);
    if (!intent.cacheable || !intent.thoughtKey) return null;

    const verification = verifyTaskCompletion(task, { strictQuantity: true });
    if (!verification.verified) return null;

    const candidate = observeProcedure(this.db, this.scope, task, parseGoalSpec(task.instruction));
    if (!candidate.accepted) return null;
    const steps = extractPortableSteps(task, intent, candidate);
    if (steps.length === 0) return null;

    // Don't re-save when we merely replayed a local cache hit without new LLM thoughts
    if (task.progress?.localBrainUsed && task._toolHistory?.every((t) => t.ok)) {
      const reinforced = this.recordOutcome(task.progress.localThoughtKey || intent.thoughtKey, { ok: true, durationMs, sourceScope: task.progress.localThoughtScope, taskId: task.id });
      if (reinforced) return reinforced;
    }
    if (!candidate.promoted) return null;

    const startInv = task._startSnapshot?.inventoryCounts || {};
    const startTier = getBestPickaxeTier(startInv);
    const preconditions = {
      evidenceVersion: EVIDENCE_VERSION,
      procedureFingerprint: candidate.fingerprint,
      portable: isPortableWorkflow(steps),
      ...candidate.preconditions,
      ...(startTier ? { minPickaxeTier: startTier } : {}),
    };

    const thoughtSummary = `Verified ${intent.kind} procedure: ${steps.map((s) => s.tool).join(' -> ')}`;

    const nowIso = new Date(this.now()).toISOString();
    const existing = this.db
      .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
      .get(this.scope, intent.thoughtKey);

    let avgDuration = Math.max(0, Number(durationMs) || 0);
    if (existing) {
      const total = (existing.success_count || 1) + 1;
      avgDuration = existing.avg_duration_ms > 0 && avgDuration > 0
        ? Math.round((existing.avg_duration_ms * existing.success_count + avgDuration) / total)
        : existing.avg_duration_ms || avgDuration;
    }

    const tx = this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO brain_thought_processes (
            scope, thought_key, instruction_sample, goal_kind, target_item, requested_count,
            thought_summary, steps_json, preconditions_json, success_count, fail_count,
            avg_duration_ms, last_used_at, updated_at
          ) VALUES (
            @scope, @thought_key, @instruction_sample, @goal_kind, @target_item, @requested_count,
            @thought_summary, @steps_json, @preconditions_json, @success_count, 0,
            @avg_duration_ms, @last_used_at, @updated_at
          )
          ON CONFLICT(scope, thought_key) DO UPDATE SET
            instruction_sample = @instruction_sample,
            requested_count = COALESCE(@requested_count, brain_thought_processes.requested_count),
            thought_summary = @thought_summary,
            steps_json = @steps_json,
            preconditions_json = @preconditions_json,
            success_count = CASE WHEN json_extract(brain_thought_processes.preconditions_json,'$.procedureFingerprint') =
              json_extract(@preconditions_json,'$.procedureFingerprint') THEN MAX(brain_thought_processes.success_count,@success_count) ELSE @success_count END,
            fail_count = CASE WHEN json_extract(brain_thought_processes.preconditions_json,'$.procedureFingerprint') =
              json_extract(@preconditions_json,'$.procedureFingerprint') THEN brain_thought_processes.fail_count ELSE 0 END,
            avg_duration_ms = @avg_duration_ms,
            last_used_at = @last_used_at,
            updated_at = @updated_at
        `)
        .run({
          scope: this.scope,
          thought_key: intent.thoughtKey,
          instruction_sample: String(task.instruction).slice(0, 200),
          goal_kind: intent.kind,
          target_item: intent.target || '',
          requested_count: intent.count ?? null,
          thought_summary: thoughtSummary,
          steps_json: JSON.stringify(steps),
          preconditions_json: JSON.stringify(preconditions),
          success_count: candidate.successCount,
          avg_duration_ms: avgDuration,
          last_used_at: nowIso,
          updated_at: nowIso,
        });

      const tokStmt = this.db.prepare(
        'INSERT OR IGNORE INTO brain_thought_tokens (scope, token, thought_key) VALUES (?, ?, ?)'
      );
      const tokenList = [...new Set([...intent.tokens, ...(intent.target ? [intent.target] : [])])];
      for (const tok of tokenList) {
        tokStmt.run(this.scope, tok, intent.thoughtKey);
      }
    });
    tx();

    return {
      thoughtKey: intent.thoughtKey,
      stepsCount: steps.length,
      thoughtSummary,
    };
  }

  recordOutcome(thoughtKey, { ok, durationMs = 0, sourceScope = this.scope, taskId } = {}) {
    if (!this.isEnabled() || !thoughtKey) return null;
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.db
      .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
      .get(sourceScope, thoughtKey);
    if (!existing) return null;
    if (!isPromotedProcedure(this.db, sourceScope, JSON.parse(existing.preconditions_json), JSON.parse(existing.steps_json))) return null;
    if (!taskId) return null;
    const recorded = this.db.prepare('INSERT OR IGNORE INTO reusable_replays(scope,task_id,thought_key,ok) VALUES (?,?,?,?)')
      .run(sourceScope, taskId, thoughtKey, ok ? 1 : 0).changes;
    if (!recorded) return existing;

    if (ok) {
      const total = (existing.success_count || 0) + 1;
      const avgDuration = existing.avg_duration_ms > 0 && durationMs > 0
        ? Math.round((existing.avg_duration_ms * existing.success_count + durationMs) / total)
        : existing.avg_duration_ms || durationMs || 0;
      this.db
        .prepare(`
          UPDATE brain_thought_processes
          SET success_count = success_count + 1, avg_duration_ms = ?, last_used_at = ?, updated_at = ?
          WHERE scope = ? AND thought_key = ?
        `)
        .run(avgDuration, nowIso, nowIso, sourceScope, thoughtKey);
    } else {
      this.db
        .prepare(`
          UPDATE brain_thought_processes
          SET fail_count = fail_count + 1, updated_at = ?
          WHERE scope = ? AND thought_key = ?
        `)
        .run(nowIso, sourceScope, thoughtKey);
    }
    return this.db
      .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
      .get(sourceScope, thoughtKey);
  }

  _buildFastThought(intent, { requestedBy } = {}) {
    if (this.config?.ai?.localFastThoughts === false) return null;
    if (!intent.cacheable || !intent.isSingleClause) return null;

    if (intent.kind === 'eat') {
      return {
        source: 'deterministic_fast_thought',
        thoughtKey: 'fast:eat',
        goalKind: 'eat',
        targetItem: '',
        thoughtSummary: 'Restore hunger and health immediately with inventory food.',
        successCount: 1,
        steps: [{ title: 'Eat best food from inventory', tool: 'eat_food', args: {} }],
      };
    }
    if (intent.kind === 'sleep') {
      return {
        source: 'deterministic_fast_thought',
        thoughtKey: 'fast:sleep',
        goalKind: 'sleep',
        targetItem: '',
        thoughtSummary: 'Sleep in nearby bed to skip night and set spawn.',
        successCount: 1,
        steps: [{ title: 'Sleep in nearby bed', tool: 'sleep_in_bed', args: {} }],
      };
    }
    if (intent.kind === 'return_base') {
      return {
        source: 'deterministic_fast_thought',
        thoughtKey: 'fast:return_base',
        goalKind: 'return_base',
        targetItem: '',
        thoughtSummary: 'Navigate directly back to the saved home base coordinates.',
        successCount: 1,
        steps: [{ title: 'Return to saved base', tool: 'return_to_base', args: {} }],
      };
    }
    if (intent.kind === 'follow') {
      const playerName = intent.target || (requestedBy && requestedBy !== 'terminal' ? requestedBy : '');
      if (!playerName) return null;
      return {
        source: 'deterministic_fast_thought',
        thoughtKey: `fast:follow:${playerName.toLowerCase()}`,
        goalKind: 'follow',
        targetItem: playerName,
        thoughtSummary: `Follow player ${playerName} directly without waiting on API planning.`,
        successCount: 1,
        steps: [{ title: `Follow ${playerName}`, tool: 'follow_player', args: { username: playerName } }],
      };
    }
    return null;
  }

  findMatch(instruction, { stateSnapshot = null, requestedBy = null } = {}) {
    const intent = parseThoughtIntent(instruction);
    if (!intent.cacheable) return null;

    // 1. Check persisted verified local thought processes in SQLite first
    if (this.isEnabled() && intent.thoughtKey) {
      let row = this.db
        .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
        .get(this.scope, intent.thoughtKey);
      if (!row) {
        const rawMode = stateSnapshot?.gameMode;
        const mode = typeof rawMode === 'number' ? ['survival', 'creative', 'adventure', 'spectator'][rawMode] : rawMode;
        row = this.db.prepare(`SELECT * FROM brain_thought_processes WHERE thought_key=?
        AND json_extract(preconditions_json,'$.evidenceVersion')>=2 AND json_extract(preconditions_json,'$.portable')=1
        AND json_extract(preconditions_json,'$.gameMode')=?
        AND (json_extract(preconditions_json,'$.dimension') IS NULL OR json_extract(preconditions_json,'$.dimension')=?)
        AND success_count>=2 AND fail_count<2 ORDER BY success_count DESC LIMIT 20`)
          .all(intent.thoughtKey, mode || null, stateSnapshot?.dimension || 'overworld')
          .find(candidate => {
            const pre = JSON.parse(candidate.preconditions_json || '{}');
            return !pre.retiredByAudit && meetsPickaxeTier(pre.minPickaxeTier, getBestPickaxeTier(stateSnapshot?.inventoryCounts || {})) &&
              isPortableWorkflow(JSON.parse(candidate.steps_json || '[]'));
          }) || null;
      }

      // Token fallback match only for exact-kind non-parameterized entries or matching target
      if (!row && intent.tokens.length >= 2) {
        const placeholders = intent.tokens.map(() => '?').join(',');
        const candidates = this.db
          .prepare(`
            SELECT p.*, COUNT(t.token) AS hit_tokens
            FROM brain_thought_processes p
            JOIN brain_thought_tokens t
              ON p.scope = t.scope AND p.thought_key = t.thought_key
            WHERE p.scope = ? AND p.goal_kind = ? AND t.token IN (${placeholders})
            GROUP BY p.scope, p.thought_key
            ORDER BY hit_tokens DESC, p.success_count DESC
            LIMIT 10
          `)
          .all(this.scope, intent.kind, ...intent.tokens);

        row = candidates.find((c) => {
          const cToks = tokenize(c.instruction_sample);
          const sameTarget = (!intent.target && !c.target_item) || intent.target === c.target_item;
          const overlapRatio = cToks.length > 0 ? c.hit_tokens / Math.max(cToks.length, intent.tokens.length) : 0;
          return sameTarget && overlapRatio >= 0.75;
        }) || null;
      }

      if (row) {
        const failCount = row.fail_count || 0;
        const successCount = row.success_count || 0;
        const reliable = failCount < 2 && successCount >= 2;
        const preconditions = JSON.parse(row.preconditions_json || '{}');
        const actualDim = stateSnapshot?.dimension || 'overworld';
        const actualTier = getBestPickaxeTier(stateSnapshot?.inventoryCounts || {});
        const dimOk = !preconditions.dimension || preconditions.dimension === actualDim;
        const tierOk = meetsPickaxeTier(preconditions.minPickaxeTier, actualTier);
        const actualMode = stateSnapshot?.gameMode ?? null;
        const normalizeMode = mode => typeof mode === 'number' ? ['survival', 'creative', 'adventure', 'spectator'][mode] : mode;
        const modeOk = normalizeMode(preconditions.gameMode ?? null) === normalizeMode(actualMode);

        if (reliable && dimOk && tierOk && modeOk && !preconditions.retiredByAudit) {
          const parsedSteps = JSON.parse(row.steps_json || '[]');
          if (isPromotedProcedure(this.db, row.scope, preconditions, parsedSteps)) {
            // Multi-step recipes keep their proven quantities. They are not
            // generic count-scalable macros.
            if (intent.count && intent.count !== row.requested_count && !parsedSteps.some(step => step.countArgKey === 'count')) return this._buildFastThought(intent, { requestedBy });
            const adaptedSteps = parsedSteps.map((step) => {
              const args = { ...(step.args || {}) };
              if (step.countArgKey && Number.isFinite(intent.count) && intent.count > 0) {
                args[step.countArgKey] = intent.count;
              }
              return {
                title: row.scope !== this.scope ? step.tool : step.title || step.tool,
                tool: step.tool,
                args,
              };
            });
            return {
              source: 'cached_thought_process',
              sourceScope: row.scope,
              procedureFingerprint: preconditions.procedureFingerprint,
              shared: row.scope !== this.scope,
              thoughtKey: row.thought_key,
              goalKind: row.goal_kind,
              targetItem: row.target_item,
              thoughtSummary: row.scope !== this.scope ? `Shared verified ${row.goal_kind} procedure; resolve positions and resources in the current world.` : row.thought_summary,
              successCount,
              failCount,
              avgDurationMs: row.avg_duration_ms || 0,
              steps: adaptedSteps,
            };
          }
        }
      }
    }

    // 2. Fallback to zero-latency deterministic fast thoughts for unambiguous simple commands
    return this._buildFastThought(intent, { requestedBy });
  }

  listThoughts(limit = 20) {
    if (!this.isEnabled()) return [];
    return this.db
      .prepare(`
        SELECT thought_key, instruction_sample, goal_kind, target_item, requested_count,
               thought_summary, steps_json, success_count, fail_count, avg_duration_ms, last_used_at
        FROM brain_thought_processes
        WHERE scope = ?
        ORDER BY last_used_at DESC
        LIMIT ?
      `)
      .all(this.scope, Math.max(1, Number(limit) || 20))
      .map((row) => ({
        thoughtKey: row.thought_key,
        instruction: row.instruction_sample,
        goalKind: row.goal_kind,
        targetItem: row.target_item,
        requestedCount: row.requested_count,
        thoughtSummary: row.thought_summary,
        steps: JSON.parse(row.steps_json || '[]'),
        successCount: row.success_count,
        failCount: row.fail_count,
        avgDurationMs: row.avg_duration_ms,
        lastUsedAt: row.last_used_at,
      }));
  }

  getStats() {
    if (!this.isEnabled()) {
      return { total: 0, totalSuccessReplays: 0 };
    }
    const row = this.db
      .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(success_count), 0) AS totalRuns FROM brain_thought_processes WHERE scope = ?')
      .get(this.scope);
    return {
      total: row?.total || 0,
      totalRuns: row?.totalRuns || 0,
    };
  }
}

module.exports = {
  LocalThoughtCache,
  parseThoughtIntent,
  extractPortableSteps,
  normalizeTargetToken,
};
