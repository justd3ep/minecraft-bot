'use strict';

const fs = require('fs');
const path = require('path');

const SECTION_HEADERS = {
  survival: '## Survival Lessons',
  shortcuts: '## Fast Shortcuts & Workflows',
  failures: '## Failures & Fixes',
  notes: '## World & Player Notes',
};

const HEADER_TO_CATEGORY = Object.fromEntries(
  Object.entries(SECTION_HEADERS).map(([k, v]) => [v.toLowerCase(), k])
);

const MAX_ENTRIES_PER_SECTION = 25;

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
class AutoLearner {
  constructor(mdPath, { enabled = true, logger } = {}) {
    this.mdPath = path.resolve(mdPath || './data/learnings.md');
    this.enabled = enabled;
    this.logger = logger;

    this._lastMtimeMs = -1;
    this._sections = {
      survival: [],
      shortcuts: [],
      failures: [],
      notes: [],
    };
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
    const nextSections = {
      survival: [],
      shortcuts: [],
      failures: [],
      notes: [],
    };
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
  recordLesson({ category = 'notes', key = null, text }) {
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
    return { category: targetCat, text: cleanText };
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
   * Record winning minimal tool chains on completed tasks so future similar
   * prompts execute immediately without wasted exploration calls.
   */
  observeTaskCompletion(task) {
    if (!this.enabled || !task || task.status !== 'completed') return;
    const history = Array.isArray(task._toolHistory) ? task._toolHistory : [];
    const successful = history.filter(
      (t) =>
        t.ok &&
        !['get_player_status', 'get_inventory', 'look_around'].includes(t.name)
    );
    if (successful.length === 0) return;

    const chain = successful
      .slice(0, 4)
      .map((t) => {
        const argSummary = t.args && Object.keys(t.args).length > 0
          ? JSON.stringify(t.args)
          : '';
        return `${t.name}(${argSummary})`;
      })
      .join(' -> ');

    const goalPattern = normalizeEntryKey(task.instruction)
      .replace(/\b\d+\b/g, '<n>')
      .slice(0, 60);

    const elapsedSec = task.createdAt
      ? ((Date.now() - Date.parse(task.createdAt)) / 1000).toFixed(1)
      : null;

    this.recordLesson({
      category: 'shortcuts',
      key: `shortcut ${goalPattern}`,
      text: `For "${task.instruction}": fastest path was ${chain}${elapsedSec ? ` (${elapsedSec}s)` : ''}.`,
    });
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
      survival: 3,
      failures: 2,
      notes: 3,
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
