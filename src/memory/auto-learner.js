'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getStructureObjective, getTaskStructureObjective, getStructureCompletionIssue } = require('../ai/objective');
const { normalizeGameMode } = require('../utils/game-mode');
const crypto = require('crypto');
const { isPromotedProcedure } = require('./reusable-procedure');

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
  if (isLegacyTaskQuoteLesson(category, s)) return true;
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

const TASK_KIND_LABELS = {
  build: 'building',
  mine: 'mining',
  gather: 'gathering',
  craft: 'crafting',
  smelt: 'smelting',
  farm: 'farming',
  combat: 'combat',
  explore: 'exploration',
  store: 'storage',
  survival: 'survival',
  chat: 'chat',
  general: 'general',
};

// Generic lesson text says "For mining tasks" instead of quoting the old
// instruction. These synonyms let a new "mine ..." prompt still match it.
const KIND_QUERY_TOKENS = {
  build: ['build', 'house', 'tower', 'castle', 'construct', 'repair', 'roof', 'wall'],
  mine: ['mine', 'mining', 'dig', 'ore', 'excavate'],
  gather: ['collect', 'gather', 'chop', 'wood', 'log', 'resource'],
  craft: ['craft', 'crafting', 'pickaxe', 'tool', 'planks', 'stick'],
  smelt: ['smelt', 'smelting', 'furnace', 'ingot', 'fuel'],
  farm: ['farm', 'plant', 'harvest', 'crop', 'wheat'],
  combat: ['kill', 'fight', 'combat', 'mob', 'attack', 'defend'],
  explore: ['explore', 'search', 'find', 'navigate', 'travel'],
  store: ['store', 'chest', 'inventory', 'deposit', 'retrieve'],
  survival: ['survival', 'food', 'eat', 'health', 'flee', 'heal'],
};

function classifyTaskKind(instruction) {
  const text = String(instruction || '').toLowerCase().trim();
  if (!text) return 'general';
  if (
    text.split(/\s+/).length <= 8 &&
    /^(?:hi|hey|hello|yo|status|where|what are you|who are you|help|thanks|thank you|stop|pause|resume|cancel)\b/.test(text)
  ) {
    return 'chat';
  }
  if (
    getStructureObjective(text) ||
    /\b(?:build|building|construct|house|home|cabin|cottage|tower|castle|wall|roof|floor|storey|story|bridge|shelter|base|door|stairs?|staircase|window|fence|blueprint|schematic|repair|renovat|expand|extension|upper floor|watchtower)\b/.test(text)
  ) {
    return 'build';
  }
  if (/\b(?:mine|mining|dig|excavat|quarry|ore|vein)\b/.test(text)) return 'mine';
  if (
    /\b(?:craft|crafting|make)\b/.test(text) &&
    /\b(?:pickaxe|axe|sword|shovel|hoe|armor|helmet|chestplate|leggings|boots|shield|planks?|sticks?|torch|bread|bucket|furnace|chest|table|door|bed|tool|gear|weapon)\b/.test(text)
  ) {
    return 'craft';
  }
  if (/\b(?:smelt|smelting|furnace|charcoal|ingot)\b/.test(text)) return 'smelt';
  if (/\b(?:farm|farming|plant|harvest|wheat|carrot|potato|beetroot|sugarcane)\b/.test(text)) return 'farm';
  if (/\b(?:kill|attack|fight|defeat|slay|hunt|combat|mob|zombie|skeleton|creeper|enderman|spider|dragon)\b/.test(text)) return 'combat';
  if (/\b(?:store|deposit|withdraw|retrieve|chest|inventory|drop)\b/.test(text)) return 'store';
  if (/\b(?:eat|food|hungry|heal|flee|survive|health|armor)\b/.test(text)) return 'survival';
  if (/\b(?:collect|gather|chop|obtain)\b/.test(text)) return 'gather';
  if (/\b(?:explore|scout|search|find|map|travel|navigate|return|go to)\b/.test(text)) return 'explore';
  return 'general';
}

function parseLessonMeta(rawText) {
  const text = String(rawText || '');
  const match = text.match(/\s*<!--\s*meta\s+([^>]*?)\s*-->(?:\s*\(seen \d+x\))?\s*$/i);
  if (!match) return { text: text.trim(), meta: null };
  const trailingCount = match[0].match(/\(seen \d+x\)\s*$/i)?.[0] || '';
  const meta = {};
  for (const pair of match[1].split(/[;\s]+/)) {
    const [key, value] = pair.split('=');
    if (!key || value === undefined || value === '') continue;
    if (key === 'mode') meta.mode = value === 'any' ? 'any' : normalizeGameMode(value);
    else if (key === 'dim') meta.dimension = value.toLowerCase();
    else if (key === 'kind') meta.kind = value.toLowerCase();
    else if (['origin', 'proof', 'scope'].includes(key)) meta[key] = value;
  }
  const stripped = `${text.slice(0, match.index).trim()}${trailingCount ? ` ${trailingCount}` : ''}`.trim();
  return {
    text: stripped,
    meta: Object.keys(meta).length > 0 ? meta : null,
  };
}

function formatLessonMeta(meta) {
  if (!meta) return '';
  const parts = [];
  if (meta.mode) parts.push(`mode=${meta.mode === 'any' ? 'any' : normalizeGameMode(meta.mode)}`);
  if (meta.dimension) parts.push(`dim=${String(meta.dimension).toLowerCase()}`);
  if (meta.kind) parts.push(`kind=${String(meta.kind).toLowerCase()}`);
  for (const key of ['origin', 'proof', 'scope']) if (meta[key]) parts.push(`${key}=${meta[key]}`);
  return parts.length > 0 ? ` <!-- meta ${parts.join(' ')} -->` : '';
}

function lessonMetaForTask(task, fallbackInstruction = '') {
  const context = task?.progress?.executionContext || {};
  return {
    mode: normalizeGameMode(context.gameMode ?? task?._startSnapshot?.gameMode ?? task?.gameMode),
    dimension: context.dimension || task?._startSnapshot?.dimension || null,
    kind: classifyTaskKind(task?.instruction || fallbackInstruction),
  };
}

function inferLegacyLessonMeta(category, text) {
  const body = String(text || '');
  const detected = classifyTaskKind(body);
  const kind = detected !== 'general'
    ? detected
    : ({ shortcuts: 'workflow', failures: 'failure', survival: 'survival', notes: 'note', summaries: 'summary' }[category] || 'note');
  const usesSurvivalTools = /\b(?:collect_blocks|craft_item|smelt_item|hunt_food|eat_food|equip_item|store_items|retrieve_items)\s*\(/i.test(body);
  const mode = /\bcreative\b/i.test(body)
    ? 'creative'
    : category === 'survival' || usesSurvivalTools
      ? 'survival'
      : 'any';
  return { mode, kind };
}

/**
 * Old versions embedded the raw task instruction in generated lessons
 * (`Task "build a watchtower" failed`, `For "make a watchtower": ...`).
 * Those quotes leak unrelated commands into future prompts, so drop them.
 */
function isLegacyTaskQuoteLesson(category, text) {
  const clean = String(text || '').trim();
  if (category === 'failures') {
    return /^task\s+".+"\s+failed\b/i.test(clean) ||
      /^check caught\s+".+"/i.test(clean) ||
      /^when\s+".+"\s+failed\b/i.test(clean);
  }
  if (category === 'shortcuts') {
    return /^for\s+".+":\s*fastest path was/i.test(clean);
  }
  if (category === 'survival') {
    return /^during\s+".+?"/i.test(clean) || /^maintained survival during\s+".+"/i.test(clean);
  }
  return false;
}

function lessonAgeDays(date) {
  const parsed = Date.parse(date);
  return Number.isFinite(parsed) ? (Date.now() - parsed) / 86400000 : 0;
}

function isLessonModeCompatible(entry, mode, category = null) {
  if (!mode) return true;
  const cat = entry.category || category || null;
  const meta = entry.meta || {};
  const kind = meta.kind || 'note';

  if (mode === 'creative') {
    if (cat === 'survival') return false;
    if (['gather', 'craft', 'smelt', 'farm', 'combat', 'survival', 'store'].includes(kind)) return false;
    if (/\b(?:collect_blocks|craft_item|smelt_item|hunt_food|eat_food|equip_item|store_items|retrieve_items|flee\b|gather(?:ing)?\s+materials|pickaxe\s+tier|mining\s+tool|crafting_table|furnace\b|fuel\b|explore_area\b|inventory\s+is\s+full|dangerously\s+low|low[- ]hp|died\s+near)\b/i.test(entry.text)) {
      return false;
    }
    if (!meta.mode || meta.mode === 'any' || meta.mode === mode) return true;
    return meta.mode === 'survival';
  }

  if (!meta.mode || meta.mode === 'any' || meta.mode === mode) return true;
  if (mode !== 'creative' && meta.mode === 'creative') {
    // Creative building technique can transfer; infinite-material workflows cannot.
    return kind === 'build' || kind === 'note';
  }

  return false;
}

function parseDeathCoords(text) {
  const m = String(text || '').trim().match(/^Died near \((-?\d+),\s*(-?\d+),\s*(-?\d+)\)/i);
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
}

function extractSemanticSignature(text) {
  const clean = String(text || '').trim();
  const shortcutMatch = clean.match(/^For\s+(?!")[^:]{1,48}:\s*fastest path was\s+(.+)$/i);
  if (shortcutMatch) {
    return `shortcut:${normalizeEntryKey(shortcutMatch[1])
      .replace(/\(\d+(?:\.\d+)?s\)/g, '')
      .replace(/\b\d+\b/g, '<n>')}`;
  }
  const recoverMatch = clean.match(/^When\s+([a-z0-9_]+)\s+failed\s+\(([^)]+)\),?\s+fixed it (?:by running|with)\s+([^(]+)\(/i);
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
  constructor(mdPath, { enabled = true, llmReflectEnabled = undefined, openrouter = null, logger, memoryManager = null } = {}) {
    super();
    this.mdPath = path.resolve(mdPath || './data/learnings.md');
    this.enabled = enabled;
    this.openrouter = openrouter || null;
    this.llmReflectEnabled =
      llmReflectEnabled !== undefined
        ? Boolean(llmReflectEnabled)
        : Boolean(this.openrouter && process.env.NODE_ENV !== 'test');
    this.logger = logger;
    this.memory = memoryManager;
    // Reflection text is not execution evidence. Journals now handle episodes.
    this.llmReflectEnabled = false;

    this._lastMtimeMs = -1;
    this._sections = createEmptySections();
    this._customSections = [];
    this._droppedLegacy = 0;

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
    // Purge legacy task-quote pollution from disk once, so it can never be
    // reloaded into another prompt session.
    if (this._droppedLegacy > 0) {
      this._archiveRaw(raw);
      this._droppedLegacy = 0;
      this._writeMarkdown();
    }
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
        const rawEntry = dateMatch ? dateMatch[2] : body;

        const parsedMeta = parseLessonMeta(rawEntry);
        let text = parsedMeta.text;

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
          if (isLegacyTaskQuoteLesson(currentCategory, text)) this._droppedLegacy += 1;
          continue;
        }
        const shortcut = text.match(/^For\s+([^:]{1,64}):\s*fastest path was (.*)$/i);
        if (
          currentCategory === 'shortcuts' &&
          shortcut &&
          getStructureObjective(shortcut[1]) &&
          !/\b(edit_structure|add_upper_floor|build_blueprint|build_schematic|place_block)\(/.test(shortcut[2])
        ) {
          continue;
        }

        const inferredMeta = inferLegacyLessonMeta(currentCategory, text);
        const meta = {
          ...parsedMeta.meta,
          mode: parsedMeta.meta?.mode || inferredMeta.mode,
          dimension: parsedMeta.meta?.dimension || null,
          kind: parsedMeta.meta?.kind || inferredMeta.kind,
        };
        if (currentCategory === 'failures' && /SCHEMATIC_PREFLIGHT_FAILED.*entity\/block-entity NBT cannot be reproduced/i.test(text)) {
          this._droppedLegacy += 1;
          continue;
        }

        nextSections[currentCategory].push({
          key: normalizeEntryKey(text),
          date,
          count,
          text,
          meta,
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
      'Verified reusable procedure references and explicit user instructions only.',
      'Episodes, failures and health observations belong in the daily journal and SQLite. Add explicit rules with `/learn <note>`.',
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
          lines.push(`- [${item.date}] ${item.text}${suffix}${formatLessonMeta(item.meta)}`);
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
  recordLesson({ category = 'notes', key = null, text, emitLearned = true, mode = null, dimension = null, kind = null, origin = null }) {
    if (!this.enabled) return null;
    // Gameplay tools and event templates cannot grant themselves user authority.
    // Verified procedure entries are generated by syncVerifiedProcedures from SQLite.
    if (origin !== 'user' || category !== 'notes') return null;
    const incoming = parseLessonMeta(String(text || '').replace(/[\r\n]+/g, ' ').trim());
    const cleanText = incoming.text;
    if (!cleanText) return null;

    this.reloadIfChanged();
    const targetCat = SECTION_HEADERS[category] ? category : 'notes';
    if (isStaleOrNoisyLesson(targetCat, cleanText)) return null;
    const explicitMode = mode || incoming.meta?.mode || null;
    const meta = {
      origin: 'user',
      mode: explicitMode ? normalizeGameMode(explicitMode) : 'any',
      dimension: dimension || incoming.meta?.dimension || null,
      kind: kind || incoming.meta?.kind ||
        (targetCat === 'survival' ? 'survival' : targetCat === 'shortcuts' ? 'workflow' : targetCat === 'failures' ? 'failure' : targetCat === 'summaries' ? 'summary' : 'note'),
    };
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
      existing.meta = { ...existing.meta, ...meta };
      // Move most recently reinforced entry to top
      list.splice(existingIdx, 1);
      list.unshift(existing);
    } else {
      list.unshift({
        key: normKey,
        date: todayStamp(),
        count: 1,
        text: cleanText,
        meta,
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
  _archiveRaw(raw) {
    const directory = path.join(path.dirname(this.mdPath), 'playbook-archive');
    fs.mkdirSync(directory, { recursive: true });
    const target = path.join(directory, `learnings-${Date.now()}-${crypto.randomUUID().slice(0,8)}.md`);
    fs.writeFileSync(target, raw, { flag: 'wx' });
    return target;
  }

  syncVerifiedProcedures() {
    const db = this.memory?.db, scope = this.memory?.experienceBrain?.voyager?.scope;
    if (!this.enabled || !db?.open || !scope) return;
    this.reloadIfChanged();
    const old = JSON.stringify(this._sections);
    if (Object.values(this._sections).flat().some(entry => !['user','verified'].includes(entry.meta?.origin)))
      this._archiveRaw(fs.readFileSync(this.mdPath,'utf8'));
    const sections = createEmptySections();
    sections.notes = this._sections.notes.filter(entry => entry.meta?.origin === 'user');
    const records = db.prepare('SELECT * FROM voyager_skills WHERE scope=? AND success_count>=2 AND fail_count<2 ORDER BY skill_name').all(scope);
    for (const row of records) {
      const pre = JSON.parse(row.preconditions_json), steps = JSON.parse(row.steps_json);
      if (pre.retiredByAudit || !isPromotedProcedure(db, scope, pre, steps)) continue;
      sections.shortcuts.push({ key: row.skill_name, date: row.updated_at.slice(0,10), count: 1,
        text: `${row.skill_name}: ${row.success_count} verified episodes; ${row.fail_count} failed reuses. Procedure: ${steps.map(step => step.tool).join(' -> ')}. Resolve current-world parameters using its verified skill definition.`,
        meta: { mode: pre.gameMode, dimension: pre.dimension, kind: 'workflow', origin: 'verified', proof: pre.procedureFingerprint,
          scope: crypto.createHash('sha256').update(scope).digest('hex').slice(0,20) } });
    }
    this._sections = sections;
    if (JSON.stringify(sections) !== old) this._writeMarkdown();
  }

  observeSurvivalEvent() { return null; }

  observeToolOutcome() { return null; }

  observeTaskFailure() { return null; }

  observeTaskCompletion(task) {
    if (!this.enabled || task?.status !== 'completed') return null;
    const review = this._buildTaskReview(task);
    const { verifyTaskCompletion } = require('../planning/completion-verifier');
    const verification = verifyTaskCompletion(task, { strictQuantity: true });
    review.verified = classifyTaskKind(task.instruction) === 'chat' ? 'observed' : verification.verified ? 'verified' : 'warning';
    review.checkNote = review.verified === 'observed' ? 'Conversation observed; no gameplay learning claimed.'
      : verification.critique || (verification.verified ? 'Objective evidence passed verification.' : 'Objective evidence is incomplete.');
    task.progress = { ...task.progress, review };
    this.emit('task_reviewed', { source: 'local', instruction: task.instruction, verified: review.verified,
      summary: review.summary, checkNote: review.checkNote, elapsedSec: review.elapsedSec, deltas: review.deltas });
    return review;
  }
  _buildTaskReview(task) {
    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const lowerInstr = String(task.instruction || '').toLowerCase();
    const skippedReadOnly = new Set([
      'get_player_status',
      'get_inventory',
      'look_around',
      'look_snapshot',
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
    this.syncVerifiedProcedures();

    const lowerQuery = String(query || '').toLowerCase();
    const queryTokens = tokenize(query);
    const mentionsDeath = /\b(death|die|died|corpse|grave|hazard|recover)\b/i.test(lowerQuery);
    const mode = stateSnapshot?.gameMode !== undefined && stateSnapshot?.gameMode !== null
      ? normalizeGameMode(stateSnapshot.gameMode)
      : null;
    const dimension = stateSnapshot?.dimension ? String(stateSnapshot.dimension).toLowerCase() : null;
    const taskKind = classifyTaskKind(query);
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
        // Typed procedures already enter model context through Voyager. Avoid
        // duplicating them here; this channel supplies explicit user rules only.
        if (entry.meta?.origin !== 'user') continue;
        if (isStaleOrNoisyLesson(cat, entry.text)) {
          continue;
        }
        // Markdown lessons are portable across worlds/sessions; skip coordinate-locked entries or creative survival recipes.
        if (/"(?:x|y|z|min[XYZ]|max[XYZ]|origin[XYZ]|center[XYZ])"\s*:\s*-?\d|"(?:planId|projectId)"\s*:|\bat\s*\(?-?\d+\s*,\s*-?\d+\s*,\s*-?\d+/i.test(entry.text)) continue;
        if (cat !== 'notes' && lessonAgeDays(entry.date) > 365) continue;
        if (!isLessonModeCompatible(entry, mode, cat)) continue;
        if (entry.meta?.dimension && dimension && entry.meta.dimension !== dimension) continue;

        const entryKind = entry.meta?.kind || null;
        const kindHaystack = entryKind ? ` ${entryKind} ${(KIND_QUERY_TOKENS[entryKind] || []).join(' ')}` : '';
        const textLower = `${entry.text}${kindHaystack}`.toLowerCase();
        const entryStems = new Set(tokenize(`${entry.text}${kindHaystack}`).flatMap((t) => [t, stemToken(t)]));
        let matchScore = 0;
        for (const t of queryTokens) {
          const stem = stemToken(t);
          if (textLower.includes(t) || entryStems.has(t) || (stem.length >= 3 && entryStems.has(stem))) {
            matchScore += 4;
          }
        }
        const kindMatch = Boolean(entryKind && taskKind !== 'general' && entryKind === taskKind);
        const kindMismatch = Boolean(entryKind && taskKind !== 'general' && entryKind !== taskKind &&
          !['note', 'summary', 'workflow', 'failure', 'survival'].includes(entryKind));
        if (cat === 'shortcuts' && kindMismatch && matchScore === 0) continue;

        const isDeathNote = /^died near\b/i.test(entry.text);
        const includeFailureFallback =
          cat === 'failures' &&
          (entry.count >= 2 || mode === 'creative');
        const baseScore =
          (categoryWeights[cat] || 1) +
          Math.min(4, entry.count - 1) +
          (cat === 'survival' || cat === 'notes' ? 2 : 0) -
          (cat === 'failures' && matchScore === 0 ? 2 : 0) -
          (isDeathNote && !mentionsDeath ? 2 : 0) +
          (kindMatch ? 3 : 0) -
          (kindMismatch ? 1 : 0);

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
