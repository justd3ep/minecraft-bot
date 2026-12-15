'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getStructureObjective, getTaskStructureObjective, getStructureCompletionIssue } = require('../ai/objective');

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

const VOLATILE_ARG_KEYS = new Set([
  'x', 'y', 'z',
  'minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ',
  'originX', 'originY', 'originZ',
  'centerX', 'centerY', 'centerZ',
  'planId',
  'projectId', 'componentId',
]);

function stripVolatileArgs(args) {
  if (!args || typeof args !== 'object') return null;
  if (Array.isArray(args)) return args.map(v => v && typeof v === 'object' ? stripVolatileArgs(v) : v).filter(v => v !== null);
  const cleaned = {};
  for (const [k, v] of Object.entries(args)) {
    if (!VOLATILE_ARG_KEYS.has(k) && v !== undefined) {
      const value = v && typeof v === 'object' ? stripVolatileArgs(v) : v;
      if (value !== null) cleaned[k] = value;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

const RECOVERY_COMPATIBLE_FIXES = {
  INSUFFICIENT_TOOL_TIER: new Set(['craft_item', 'equip_item', 'collect_blocks', 'smelt_item']),
  MISSING_INGREDIENTS: new Set(['collect_blocks', 'craft_item', 'smelt_item', 'mine_block', 'store_items', 'open_chest']),
  CRAFTING_TABLE_REQUIRED: new Set(['craft_item', 'collect_blocks', 'place_block']),
  FURNACE_REQUIRED: new Set(['craft_item', 'collect_blocks', 'smelt_item', 'place_block']),
  MISSING_FUEL: new Set(['collect_blocks', 'craft_item', 'smelt_item', 'store_items']),
  MISSING_SMELT_INPUT: new Set(['collect_blocks', 'mine_block', 'store_items']),
  MISSING_BUILD_MATERIALS: new Set(['collect_blocks', 'craft_item', 'smelt_item', 'store_items']),
  NO_REACHABLE_BLOCKS: new Set(['explore_area', 'return_to_base']),
  NO_MORE_REACHABLE_BLOCKS: new Set(['explore_area', 'return_to_base']),
  RESOURCE_NOT_FOUND: new Set(['explore_area', 'return_to_base']),
  BLOCK_NOT_FOUND: new Set(['explore_area', 'return_to_base']),
  INVENTORY_FULL: new Set(['store_items', 'drop_items', 'return_to_base']),
  NO_REFERENCE_BLOCK: new Set(['place_block', 'edit_structure', 'move_to']),
  POSITION_OCCUPIED: new Set(['place_block', 'edit_structure', 'move_to']),
  POSITION_OCCUPIED_BY_BOT: new Set(['place_block', 'move_to']),
  CLEARING_BLOCKED: new Set(['edit_structure', 'mine_block', 'clear_area']),
  DOOR_SUPPORT_INVALID: new Set(['edit_structure', 'place_block']),
  DOOR_HEADROOM_BLOCKED: new Set(['edit_structure', 'place_block', 'mine_block']),
  PROJECT_BLOCK_CONFLICT: new Set(['clear_area', 'edit_structure', 'mine_block', 'continue_project']),
  PROJECT_DESIGN_LOCKED: new Set(['continue_project', 'edit_structure']),
  STRUCTURE_EDIT_INCOMPLETE: new Set(['edit_structure', 'place_block', 'mine_block', 'move_to']),
  BUILD_INCOMPLETE: new Set(['continue_project', 'edit_structure', 'place_block', 'mine_block']),
  NO_PATH: new Set(['move_to', 'follow_player']),
};

function isCompatibleRecoveryFix(failedEntry, fixEntry) {
  if (!failedEntry || !fixEntry) return false;
  const code = String(failedEntry.errorCode || '').trim();
  if (code === 'TOOL_TIMEOUT' || code === 'NAVIGATION_TIMEOUT' || code === 'MAX_MINING_DURATION_EXCEEDED') {
    return false; // Timeouts on a single coordinate do not generalize into another tool rule
  }
  if (failedEntry.name === 'explore_area' && fixEntry.name === 'move_to') {
    return false;
  }
  const allowedFixes = RECOVERY_COMPATIBLE_FIXES[code];
  if (!allowedFixes) return false;
  return allowedFixes.has(fixEntry.name);
}

function isStaleOrNoisyLesson(category, text) {
  const s = String(text || '');
  if (/openrouter rejected request|nous api rejected request|missing tags|rate limit exceeded/i.test(s)) {
    return true;
  }
  if (
    category === 'failures' &&
    /^when\s+"(?:collect_blocks|explore_area|mine_block|find_nearest_block|run_checklist)"\s+failed.*fixed it by running\s+(?:mine_block|move_to|scan_structure|craft_item)\([^)]*"x"\s*:/i.test(s)
  ) {
    return true;
  }
  return false;
}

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

function stemToken(word) {
  const w = String(word || '').toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
}

function parseDeathCoords(text) {
  const m = String(text || '').trim().match(/^Died near \((-?\d+),\s*(-?\d+),\s*(-?\d+)\)/i);
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
}

function extractSemanticSignature(text) {
  const clean = String(text || '').trim();
  const shortcutMatch = clean.match(/^For "([^"]+)":/i);
  if (shortcutMatch) return `shortcut:${normalizeEntryKey(shortcutMatch[1]).replace(/\b\d+\b/g, '<n>')}`;
  const recoverMatch = clean.match(/^When "([^"]+)" failed \(([^)]+)\), fixed it by running ([^(]+)\(/i);
  if (recoverMatch) return `recover:${recoverMatch[1].toLowerCase()}:${recoverMatch[2].toLowerCase()}:${recoverMatch[3].trim().toLowerCase()}`;
  const summaryMatch = clean.match(/^\[(?:AI REVIEW|VERIFIED[^\]]*|WARNING)\]\s*"([^"]+)"/i);
  if (summaryMatch) return `summary:${normalizeEntryKey(summaryMatch[1]).replace(/\b\d+\b/g, '<n>')}`;
  return null;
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

        // Old versions learned navigation/inspection as successful repairs, or obsolete pre-merge errors.
        if (currentCategory === 'failures' && /(?:EXACT_BUILD_PLAN_REQUIRED|REPAIR_NEEDS_DESIGN|Box fills and bulk clearing are disabled)/i.test(text)) {
          continue;
        }
        if (isStaleOrNoisyLesson(currentCategory, text)) {
          continue;
        }
        const shortcut = text.match(/^For "([^"]+)": fastest path was (.*)$/i);
        if (
          currentCategory === 'shortcuts' &&
          shortcut &&
          getStructureObjective(shortcut[1]) &&
          !/\b(edit_structure|add_upper_floor|build_blueprint|build_schematic|place_block)\(/.test(shortcut[2])
        ) {
          continue;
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
    if (isStaleOrNoisyLesson(targetCat, cleanText)) return null;
    const normKey = key ? normalizeEntryKey(key) : normalizeEntryKey(cleanText);
    const normFull = normalizeEntryKey(cleanText);
    const semSig = extractSemanticSignature(cleanText);
    const deathCoords = parseDeathCoords(cleanText);
    const list = this._sections[targetCat];

    const existingIdx = list.findIndex((item) => {
      if (item.key === normKey || item.key === normFull) return true;
      if (normalizeEntryKey(item.text) === normFull) return true;
      if (semSig && extractSemanticSignature(item.text) === semSig) return true;
      if (deathCoords) {
        const itemDeath = parseDeathCoords(item.text);
        if (itemDeath && Math.hypot(deathCoords.x - itemDeath.x, deathCoords.z - itemDeath.z) <= 24) {
          return true;
        }
      }
      return false;
    });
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
      } else if (code === 'NO_REACHABLE_BLOCKS' || code === 'RESOURCE_NOT_FOUND') {
        this.recordLesson({
          category: 'failures',
          key: `unreachable ${args?.blockType || 'resource'}`,
          text: `When collect_blocks returns ${code} for "${args?.blockType || 'resource'}", call explore_area(distance=32) to move to new terrain instead of retrying the same spot.`,
        });
      } else if (code === 'MISSING_INGREDIENTS') {
        this.recordLesson({
          category: 'failures',
          key: `missing ingredients ${args?.itemName || ''}`,
          text: `Check plan_crafting_dependencies and gather missing ingredients (1 log = 4 planks, 2 planks = 4 sticks) before calling craft_item("${args?.itemName || 'item'}").`,
        });
      } else if (code === 'INVENTORY_FULL') {
        this.recordLesson({
          category: 'failures',
          key: 'inventory full',
          text: 'When inventory is full, return_to_base and call store_items(itemName="excess") before gathering more blocks.',
        });
      } else if (code === 'CRAFTING_TABLE_REQUIRED') {
        this.recordLesson({
          category: 'failures',
          key: 'crafting table required',
          text: 'Craft or place a crafting_table (4 planks) before running 3x3 craft_item recipes.',
        });
      } else if (code === 'FURNACE_REQUIRED' || code === 'MISSING_FUEL') {
        this.recordLesson({
          category: 'failures',
          key: `smelt prereq ${code.toLowerCase()}`,
          text: 'Ensure a furnace (8 cobblestone) and fuel (coal, charcoal, or planks/logs) exist in inventory before calling smelt_item.',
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

    // 1. Learn fast winning workflow strictly from clean, low-damage, verified runs
    if (
      review.verified === 'verified' &&
      review.hpDelta > -4 &&
      review.actionTools.length > 0 &&
      review.actionTools.length <= 6 &&
      !(
        review.actionTools.length === 1 &&
        review.actionTools[0].name === 'open_chest' &&
        /(store|deposit|empty|drop|remove)/.test(review.lowerInstr)
      )
    ) {
      const chain = review.actionTools
        .slice(0, 5)
        .map((t) => {
          const safeArgs = stripVolatileArgs(t.args);
          const argSummary = safeArgs ? JSON.stringify(safeArgs) : '';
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
        text: `Check caught "${task.instruction}" finishing without a verified objective result — ${review.checkNote}`,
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

    // Optional async LLM reflection for non-trivial gameplay tasks (skip when provider is rate-limited/on cooldown)
    const isTrivialChatOnly =
      review.actionTools.length === 1 && review.actionTools[0].name === 'send_chat';
    const activeProvider = typeof this.openrouter?.getProvider === 'function' ? this.openrouter.getProvider() : null;
    const providerOnCooldown =
      activeProvider &&
      (this.openrouter?._providerCooldownUntil?.[activeProvider] || 0) > Date.now();
    const locallyVerifiedConstruction = getTaskStructureObjective(task) && !getStructureCompletionIssue(task);
    if (
      this.llmReflectEnabled &&
      this.openrouter &&
      review.verified.startsWith('verified') &&
      !locallyVerifiedConstruction &&
      review.actionTools.length > 0 &&
      !isTrivialChatOnly &&
      !providerOnCooldown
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
   * Learn from failed tasks (excluding API, auth, rate-limit, and cancellation failures).
   */
  observeTaskFailure(task) {
    if (!this.enabled || !task || task.status !== 'failed') return null;
    const ignoredCodes = new Set([
      'MISSING_API_KEY',
      'INVALID_API_KEY',
      'INSUFFICIENT_CREDITS',
      'MISSING_MODEL',
      'RATE_LIMITED',
      'BAD_REQUEST',
      'INVALID_PROVIDER',
      'TIMEOUT',
      'NETWORK_ERROR',
      'PROVIDER_ERROR',
      'SERVER_ERROR',
      'MALFORMED_RESPONSE',
      'READ_ERROR',
      'HTTP_ERROR',
      'CANCELLED',
      'TASK_REQUEST_LIMIT',
      'MODEL_OUTPUT_LIMIT',
    ]);
    if (task.errorCode && ignoredCodes.has(task.errorCode)) return null;
    if (
      /openrouter|nous api|rejected request|rate limit|api key|missing tags|task limit of \d+ ai requests|box fills and bulk clearing are disabled/i.test(
        String(task.errorMessage || '')
      )
    ) {
      return null;
    }

    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const lastFailed = [...history].reverse().find((t) => t.ok === false);
    if (task.errorCode === 'NO_PROGRESS' && (!lastFailed || ignoredCodes.has(lastFailed.errorCode))) {
      return null;
    }
    const goalPattern = normalizeEntryKey(task.instruction).replace(/\b\d+\b/g, '<n>').slice(0, 50);

    const sanitizeErrorDetail = (msg) =>
      String(msg || '')
        .replace(/\bat\s*\(\s*-?\d+\s*,\s*-?\d+\s*,\s*-?\d+\s*\)/gi, 'at <pos>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);

    const detail = lastFailed
      ? `${lastFailed.name} failed (${lastFailed.errorCode || 'error'})${lastFailed.error ? `: ${sanitizeErrorDetail(lastFailed.error)}` : ''}`
      : sanitizeErrorDetail(task.errorMessage) || 'execution failed';

    return this.recordLesson({
      category: 'failures',
      key: `task fail ${lastFailed ? `${lastFailed.name} ${lastFailed.errorCode || 'err'}` : `${goalPattern} ${task.errorCode || 'err'}`}`,
      text: `Task "${task.instruction}" failed: ${detail} — check prerequisites/location before retrying.`,
    });
  }

  _buildTaskReview(task) {
    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const lowerInstr = String(task.instruction || '').toLowerCase();
    const skippedReadOnly = new Set([
      'get_player_status',
      'get_inventory',
      'look_around',
      'inspect_block',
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
      'inspect_blocks',
    ]);

    const actionTools = history.filter((t) => {
      if (!t.ok || skippedReadOnly.has(t.name)) return false;
      if (t.name === 'place_block') {
        const blk = String(t.args?.blockType || '').toLowerCase();
        if (TRANSIENT_FOLIAGE.has(blk) && !lowerInstr.includes(blk)) {
          return false;
        }
      }
      return true;
    });

    // Pair mid-task tool errors with the subsequent constructive recovery tool (never blind retries or unrelated tools)
    const nonRecoveryTools = new Set([
      'send_chat',
      'remember_fact',
      'recall_memory',
      'get_nearby_players',
      'find_nearest_block',
      'find_nearest_entity',
      'stop_following',
      'save_location',
      'get_task_status',
      'stop_current_task',
    ]);
    const recoveredFailures = [];
    for (let i = 0; i < history.length; i += 1) {
      const entry = history[i];
      if (entry.ok !== false) continue;
      if (entry.errorCode === 'FOOD_FULL' || entry.errorCode === 'CANCELLED') continue;
      const fix = history.slice(i + 1, i + 4).find((next) => {
        if (!next.ok || skippedReadOnly.has(next.name) || nonRecoveryTools.has(next.name)) return false;
        // Ignore retrying the exact same tool (especially with identical args), which would teach a loop
        if (next.name === entry.name) return false;
        return isCompatibleRecoveryFix(entry, next);
      });
      if (fix) {
        const cleanFixArgs = stripVolatileArgs(fix.args);
        recoveredFailures.push({
          failedTool: entry.name,
          errorCode: entry.errorCode || null,
          error: entry.error || null,
          fixTool: fix.name,
          fixArgs: cleanFixArgs,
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

    const isQuestionOnly = !getStructureObjective(task.instruction) &&
      /^(what|where|check|list|status|inv|how many|tell|show|who)\b/i.test(lowerInstr.trim());
    const deltaSummary = deltas.slice(0, 6).join(', ');
    let verified = 'verified';
    let checkNote = `Verified: ${actionTools.length} action(s) succeeded${deltaSummary ? `; changes: ${deltaSummary}` : '.'}`;

    const structureIssue = getStructureCompletionIssue(task);
    if (structureIssue) {
      verified = 'warning';
      checkNote = `Warning: ${structureIssue} Movement, scans, and checklist wrappers are not construction evidence.`;
    } else if (actionTools.length === 0 && deltas.length === 0 && !isQuestionOnly && history.length > 0) {
      verified = 'warning';
      checkNote = 'Warning: completed without state-changing gameplay tools or item deltas.';
    } else if (actionTools.length === 0 && history.length === 0 && !isQuestionOnly) {
      verified = 'warning';
      checkNote = 'Warning: completed without calling any gameplay tools; verify in-game.';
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
    const timer = setTimeout(() => controller.abort(), 25000);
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
  getRelevantLearnings(query = '', limit = 5, { stateSnapshot = null } = {}) {
    if (!this.enabled) return [];
    this.reloadIfChanged();

    const lowerQuery = String(query || '').toLowerCase();
    const queryTokens = tokenize(query);
    const mentionsDeath = /\b(death|die|died|corpse|grave|hazard|recover)\b/i.test(lowerQuery);
    const scored = [];

    const categoryWeights = {
      shortcuts: 4,
      failures: 3,
      survival: 3,
      notes: 3,
      summaries: 2,
    };

    for (const [cat, entries] of Object.entries(this._sections)) {
      if (cat === 'summaries') continue;
      for (const entry of entries) {
        if (isStaleOrNoisyLesson(cat, entry.text)) {
          continue;
        }
        // Markdown lessons are portable, unlike coordinates/plan IDs from an
        // unscoped historical server. Keep those in scoped SQLite projects.
        if (/"(?:x|y|z|min[XYZ]|max[XYZ]|origin[XYZ]|center[XYZ])"\s*:\s*-?\d|"(?:planId|projectId)"\s*:|\bat\s*\(?-?\d+\s*,\s*-?\d+\s*,\s*-?\d+/i.test(entry.text)) continue;
        if ((stateSnapshot?.gameMode === 'creative' || stateSnapshot?.gameMode === 1) &&
            (cat === 'survival' || /\b(?:collect_blocks|craft_item|smelt_item|hunt_food|eat_food)\(/.test(entry.text))) continue;
        const textLower = entry.text.toLowerCase();
        const entryStems = new Set(tokenize(entry.text).flatMap((t) => [t, stemToken(t)]));
        let matchScore = 0;
        for (const t of queryTokens) {
          const stem = stemToken(t);
          if (textLower.includes(t) || entryStems.has(t) || (stem.length >= 3 && entryStems.has(stem))) {
            matchScore += 4;
          }
        }
        const isDeathNote = /^died near\b/i.test(entry.text);
        const includeFailureFallback =
          cat === 'failures' &&
          (entry.count >= 2 || stateSnapshot?.gameMode === 'creative' || stateSnapshot?.gameMode === 1);
        const baseScore =
          (categoryWeights[cat] || 1) +
          Math.min(4, entry.count - 1) +
          (cat === 'survival' || cat === 'notes' ? 2 : 0) -
          (cat === 'failures' && matchScore === 0 ? 2 : 0) -
          (isDeathNote && !mentionsDeath ? 2 : 0);

        if (matchScore > 0 || cat === 'survival' || cat === 'notes' || includeFailureFallback) {
          scored.push({
            category: cat,
            isDeathNote,
            text: `[${cat}] ${entry.text}`,
            score: matchScore * 2 + baseScore,
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);

    // Prevent repetitive "Died near ..." entries from crowding out actionable shortcuts & fixes
    const selected = [];
    let deathNotesIncluded = 0;
    const maxDeathNotes = mentionsDeath ? 3 : 1;
    for (const item of scored) {
      if (selected.length >= limit) break;
      if (item.isDeathNote) {
        if (deathNotesIncluded >= maxDeathNotes) continue;
        deathNotesIncluded += 1;
      }
      selected.push(item.text);
    }
    return selected;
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
