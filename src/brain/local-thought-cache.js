'use strict';

const crypto = require('crypto');
const { getTaskStructureObjective } = require('../ai/objective');
const { verifyTaskCompletion } = require('../planning/completion-verifier');

const PICKAXE_TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'please', 'now',
  'some', 'more', 'your', 'about', 'can', 'you', 'bot', 'just', 'get', 'then',
  'to', 'a', 'an', 'me', 'my', 'go', 'back',
]);

const VOLATILE_ARG_KEYS = new Set([
  'x', 'y', 'z',
  'minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ',
  'originX', 'originY', 'originZ',
  'centerX', 'centerY', 'centerZ',
  'planId',
]);

// Coordinate-free gameplay tools safe for cached local thought replay.
const REPLAYABLE_TOOLS = new Set([
  'collect_blocks',
  'mine_block',
  'excavate_pattern',
  'craft_item',
  'smelt_item',
  'equip_item',
  'unequip_item',
  'eat_food',
  'sleep_in_bed',
  'store_items',
  'retrieve_items',
  'return_to_base',
  'follow_player',
  'explore_area',
  'attack_entity',
  'hunt_food',
  'go_to_surface',
  'drop_items',
]);

const READ_ONLY_TOOLS = new Set([
  'get_player_status',
  'get_inventory',
  'look_around',
  'inspect_block',
  'inspect_blocks',
  'scan_structure',
  'find_nearest_block',
  'find_nearest_entity',
  'get_nearby_players',
  'recall_memory',
  'stop_current_task',
  'get_task_status',
  'list_build_generators',
  'inspect_build_area',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
  'get_villager_trades',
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

function extractPortableSteps(task, intent) {
  const history = Array.isArray(task?._toolHistory) ? task._toolHistory : [];
  if (history.length === 0) return [];

  const extracted = [];
  for (const entry of history) {
    if (!entry || entry.ok !== true) continue;
    const toolName = String(entry.name || '').trim();
    if (!toolName || READ_ONLY_TOOLS.has(toolName) || toolName === 'run_checklist') continue;
    if (!REPLAYABLE_TOOLS.has(toolName)) {
      // Non-replayable / coordinate-bound action found (e.g., move_to, place_block, edit_structure)
      return [];
    }

    const rawArgs = entry.args && typeof entry.args === 'object' ? entry.args : {};
    const args = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (!VOLATILE_ARG_KEYS.has(k) && v !== undefined) {
        args[k] = v;
      }
    }

    let countArgKey = null;
    if (intent.canParameterize && Number.isFinite(intent.count) && intent.count > 0) {
      if (Number.isFinite(args.count) && Math.abs(args.count - intent.count) <= 2) {
        countArgKey = 'count';
      } else if (Number.isFinite(args.maxCount) && Math.abs(args.maxCount - intent.count) <= 2) {
        countArgKey = 'maxCount';
      }
    }

    extracted.push({
      title: `${toolName.replace(/_/g, ' ')}${args.blockType || args.itemName ? ` (${args.blockType || args.itemName})` : ''}`,
      tool: toolName,
      args,
      countArgKey,
    });
  }

  return extracted.slice(0, 12);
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
    this.scope = `${config.minecraft?.host || 'local'}:${config.minecraft?.port || 25565}/${config.minecraft?.username || 'bot'}`;
  }

  isEnabled() {
    return Boolean(this.db && this.db.open && this.config?.ai?.localThoughtCache !== false);
  }

  saveFromTask(task, { durationMs = 0 } = {}) {
    if (!this.isEnabled() || !task?.instruction) return null;
    if (task.status !== 'completed') return null;

    const intent = parseThoughtIntent(task.instruction);
    if (!intent.cacheable || !intent.thoughtKey) return null;

    const verification = verifyTaskCompletion(task, { strictQuantity: true });
    if (!verification.verified) return null;

    const steps = extractPortableSteps(task, intent);
    if (steps.length === 0) return null;

    // Don't re-save when we merely replayed a local cache hit without new LLM thoughts
    if (task.progress?.localBrainUsed && task._toolHistory?.every((t) => t.ok)) {
      return this.recordOutcome(intent.thoughtKey, { ok: true, durationMs });
    }

    const startInv = task._startSnapshot?.inventoryCounts || {};
    const startTier = getBestPickaxeTier(startInv);
    const preconditions = {
      dimension: task._startSnapshot?.dimension || 'overworld',
      gameMode: task._startSnapshot?.gameMode ?? task.progress?.executionContext?.gameMode ?? null,
      ...(startTier ? { minPickaxeTier: startTier } : {}),
    };

    const rawThoughts = Array.isArray(task._thoughts) ? task._thoughts.filter(Boolean) : [];
    const thoughtSummary = rawThoughts.length > 0
      ? rawThoughts.slice(-2).join(' | ').slice(0, 320)
      : `Verified ${intent.kind} procedure: ${steps.map((s) => s.tool).join(' -> ')}`;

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
            @thought_summary, @steps_json, @preconditions_json, 1, 0,
            @avg_duration_ms, @last_used_at, @updated_at
          )
          ON CONFLICT(scope, thought_key) DO UPDATE SET
            instruction_sample = @instruction_sample,
            requested_count = COALESCE(@requested_count, brain_thought_processes.requested_count),
            thought_summary = @thought_summary,
            steps_json = @steps_json,
            preconditions_json = @preconditions_json,
            success_count = brain_thought_processes.success_count + 1,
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

  recordOutcome(thoughtKey, { ok, durationMs = 0 } = {}) {
    if (!this.isEnabled() || !thoughtKey) return null;
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.db
      .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
      .get(this.scope, thoughtKey);
    if (!existing) return null;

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
        .run(avgDuration, nowIso, nowIso, this.scope, thoughtKey);
    } else {
      this.db
        .prepare(`
          UPDATE brain_thought_processes
          SET fail_count = fail_count + 1, updated_at = ?
          WHERE scope = ? AND thought_key = ?
        `)
        .run(nowIso, this.scope, thoughtKey);
    }
    return this.db
      .prepare('SELECT * FROM brain_thought_processes WHERE scope = ? AND thought_key = ?')
      .get(this.scope, thoughtKey);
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
      const playerName = intent.target || (requestedBy && requestedBy !== 'terminal' && requestedBy !== 'dashboard' ? requestedBy : '');
      if (!playerName) return null;
      return {
        source: 'deterministic_fast_thought',
        thoughtKey: `fast:follow:${playerName.toLowerCase()}`,
        goalKind: 'follow',
        targetItem: playerName,
        thoughtSummary: `Follow player ${playerName} directly without waiting on API planning.`,
        successCount: 1,
        steps: [{ title: `Follow ${playerName}`, tool: 'follow_player', args: { playerName } }],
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
        const reliable = failCount < 2 || successCount >= failCount * 3;
        const preconditions = JSON.parse(row.preconditions_json || '{}');
        const actualDim = stateSnapshot?.dimension || 'overworld';
        const actualTier = getBestPickaxeTier(stateSnapshot?.inventoryCounts || {});
        const dimOk = !preconditions.dimension || preconditions.dimension === actualDim;
        const tierOk = meetsPickaxeTier(preconditions.minPickaxeTier, actualTier);
        const actualMode = stateSnapshot?.gameMode ?? null;
        const normalizeMode = mode => typeof mode === 'number' ? ['survival', 'creative', 'adventure', 'spectator'][mode] : mode;
        const modeOk = normalizeMode(preconditions.gameMode ?? null) === normalizeMode(actualMode);

        if (reliable && dimOk && tierOk && modeOk) {
          const parsedSteps = JSON.parse(row.steps_json || '[]');
          if (Array.isArray(parsedSteps) && parsedSteps.length > 0) {
            const adaptedSteps = parsedSteps.map((step) => {
              const args = { ...(step.args || {}) };
              if (step.countArgKey && Number.isFinite(intent.count) && intent.count > 0) {
                args[step.countArgKey] = intent.count;
              }
              return {
                title: step.title || step.tool,
                tool: step.tool,
                args,
              };
            });
            return {
              source: 'cached_thought_process',
              thoughtKey: row.thought_key,
              goalKind: row.goal_kind,
              targetItem: row.target_item,
              thoughtSummary: row.thought_summary,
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
