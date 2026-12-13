'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const SECTION_HEADERS = {
  summaries: '## Task Summaries & Checks',
  survival: '## Survival Lessons',
  shortcuts: '## Fast Shortcuts & Workflows',
  failures: '## Failures & Fixes',
  notes: '## World & Player Notes',
};

const HEADER_TO_CATEGORY = Object.fromEntries(
  Object.entries(SECTION_HEADERS).map(([k, v]) => [v.toLowerCase(), k])
);

const MAX_ENTRIES_PER_SECTION = 25;

function createEmptySections() {
  return {
    summaries: [],
    survival: [],
    shortcuts: [],
    failures: [],
    notes: [],
  };
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function normalizeEntryKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\[[^\]]+\]/g, '')
    .replace(/\(seen \d+x\)/g, '')
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim();
}

/**
 * Persistent Markdown auto-learning engine (`data/learnings.md`).
 * Records survival experiences, fast winning tool paths, and failure fixes
 * in a human-readable Markdown file, caches parsed entries in memory with mtime
 * watching, and retrieves only top relevant bullets per prompt to speed up
 * future LLM planning without bloating token size.
 */
const TRANSIENT_FOLIAGE = new Set([
  'dandelion',
  'poppy',
  'short_grass',
  'tall_grass',
  'fern',
  'azure_bluet',
  'oxeye_daisy',
  'blue_orchid',
  'allium',
  'cornflower',
  'lily_of_the_valley',
]);

class AutoLearner extends EventEmitter {
  constructor(mdPath, { enabled = true, llmReflectEnabled = undefined, openrouter = null, logger } = {}) {
    super();
    this.mdPath = path.resolve(mdPath || './data/learnings.md');
    this.enabled = enabled;
    this.openrouter = openrouter || null;
    this.llmReflectEnabled =
      llmReflectEnabled !== undefined
        ? Boolean(llmReflectEnabled)
        : Boolean(this.openrouter && process.env.NODE_ENV !== 'test');
    this.logger = logger;

    this._lastMtimeMs = -1;
    this._sections = createEmptySections();
    this._customSections = [];

    if (this.enabled) {
      this._ensureInitialized();
      this.reloadIfChanged();
    }
  }

  _ensureInitialized() {
    const dir = path.dirname(this.mdPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.mdPath)) {
      this._writeMarkdown();
    }
  }

  reloadIfChanged() {
    if (!this.enabled) return;
    if (!fs.existsSync(this.mdPath)) {
      this._ensureInitialized();
      return;
    }
    const stat = fs.statSync(this.mdPath);
    if (stat.mtimeMs === this._lastMtimeMs) return;

    const raw = fs.readFileSync(this.mdPath, 'utf8');
    this._parseMarkdown(raw);
    this._lastMtimeMs = stat.mtimeMs;
  }

  _parseMarkdown(raw) {
    const nextSections = createEmptySections();
    const customSections = [];

    let currentCategory = null;
    let currentCustom = null;

    for (const rawLine of String(raw || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('## ')) {
        const mapped = HEADER_TO_CATEGORY[line.toLowerCase()];
        if (mapped) {
          currentCategory = mapped;
          currentCustom = null;
        } else {
          currentCategory = null;
          currentCustom = { header: line, lines: [] };
          customSections.push(currentCustom);
        }
        continue;
      }

      if (currentCustom) {
        currentCustom.lines.push(rawLine);
        continue;
      }

      if (currentCategory && line.startsWith('- ')) {
        const body = line.slice(2).trim();
        if (!body || body.startsWith('_No ')) continue;

        const dateMatch = body.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/);
        const date = dateMatch ? dateMatch[1] : todayStamp();
        let text = dateMatch ? dateMatch[2] : body;

        const countMatch = text.match(/\s*\(seen (\d+)x\)\s*$/);
        const count = countMatch ? Number(countMatch[1]) : 1;
        if (countMatch) {
          text = text.slice(0, countMatch.index).trim();
        }

        nextSections[currentCategory].push({
          key: normalizeEntryKey(text),
          date,
          count,
          text,
        });
      }
    }

    this._sections = nextSections;
    this._customSections = customSections;
  }

  _writeMarkdown() {
    const lines = [
      '# Bot Auto-Learn Playbook',
      '',
      'Automatically maintained survival lessons, fast task shortcuts, failure fixes, and user notes.',
      'You can also edit this file directly or add rules with `/learn <note>`.',
      '',
    ];

    for (const [cat, header] of Object.entries(SECTION_HEADERS)) {
      lines.push(header);
      const items = this._sections[cat] || [];
      if (items.length === 0) {
        lines.push('- _No entries recorded yet._');
      } else {
        for (const item of items) {
          const suffix = item.count > 1 ? ` (seen ${item.count}x)` : '';
          lines.push(`- [${item.date}] ${item.text}${suffix}`);
        }
      }
      lines.push('');
    }

    for (const custom of this._customSections) {
      lines.push(custom.header);
      lines.push(...custom.lines);
      if (custom.lines.length === 0 || custom.lines[custom.lines.length - 1] !== '') {
        lines.push('');
      }
    }

    fs.writeFileSync(this.mdPath, lines.join('\n'), 'utf8');
    this._lastMtimeMs = fs.statSync(this.mdPath).mtimeMs;
  }

  /**
   * Add or deduplicate a learned bullet under a section and persist to disk.
   */
  recordLesson({ category = 'notes', key = null, text, emitLearned = true }) {
    if (!this.enabled) return null;
    const cleanText = String(text || '').replace(/[\r\n]+/g, ' ').trim();
    if (!cleanText) return null;

    this.reloadIfChanged();
    const targetCat = SECTION_HEADERS[category] ? category : 'notes';
    const normKey = key ? normalizeEntryKey(key) : normalizeEntryKey(cleanText);
    const list = this._sections[targetCat];

    const existingIdx = list.findIndex((item) => item.key === normKey);
    if (existingIdx >= 0) {
      const existing = list[existingIdx];
      existing.date = todayStamp();
      existing.count += 1;
      existing.text = cleanText;
      // Move most recently reinforced entry to top
      list.splice(existingIdx, 1);
      list.unshift(existing);
    } else {
      list.unshift({
        key: normKey,
        date: todayStamp(),
        count: 1,
        text: cleanText,
      });
      if (list.length > MAX_ENTRIES_PER_SECTION) {
        list.length = MAX_ENTRIES_PER_SECTION;
      }
    }

    this._writeMarkdown();
    const eventPayload = {
      category: targetCat,
      text: cleanText,
      reinforced: existingIdx >= 0,
      path: this.mdPath,
    };
    if (emitLearned) {
      this.emit('learned', eventPayload);
    }
    return { category: targetCat, text: cleanText, reinforced: existingIdx >= 0 };
  }

  /**
   * Record survival events (deaths, emergencies, attacker defense, food/flee).
   */
  observeSurvivalEvent({ type, health, food, position, attacker, actionTaken }) {
    if (!this.enabled) return;
    const posStr = position
      ? `(${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)})`
      : 'unknown pos';

    if (type === 'bot_death') {
      this.recordLesson({
        category: 'survival',
        key: `death ${posStr}`,
        text: `Died near ${posStr}. Be cautious returning there—equip armor/weapon, bring food, and avoid hazards.`,
      });
    } else if (type === 'survival_emergency') {
      const threat = attacker || 'hostile mob';
      this.recordLesson({
        category: 'survival',
        key: `emergency ${threat}`,
        text: `Survived low-HP emergency (${Math.round(health ?? 0)}/20) near ${posStr} (${threat}) by ${actionTaken || 'fleeing and eating'}.`,
      });
    } else if (type === 'combat_win' && attacker) {
      this.recordLesson({
        category: 'survival',
        key: `combat win ${attacker}`,
        text: `Handled ${attacker} threat using ${actionTaken || 'melee weapon + shield'}.`,
      });
    }
  }

  /**
   * Automatically capture fast tool shortcuts and failure fixes from live executions.
   */
  observeToolOutcome({ instruction, toolName, args, result }) {
    if (!this.enabled || !result) return;

    if (result.ok === false) {
      const code = result.errorCode || 'ERROR';
      if (code === 'INSUFFICIENT_TOOL_TIER') {
        this.recordLesson({
          category: 'failures',
          key: `tool tier ${args?.blockType || ''}`,
          text: `${result.error} — craft/equip the required pickaxe tier first before attempting to mine it.`,
        });
      } else if (code === 'HAZARD_DETECTED') {
        this.recordLesson({
          category: 'failures',
          key: `hazard ${result.error}`,
          text: `Mining safety: ${result.error}. Approach from another side or skip.`,
        });
      } else if (code === 'MISSING_BUILD_MATERIALS') {
        this.recordLesson({
          category: 'failures',
          key: `build materials ${args?.template || 'structure'}`,
          text: `Building "${args?.template || 'structure'}" requires gathering materials first (check inspect_build_area before build_blueprint).`,
        });
      }
      return;
    }

    // Record successful combat / survival tool patterns
    if (toolName === 'flee') {
      this.recordLesson({
        category: 'survival',
        key: 'flee base',
        text: 'When HP drops dangerously low, call flee immediately to return toward base before eating.',
      });
    } else if (toolName === 'attack_entity' && result.outcome === 'stopped_or_defeated') {
      this.observeSurvivalEvent({
        type: 'combat_win',
        attacker: result.target,
        actionTaken: 'attack_entity with equipped weapon/shield',
      });
    }
  }

  /**
   * Summarize, verify (check), and learn from every completed task.
   * Performs deterministic verification & local learning synchronously,
   * then optionally enriches insights via LLM post-task reflection.
   */
  observeTaskCompletion(task) {
    if (!this.enabled || !task || task.status !== 'completed') return null;

    const review = this._buildTaskReview(task);
    task.progress = {
      ...task.progress,
      review,
    };

    // Persist verified summary/check silently (terminal receives structured task_reviewed event)
    this.recordLesson({
      category: 'summaries',
      key: `summary ${review.goalPattern} ${todayStamp()}`,
      text: `[${review.verified.toUpperCase()}] ${review.summary} | Check: ${review.checkNote}`,
      emitLearned: false,
    });

    // 1. Learn fast winning workflow (filtered against noise / incomplete chest-open runs)
    if (
      review.actionTools.length > 0 &&
      !(
        review.actionTools.length === 1 &&
        review.actionTools[0].name === 'open_chest' &&
        /(store|deposit|empty|drop|remove)/.test(review.lowerInstr)
      )
    ) {
      const chain = review.actionTools
        .slice(0, 5)
        .map((t) => {
          const argSummary = t.args && Object.keys(t.args).length > 0
            ? JSON.stringify(t.args)
            : '';
          return `${t.name}(${argSummary})`;
        })
        .join(' -> ');

      this.recordLesson({
        category: 'shortcuts',
        key: `shortcut ${review.goalPattern}`,
        text: `For "${task.instruction}": fastest path was ${chain}${review.elapsedSec ? ` (${review.elapsedSec}s)` : ''}.`,
      });
    }

    // 2. Learn from recovered mid-task failures (what failed -> what fixed it)
    for (const rec of review.recoveredFailures) {
      this.recordLesson({
        category: 'failures',
        key: `recover ${rec.errorCode || rec.failedTool} ${rec.fixTool}`,
        text: `When "${rec.failedTool}" failed (${rec.errorCode || rec.error || 'error'}), fixed it by running ${rec.fixTool}(${rec.fixArgs ? JSON.stringify(rec.fixArgs) : ''}).`,
      });
    }

    // 3. Warn if a non-question task completed with 0 state-changing actions
    if (review.verified === 'warning') {
      this.recordLesson({
        category: 'failures',
        key: `no action check ${review.goalPattern}`,
        text: `Check caught "${task.instruction}" finishing with no action tools/deltas — execute concrete action tools and verify inventory/world state before completing.`,
      });
    }

    // 4. Capture survival experience if HP dropped or combat/food tools were needed
    if (review.hpDelta <= -4 || review.actionTools.some((t) => ['eat_food', 'hunt_food', 'flee'].includes(t.name))) {
      const survTools = review.actionTools
        .filter((t) => ['eat_food', 'hunt_food', 'flee', 'equip_weapon', 'attack_entity'].includes(t.name))
        .map((t) => t.name);
      this.recordLesson({
        category: 'survival',
        key: `task survival ${review.goalPattern}`,
        text: `During "${task.instruction}", maintained survival (HP delta ${review.hpDelta >= 0 ? `+${review.hpDelta}` : review.hpDelta}) using ${survTools.length > 0 ? survTools.join(' -> ') : 'cautious recovery'}.`,
      });
    }

    // 5. Capture chest / utility coordinates discovered or used during task
    for (const t of review.actionTools) {
      const chestPos = t.summary?.chestPosition;
      if (chestPos && Number.isFinite(chestPos.x)) {
        this.recordLesson({
          category: 'notes',
          key: `chest ${chestPos.x} ${chestPos.y} ${chestPos.z}`,
          text: `Verified working storage chest at (${chestPos.x}, ${chestPos.y}, ${chestPos.z}).`,
        });
        break;
      }
      if (t.name === 'place_block' && ['chest', 'furnace', 'crafting_table'].includes(String(t.args?.blockType || '').toLowerCase())) {
        this.recordLesson({
          category: 'notes',
          key: `utility ${t.args.blockType} ${t.args.x} ${t.args.y} ${t.args.z}`,
          text: `Placed ${t.args.blockType} at (${t.args.x}, ${t.args.y}, ${t.args.z}).`,
        });
      }
    }

    this.emit('task_reviewed', {
      source: 'local',
      instruction: task.instruction,
      verified: review.verified,
      summary: review.summary,
      checkNote: review.checkNote,
      elapsedSec: review.elapsedSec,
      deltas: review.deltas,
    });

    // Optional async LLM reflection for non-trivial gameplay tasks
    const isTrivialChatOnly =
      review.actionTools.length === 1 && review.actionTools[0].name === 'send_chat';
    if (
      this.llmReflectEnabled &&
      this.openrouter &&
      review.actionTools.length > 0 &&
      !isTrivialChatOnly
    ) {
      return this._reflectWithLLM(task, review).catch((err) => {
        if (this.logger) {
          this.logger.debug(`Post-task LLM reflection skipped: ${err.message}`);
        }
        return review;
      });
    }

    return review;
  }

  /**
   * Learn from failed tasks (excluding transient auth/rate-limit API failures).
   */
  observeTaskFailure(task) {
    if (!this.enabled || !task || task.status !== 'failed') return null;
    const ignoredCodes = new Set([
      'MISSING_API_KEY',
      'INVALID_API_KEY',
      'INSUFFICIENT_CREDITS',
      'MISSING_MODEL',
      'RATE_LIMITED',
      'CANCELLED',
    ]);
    if (task.errorCode && ignoredCodes.has(task.errorCode)) return null;

    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const lastFailed = [...history].reverse().find((t) => t.ok === false);
    const goalPattern = normalizeEntryKey(task.instruction).replace(/\b\d+\b/g, '<n>').slice(0, 50);

    const detail = lastFailed
      ? `${lastFailed.name} failed (${lastFailed.errorCode || lastFailed.error || 'error'})`
      : task.errorMessage || 'execution failed';

    return this.recordLesson({
      category: 'failures',
      key: `task fail ${goalPattern} ${task.errorCode || lastFailed?.errorCode || 'err'}`,
      text: `Task "${task.instruction}" failed: ${detail} — check prerequisites/location before retrying.`,
    });
  }

  _buildTaskReview(task) {
    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const lowerInstr = String(task.instruction || '').toLowerCase();
    const metaTools = new Set([
      'get_player_status',
      'get_inventory',
      'look_around',
      'inspect_block',
      'get_recent_chat',
      'recall_memory',
      'remember_fact',
      'save_skill',
      'stop_current_task',
      'get_task_status',
    ]);
    const hasMemorySave = history.some((t) => t.ok && (t.name === 'save_skill' || t.name === 'remember_fact'));

    const actionTools = history.filter((t) => {
      if (!t.ok || metaTools.has(t.name)) return false;
      if (t.name === 'place_block') {
        const blk = String(t.args?.blockType || '').toLowerCase();
        if (TRANSIENT_FOLIAGE.has(blk) && !lowerInstr.includes(blk)) {
          return false;
        }
      }
      return true;
    });

    // Only pair a failed tool with a CAUSALLY related fix (never unrelated actions like eat_food after mine_block failure)
    const CAUSAL_FIX_BY_ERROR = {
      INSUFFICIENT_TOOL_TIER: new Set(['craft_item', 'plan_crafting_dependencies', 'equip_item', 'retrieve_items', 'smelt_item']),
      MISSING_INGREDIENTS: new Set(['collect_blocks', 'craft_item', 'smelt_item', 'retrieve_items', 'mine_block', 'open_chest']),
      ITEM_NOT_IN_INVENTORY: new Set(['unequip_item', 'collect_blocks', 'collect_items', 'craft_item', 'smelt_item', 'retrieve_items', 'place_block']),
      MISSING_ITEM: new Set(['unequip_item', 'collect_blocks', 'collect_items', 'craft_item', 'smelt_item', 'retrieve_items', 'place_block']),
      CHEST_NOT_FOUND: new Set(['craft_item', 'place_block', 'move_to', 'explore_area']),
      MISSING_BUILD_MATERIALS: new Set(['collect_blocks', 'craft_item', 'smelt_item', 'retrieve_items']),
      NO_WEAPON_AVAILABLE: new Set(['craft_item', 'equip_item', 'equip_weapon', 'retrieve_items']),
      NO_FOOD_IN_INVENTORY: new Set(['hunt_food', 'collect_items', 'retrieve_items', 'smelt_item', 'craft_item']),
      UNSAFE_FOOD: new Set(['hunt_food', 'collect_items', 'retrieve_items', 'smelt_item', 'craft_item']),
      BLOCK_NOT_FOUND: new Set(['move_to', 'explore_area', 'find_nearest_block', 'collect_blocks', 'mine_block']),
      RESOURCE_NOT_FOUND: new Set(['move_to', 'explore_area', 'find_nearest_block', 'collect_blocks', 'mine_block']),
      TOO_FAR: new Set(['move_to', 'place_block']),
      TARGET_TOO_FAR: new Set(['move_to', 'place_block']),
      BREAK_NOT_PERMITTED: new Set(['mine_block']),
      CRITICAL_HEALTH: new Set(['flee', 'eat_food', 'hunt_food', 'equip_weapon', 'move_to']),
      HAZARD_DETECTED: new Set(['flee', 'move_to', 'explore_area']),
    };
    const CAUSAL_FIX_BY_FAILED_TOOL = {
      mine_block: new Set(['move_to', 'place_block', 'craft_item', 'equip_item', 'mine_block', 'collect_blocks']),
      collect_blocks: new Set(['move_to', 'explore_area', 'craft_item', 'equip_item', 'collect_blocks']),
      smelt_item: new Set(['place_block', 'craft_item', 'collect_blocks', 'retrieve_items', 'smelt_item']),
      place_block: new Set(['move_to', 'collect_blocks', 'retrieve_items', 'place_block']),
      hunt_food: new Set(['explore_area', 'move_to', 'hunt_food']),
      follow_player: new Set(['move_to', 'follow_player']),
      attack_entity: new Set(['move_to', 'equip_weapon', 'attack_entity']),
      eat_food: new Set(['hunt_food', 'smelt_item', 'retrieve_items']),
      store_items: new Set(['unequip_item', 'place_block', 'move_to', 'store_items']),
      drop_items: new Set(['unequip_item', 'drop_items']),
    };
    const NEVER_CAUSAL_FIX = new Set(['eat_food', 'send_chat', 'get_nearby_players', 'remember_fact', 'save_skill', 'recall_memory']);

    const isValidRecoveryFix = (failedEntry, candidate) => {
      if (!candidate || candidate.ok !== true || metaTools.has(candidate.name)) return false;
      if (NEVER_CAUSAL_FIX.has(candidate.name) && failedEntry.errorCode !== 'CRITICAL_HEALTH') {
        return false;
      }
      const allowedByCode = failedEntry.errorCode ? CAUSAL_FIX_BY_ERROR[failedEntry.errorCode] : null;
      if (allowedByCode) {
        return allowedByCode.has(candidate.name);
      }
      const allowedByTool = CAUSAL_FIX_BY_FAILED_TOOL[failedEntry.name];
      if (allowedByTool) {
        return allowedByTool.has(candidate.name);
      }
      return false;
    };

    const recoveredFailures = [];
    for (let i = 0; i < history.length; i += 1) {
      const entry = history[i];
      if (entry.ok !== false || metaTools.has(entry.name)) continue;
      const fix = history.slice(i + 1).find((next) => isValidRecoveryFix(entry, next));
      if (fix) {
        recoveredFailures.push({
          failedTool: entry.name,
          errorCode: entry.errorCode || null,
          error: entry.error || null,
          fixTool: fix.name,
          fixArgs: fix.args && Object.keys(fix.args).length > 0 ? fix.args : null,
        });
      }
    }

    const deltas = [];
    const startInv = task._startSnapshot?.inventoryCounts || {};
    const endInv = task._endSnapshot?.inventoryCounts || {};
    const allItems = new Set([...Object.keys(startInv), ...Object.keys(endInv)]);
    for (const item of allItems) {
      const diff = (endInv[item] || 0) - (startInv[item] || 0);
      if (diff !== 0) {
        deltas.push(`${diff > 0 ? '+' : ''}${diff} ${item}`);
      }
    }

    const startEq = task._startSnapshot?.equipped || {};
    const endEq = task._endSnapshot?.equipped || {};
    for (const slot of ['offHand', 'head', 'torso', 'legs', 'feet']) {
      if ((startEq[slot] || null) !== (endEq[slot] || null)) {
        if (endEq[slot]) {
          deltas.push(`equipped ${slot}:${endEq[slot]}`);
        } else {
          deltas.push(`unequipped ${slot}:${startEq[slot]}`);
        }
      }
    }

    const hpDelta =
      task._startSnapshot && task._endSnapshot
        ? Math.round((task._endSnapshot.health - task._startSnapshot.health) * 10) / 10
        : 0;

    const elapsedSec = task.createdAt
      ? ((Date.now() - Date.parse(task.createdAt)) / 1000).toFixed(1)
      : null;
    const goalPattern = normalizeEntryKey(task.instruction).replace(/\b\d+\b/g, '<n>').slice(0, 60);

    const isQuestionOnly = /^(what|where|check|list|status|inv|how many|tell|show|who)\b/i.test(lowerInstr.trim());
    const deltaSummary = deltas.slice(0, 6).join(', ');
    let verified = 'verified';
    let checkNote = `Verified: ${actionTools.length} action(s) succeeded${deltaSummary ? `; changes: ${deltaSummary}` : '.'}`;

    if (actionTools.length === 0 && deltas.length === 0 && !isQuestionOnly && !hasMemorySave && history.length > 0) {
      verified = 'warning';
      checkNote = 'Warning: completed without state-changing gameplay tools or item deltas.';
    } else if (actionTools.length === 0 && history.length === 0 && !isQuestionOnly) {
      verified = 'warning';
      checkNote = 'Warning: completed without calling any gameplay tools; verify in-game.';
    } else if (hasMemorySave && actionTools.length === 0) {
      verified = 'verified';
      checkNote = 'Verified: updated bot skills/memory playbook.';
    } else if (
      /(store|deposit|empty|drop|remove)/.test(lowerInstr) &&
      actionTools.length === 1 &&
      actionTools[0].name === 'open_chest' &&
      deltas.length === 0
    ) {
      verified = 'warning';
      checkNote = 'Warning: opened chest without calling store_items/drop_items or modifying inventory.';
    } else if (recoveredFailures.length > 0) {
      verified = 'verified_after_recovery';
      checkNote = `Verified after recovering from ${recoveredFailures.length} error(s)${deltaSummary ? `; changes: ${deltaSummary}` : '.'}`;
    }

    const toolList = actionTools.slice(0, 5).map((t) => t.name).join(' -> ') || 'read-only/response';
    const summaryParts = [
      `"${task.instruction}"${elapsedSec ? ` (${elapsedSec}s)` : ''}: ${toolList}`,
      deltaSummary ? `changes: ${deltaSummary}` : '',
      task.resultSummary ? `outcome: ${String(task.resultSummary).replace(/\s+/g, ' ').slice(0, 110)}` : '',
    ].filter(Boolean);

    return {
      instruction: task.instruction,
      lowerInstr,
      goalPattern,
      elapsedSec,
      actionTools,
      recoveredFailures,
      deltas,
      hpDelta,
      verified,
      checkNote,
      summary: summaryParts.join(' | '),
    };
  }

  async _reflectWithLLM(task, review) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const compactTrace = (task._toolHistory || []).slice(-12).map((t) => ({
        tool: t.name,
        args: t.args || {},
        ok: t.ok,
        ...(t.errorCode ? { errorCode: t.errorCode } : {}),
        ...(t.summary ? { result: t.summary } : {}),
      }));

      const completion = await this.openrouter.chatCompletion({
        messages: [
          {
            role: 'system',
            content:
              'You review completed Minecraft bot runs. Respond ONLY with a raw JSON object: {"summary":"1 short sentence","check":"verification verdict and any missed edge case","lessons":[{"category":"shortcuts|failures|survival|notes","key":"short topic key","text":"one concrete actionable rule"}]}. Max 2 lessons. No markdown fences.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              instruction: task.instruction,
              outcome: task.resultSummary || '',
              elapsedSec: review.elapsedSec,
              deltas: review.deltas.slice(0, 8),
              localCheck: review.checkNote,
              trace: compactTrace,
            }),
          },
        ],
        maxTokens: 280,
        temperature: 0.1,
        abortSignal: controller.signal,
      });

      const parsed = this._extractJson(completion?.content || '');
      if (!parsed || typeof parsed !== 'object') return review;

      const aiSummary = String(parsed.summary || '').trim().slice(0, 220);
      const aiCheck = String(parsed.check || '').trim().slice(0, 180);
      const rawLessons = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, 2) : [];

      if (aiSummary || aiCheck) {
        this.recordLesson({
          category: 'summaries',
          key: `summary ${review.goalPattern} ${todayStamp()}`,
          text: `[AI REVIEW] ${aiSummary || review.summary} | Check: ${aiCheck || review.checkNote}`,
          emitLearned: false,
        });
      }

      const savedLessons = [];
      for (const item of rawLessons) {
        if (!item || !item.text) continue;
        const cat = ['shortcuts', 'failures', 'survival', 'notes'].includes(item.category)
          ? item.category
          : 'notes';
        const saved = this.recordLesson({
          category: cat,
          key: item.key ? `ai ${item.key}` : null,
          text: String(item.text).slice(0, 220),
          emitLearned: true,
        });
        if (saved) savedLessons.push(saved);
      }

      this.emit('task_reviewed', {
        source: 'ai',
        instruction: task.instruction,
        summary: aiSummary || review.summary,
        checkNote: aiCheck || review.checkNote,
        lessonsLearned: savedLessons,
      });

      return review;
    } finally {
      clearTimeout(timer);
    }
  }

  _extractJson(text) {
    if (!text || typeof text !== 'string') return null;
    const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch (_err) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(cleaned.slice(start, end + 1));
        } catch (_inner) {
          return null;
        }
      }
      return null;
    }
  }

  /**
   * Retrieve only the most relevant lessons for the current prompt so
   * token usage stays compact and planning stays fast.
   */
  getRelevantLearnings(query = '', limit = 5) {
    if (!this.enabled) return [];
    this.reloadIfChanged();

    const queryTokens = tokenize(query);
    const scored = [];

    const categoryWeights = {
      shortcuts: 4,
      failures: 3,
      survival: 3,
      notes: 3,
      summaries: 2,
    };

    for (const [cat, entries] of Object.entries(this._sections)) {
      for (const entry of entries) {
        const textLower = entry.text.toLowerCase();
        let matchScore = 0;
        for (const t of queryTokens) {
          if (textLower.includes(t)) matchScore += 4;
        }
        // Always allow high-frequency survival rules & user notes a small baseline score
        const baseScore =
          (categoryWeights[cat] || 1) +
          Math.min(4, entry.count - 1) +
          (cat === 'survival' || cat === 'notes' ? 2 : 0);

        if (matchScore > 0 || cat === 'survival' || cat === 'notes') {
          scored.push({
            category: cat,
            text: `[${cat}] ${entry.text}`,
            score: matchScore * 2 + baseScore,
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.text);
  }

  getAllSections() {
    this.reloadIfChanged();
    return {
      path: this.mdPath,
      sections: this._sections,
    };
  }
}

module.exports = {
  AutoLearner,
  SECTION_HEADERS,
};
