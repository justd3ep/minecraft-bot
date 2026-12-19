'use strict';

const fs = require('fs');
const path = require('path');

const DESCRIPTION_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with',
]);

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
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

function buildStemSet(tokens) {
  const set = new Set();
  for (const t of tokens) {
    set.add(t);
    set.add(stemToken(t));
  }
  return set;
}

function parseScalar(raw) {
  const trimmed = String(raw || '').trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseListValue(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return [];
  const inner = clean.startsWith('[') && clean.endsWith(']') ? clean.slice(1, -1) : clean;
  return inner
    .split(',')
    .map((s) => parseScalar(s))
    .filter(Boolean);
}

/**
 * Parse lightweight YAML frontmatter + Markdown body without external YAML deps.
 */
function parseSkillMarkdown(raw, fallbackId) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const meta = {
    name: fallbackId,
    description: '',
    triggers: [],
    always: false,
    enabled: true,
    priority: 1,
  };
  let body = text.trim();

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    body = fmMatch[2].trim();

    let currentListKey = null;
    for (const line of fmLines) {
      const listItemMatch = line.match(/^\s*-\s+(.+)$/);
      if (listItemMatch && currentListKey && Array.isArray(meta[currentListKey])) {
        meta[currentListKey].push(parseScalar(listItemMatch[1]));
        continue;
      }

      const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kvMatch) {
        currentListKey = null;
        continue;
      }

      const key = kvMatch[1].trim().toLowerCase();
      const val = kvMatch[2].trim();
      currentListKey = null;

      if (key === 'name' && val) {
        meta.name = parseScalar(val);
      } else if (key === 'description' && val) {
        meta.description = parseScalar(val);
      } else if (key === 'milestones') {
        meta.milestones = parseListValue(val);
      } else if (key === 'triggers' || key === 'keywords' || key === 'tags') {
        if (!val) {
          currentListKey = 'triggers';
        } else {
          meta.triggers.push(...parseListValue(val));
        }
      } else if (key === 'always') {
        meta.always = ['true', '1', 'yes', 'on'].includes(val.toLowerCase());
      } else if (key === 'enabled') {
        meta.enabled = !['false', '0', 'no', 'off'].includes(val.toLowerCase());
      } else if (key === 'priority') {
        const num = Number(val);
        if (Number.isFinite(num)) meta.priority = num;
      }
    }
  }

  // Fallback description from first heading/non-empty line when frontmatter omits one
  if (!meta.description && body) {
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find(Boolean);
    if (firstLine) {
      meta.description = firstLine.slice(0, 140);
    }
  }

  return {
    id: fallbackId,
    name: meta.name || fallbackId,
    description: meta.description,
    triggers: Array.from(new Set(meta.triggers.map((t) => t.toLowerCase()))),
    always: meta.always,
    enabled: meta.enabled,
    priority: meta.priority,
    ...(meta.milestones?.length ? { milestones: meta.milestones } : {}),
    body,
  };
}

/**
 * Loads modular Markdown skill playbooks from `<project>/skills/`:
 * - `skills/<name>.md`
 * - `skills/<name>/SKILL.md`
 * Watches file mtimes so users can add or edit skills live without restarting.
 */
class SkillLoader {
  constructor(skillsDir, { enabled = true, logger } = {}) {
    this.skillsDir = path.resolve(skillsDir || './skills');
    this.enabled = enabled;
    this.logger = logger;

    this._lastFingerprint = '';
    this._skills = [];

    if (this.enabled) {
      this.reloadIfChanged();
    }
  }

  _discoverSkillFiles() {
    if (!fs.existsSync(this.skillsDir)) return [];
    const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
    const discovered = [];

    for (const entry of entries) {
      const fullPath = path.join(this.skillsDir, entry.name);
      if (entry.isFile()) {
        if (!entry.name.toLowerCase().endsWith('.md')) continue;
        if (entry.name.toLowerCase() === 'readme.md') continue;
        const stat = fs.statSync(fullPath);
        discovered.push({
          id: entry.name.replace(/\.md$/i, ''),
          filePath: fullPath,
          mtimeMs: stat.mtimeMs,
        });
      } else if (entry.isDirectory()) {
        const candidates = ['SKILL.md', 'skill.md', `${entry.name}.md`];
        for (const candidate of candidates) {
          const candidatePath = path.join(fullPath, candidate);
          if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
            const stat = fs.statSync(candidatePath);
            discovered.push({
              id: entry.name,
              filePath: candidatePath,
              mtimeMs: stat.mtimeMs,
            });
            break;
          }
        }
      }
    }

    discovered.sort((a, b) => a.id.localeCompare(b.id));
    return discovered;
  }

  preload() {
    this._preloadedAt = Date.now();
    return this.reloadIfChanged(true);
  }

  reloadIfChanged(force = false) {
    if (!this.enabled) {
      this._skills = [];
      return this._skills;
    }

    const now = Date.now();
    if (!force && this._skills?.length > 0 && this._preloadedAt && now - this._preloadedAt < 5000) {
      return this._skills;
    }

    const files = this._discoverSkillFiles();
    const fingerprint = files.map((f) => `${f.filePath}:${f.mtimeMs}`).join('|');
    if (!force && fingerprint === this._lastFingerprint) {
      this._preloadedAt = now;
      return this._skills;
    }

    const loaded = [];
    for (const f of files) {
      try {
        const raw = fs.readFileSync(f.filePath, 'utf8');
        const parsed = parseSkillMarkdown(raw, f.id);
        loaded.push({
          ...parsed,
          filePath: f.filePath,
          relativePath: path.relative(process.cwd(), f.filePath),
        });
      } catch (err) {
        if (this.logger) {
          this.logger.warn(`Failed to parse skill "${f.filePath}": ${err.message}`);
        }
      }
    }

    this._lastFingerprint = fingerprint;
    this._preloadedAt = now;
    this._skills = loaded;
    return this._skills;
  }

  listSkills() {
    this.reloadIfChanged();
    return this._skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      triggers: s.triggers,
      always: s.always,
      enabled: s.enabled,
      priority: s.priority,
      relativePath: s.relativePath,
      bodyLength: s.body.length,
    }));
  }

  getSkill(nameOrId) {
    this.reloadIfChanged();
    const target = String(nameOrId || '').trim().toLowerCase();
    if (!target) return null;
    return (
      this._skills.find(
        (s) => s.id.toLowerCase() === target || s.name.toLowerCase() === target
      ) || null
    );
  }

  /**
   * Return only enabled skills matching the current objective (or marked always: true),
   * bounded tightly so LLM token cost stays low.
   */
  getRelevantSkills(query = '', { maxSkills = 3, maxCharsPerSkill = 1700 } = {}) {
    if (!this.enabled) return [];
    this.reloadIfChanged();

    const normalizedQuery = ` ${tokenize(query).join(' ')} `;
    const queryTokens = tokenize(query);
    const queryStems = buildStemSet(queryTokens);
    const scored = [];

    for (const skill of this._skills) {
      if (!skill.enabled || !skill.body) continue;

      let score = 0;
      const matchedTrigs = new Map();
      for (const trig of skill.triggers) {
        if (!trig) continue;
        const triggerTokens = tokenize(trig);
        if (triggerTokens.length === 0) continue;
        const triggerKey = triggerTokens.length === 1
          ? stemToken(triggerTokens[0])
          : triggerTokens.join(' ');
        if (normalizedQuery.includes(` ${triggerTokens.join(' ')} `)) {
          matchedTrigs.set(triggerKey, triggerTokens.length > 1 ? 15 : 10);
          continue;
        }
        // A phrase trigger must match as a phrase. Matching only "with" from
        // "stay with" would load the escort skill for unrelated requests.
        if (triggerTokens.length > 1) continue;
        for (const t of triggerTokens) {
          const stem = stemToken(t);
          if (queryStems.has(t) || (stem.length >= 3 && queryStems.has(stem))) {
            matchedTrigs.set(triggerKey, Math.max(matchedTrigs.get(triggerKey) || 0, 5));
          }
        }
      }
      score = [...matchedTrigs.values()].reduce((sum, points) => sum + points, 0);

      // Descriptions help rank a matching skill, but an incidental word in a
      // description must not activate a skill with unrelated declared triggers.
      if (matchedTrigs.size === 0 && skill.triggers.length > 0 && !skill.always) continue;

      const matchedDescriptionStems = new Set();
      for (const t of tokenize(`${skill.name} ${skill.description}`)) {
        if (DESCRIPTION_STOP_WORDS.has(t)) continue;
        const stem = stemToken(t);
        if (!matchedDescriptionStems.has(stem) &&
            (queryStems.has(t) || (stem.length >= 3 && queryStems.has(stem)))) {
          score += 2;
          matchedDescriptionStems.add(stem);
        }
      }

      if (skill.always) {
        score += 5;
      }

      if (score > 0) {
        const clippedBody =
          skill.body.length > maxCharsPerSkill
            ? `${skill.body.slice(0, maxCharsPerSkill)}...`
            : skill.body;
        scored.push({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          body: clippedBody,
          score: score + skill.priority,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxSkills);
  }
}

module.exports = {
  SkillLoader,
  parseSkillMarkdown,
};
