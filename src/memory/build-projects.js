'use strict';

const crypto = require('crypto');
const { Vec3 } = require('vec3');
const { getStructureObjective, isCompletionStatement } = require('../ai/objective');

const { scopeFor } = require('../bot/runtime-context');
const { activeComponents, pendingComponents, componentBounds, reconcileProject, intentScore, requestedTemplates, isUnbuildableComponent } = require('./project-state');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').slice(0, 24);
const leavingProject = text => /\b(?:leave|abandon|drop|forget|skip)\s+(?:this|that|it)\b|\b(?:leave|abandon|drop|forget|skip|stop\s+working\s+on)\s+(?:this|the|that|old|current)?\s*(?:project|build|work|watch\s*tower|house|home|building|tower|castle|bridge|structure)\b/i.test(String(text || ''));
const explicitNew = text => leavingProject(text) || /\b(?:new|another|different|second|fresh)\s+(?:\w+\s+){0,3}(?:house|home|building|build|project|structure|site|spot|location|place|plot|tower|castle|bridge)|\bnot\s+the\s+old\s+(?:one|build|house|project)\b|\b(?:new\s+one|new\s+style|new\s+vibe|somewhere\s+else|start\s+(?:over|from scratch)|from\s+scratch)\b/i.test(text);
const resumeRequest = text => !isCompletionStatement(text) && !explicitNew(text) && !(/\b(?:mining|farming|hunting|following)\b/i.test(text) && !/\b(?:build|building|house|project)\b/i.test(text)) && /\b(?:resume|continue|restart|finish|complete|carry\s+on|go\s+on|keep\s+building|(?:make|build|finish|complete)\s+the\s+(?:rest|full)|(?:build|building)\b[^.!?]{0,100}\bagain)\b/i.test(text);

class BuildProjects {
  constructor(memory, config) { this.memory = memory; this.db = memory.db; this.scope = scopeFor(config); this.maxBuildBlocks = config?.safety?.maxBuildBlocks || 4000; }
  get(id) {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM build_projects WHERE id=? AND scope=?').get(id, this.scope);
    return row ? reconcileProject({ ...JSON.parse(row.data_json), id: row.id, scope: row.scope, instruction: row.instruction,
      taskId: row.task_id, dimension: row.dimension, version: row.version, status: row.status, updatedAt: row.updated_at }, { maxBuildBlocks: this.maxBuildBlocks }) : null;
  }
  recent(limit = 20) {
    return this.db.prepare('SELECT id FROM build_projects WHERE scope=? ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(this.scope, limit).map(row => this.get(row.id));
  }
  save(project) {
    reconcileProject(project, { maxBuildBlocks: this.maxBuildBlocks });
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO build_projects(id,scope,instruction,task_id,dimension,version,status,data_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,status=excluded.status,data_json=excluded.data_json,updated_at=excluded.updated_at`)
      .run(project.id, this.scope, project.instruction, project.taskId || null, project.dimension, project.version,
        project.status || 'unfinished', JSON.stringify({ components: project.components || [], site: project.site || null }), now, now);
    return project;
  }
  summary(project) {
    return { id: project.id, instruction: project.instruction.slice(0, 180), status: project.status, dimension: project.dimension,
      site: this.bounds(project) || project.site, componentCount: activeComponents(project).length, supersededCount: project.components.length - activeComponents(project).length, components: activeComponents(project).slice(-8).map(c => ({ id: c.id, kind: c.kind, name: c.data.blueprint?.name || c.kind,
        complete: c.complete === true, remainingBlocks: c.result?.remainingBlocks, blockedBy: c.result?.errorCode || null })), updatedAt: project.updatedAt };
  }
  abandonActive(dimension = null) {
    const now = new Date().toISOString();
    if (dimension) {
      this.db.prepare("UPDATE build_projects SET status = 'abandoned', updated_at = ? WHERE scope = ? AND dimension = ? AND status != 'completed'").run(now, this.scope, dimension);
    } else {
      this.db.prepare("UPDATE build_projects SET status = 'abandoned', updated_at = ? WHERE scope = ? AND status != 'completed'").run(now, this.scope);
    }
    this.memory?.clearActiveBuildSite?.();
  }
  findResume(instruction, { dimension, version } = {}) {
    if (explicitNew(instruction)) return null;
    if (/^(?:failed|starting|done|stopped\s+task)\b/i.test(String(instruction || '').trim())) return null;
    const coordMatches = [...String(instruction || '').matchAll(/(?:^|[^\d-])(-?\d{1,6})\s*,\s*(-?\d{1,4})\s*,\s*(-?\d{1,6})\b|(-?\d{1,6})\s+(-?\d{2,4})\s+(-?\d{1,6})\b/g)];
    const mentionsExternalCoords = coordMatches.map(m => ({ x: Number(m[1] ?? m[4]), z: Number(m[3] ?? m[6]) })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.z));
    const matchesProjectCoords = (project) => {
      if (!mentionsExternalCoords.length) return true;
      const b = this.bounds(project);
      if (!b) return false;
      return mentionsExternalCoords.some(p => p.x >= b.minX - 16 && p.x <= b.maxX + 16 && p.z >= b.minZ - 16 && p.z <= b.maxZ + 16);
    };
    const candidates = this.recent(20).filter(p =>
      p.status !== 'abandoned' &&
      (!dimension || p.dimension === dimension) &&
      (!version || p.version === version) &&
      Number.isFinite(intentScore(p, instruction)) &&
      matchesProjectCoords(p)
    );
    let unfinished = candidates.filter(p => p.status !== 'completed');
    if (!unfinished.length && resumeRequest(instruction)) unfinished = candidates;
    if (resumeRequest(instruction)) {
      const words = instruction.toLowerCase().match(/[a-z_]{3,}/g)?.filter(w => !['resume', 'continue', 'restart', 'building', 'build', 'again', 'please', 'start', 'finish', 'the', 'that', 'this', 'project', 'working', 'work'].includes(w)) || [];
      return [...unfinished].sort((a, b) => (intentScore(b, instruction) + words.filter(w => b.instruction.toLowerCase().includes(w)).length * 3) - (intentScore(a, instruction) + words.filter(w => a.instruction.toLowerCase().includes(w)).length * 3))[0] || null;
    }
    if (getStructureObjective(instruction) !== 'build') return null;
    if (/\b(?:here|near\s+me|at\s+this\s+(?:spot|site|place|location))\b/i.test(instruction)) return null;
    const exact = unfinished.find(p => p.instruction.trim().toLowerCase() === instruction.trim().toLowerCase());
    if (exact) return exact;
    const named = requestedTemplates(instruction);
    return named.length ? unfinished.filter(p => requestedTemplates(p.instruction).some(name => named.includes(name)))
      .sort((a, b) => intentScore(b, instruction) - intentScore(a, instruction))[0] || null : null;
  }
  bounds(project) {
    const bounds = activeComponents(project).map(componentBounds).filter(Boolean);
    if (bounds.length) return { minX: Math.min(...bounds.map(b => b.minX)), maxX: Math.max(...bounds.map(b => b.maxX)), minZ: Math.min(...bounds.map(b => b.minZ)), maxZ: Math.max(...bounds.map(b => b.maxZ)) };
    return project.site ? { minX: project.site.originX, maxX: project.site.originX + project.site.width - 1, minZ: project.site.originZ, maxZ: project.site.originZ + project.site.length - 1 } : null;
  }
  register(task, bot, kind, data) {
    let project = task?.progress?.projectId && this.get(task.progress.projectId);
    if (!project) project = { id: crypto.randomUUID(), instruction: task?.instruction || data.blueprint?.name || kind,
      taskId: task?.id || null, dimension: bot.game?.dimension || 'overworld', version: bot.version || 'unknown',
      status: 'unfinished', site: task?.progress?.selectedBuildSite || null, components: [] };
    if (project.dimension !== (bot.game?.dimension || 'overworld') || project.version !== (bot.version || 'unknown')) throw Object.assign(new Error('Saved project belongs to a different world dimension or Minecraft version.'), { code: 'PROJECT_WORLD_MISMATCH' });
    const id = hash({ kind, data: data.identity || data });
    let component = activeComponents(project).find(c => c.id === id);
    if (!component && ['blueprint', 'schematic'].includes(kind)) {
      const geometry = value => hash({ origin: value.origin, blocks: value.blueprint?.blocks, air: value.blueprint?.air || [] });
      const wanted = geometry(data);
      component = activeComponents(project).find(c => c.kind === kind && geometry(c.data) === wanted);
    }
    if (component && kind === 'schematic' && data.mode) component.data.mode = data.mode;
    const isUnbuildableDesign = c => isUnbuildableComponent(c, this.maxBuildBlocks);
    if (component && typeof data.allowPartial === 'boolean') component.data.allowPartial = data.allowPartial;
    if (!component && task?.progress?.resumeExistingProject) {
      if (['blueprint', 'schematic'].includes(kind) && pendingComponents(project).some(c => c.kind === kind && !isUnbuildableDesign(c))) {
        throw Object.assign(new Error('The saved design is unfinished. Use continue_project instead of generating a different design.'), { code: 'PROJECT_DESIGN_LOCKED' });
      }
      const bounds = this.bounds(project);
      const points = data.origin && data.blueprint ? data.blueprint.blocks.map(b => ({ x: data.origin.x + b.dx, z: data.origin.z + b.dz }))
        : data.placeTargets?.length ? data.placeTargets : data.bounds ? [{ x: data.bounds.minX, z: data.bounds.minZ }, { x: data.bounds.maxX, z: data.bounds.maxZ }] : [];
      if (bounds && points.some(p => p.x < bounds.minX || p.x > bounds.maxX || p.z < bounds.minZ || p.z > bounds.maxZ)) throw Object.assign(new Error('Resume is locked to the saved project footprint. Request a new project or an explicit expansion to build elsewhere.'), { code: 'PROJECT_SITE_LOCKED' });
    }
    if (!component) {
      for (const c of pendingComponents(project)) {
        if (isUnbuildableDesign(c)) c.supersededBy = id;
      }
      const stored = { ...data }; delete stored.identity; component = { id, kind, data: stored, complete: false }; project.components.push(component);
    }
    project.taskId = task?.id || project.taskId; project.status = 'unfinished'; this.save(project);
    if (task) { task.progress ||= {}; task.progress.projectId = project.id; task.progress.activeComponentId = component.id;
      task.progress.projectPendingComponents = pendingComponents(project).length; if (task.id && task.status) this.memory.saveTask(task); }
    return { project, component };
  }
  update(projectId, componentId, result, task) {
    const project = this.get(projectId); if (!project) return;
    const component = project.components.find(c => c.id === componentId); if (!component) return;
    if (Array.isArray(result.stateCorrectionAttempts)) component.data.stateCorrectionAttempts = result.stateCorrectionAttempts.slice(0, this.maxBuildBlocks);
    component.complete = result.complete === true || (result.ok === true && result.remainingBlocks === 0 && !result.failedCount);
    component.result = Object.fromEntries(['ok', 'complete', 'status', 'remainingBlocks', 'verifiedCount', 'placed', 'placedCount', 'clearedCount', 'failedCount', 'errorCode', 'error', 'pauseReason'].filter(k => result[k] !== undefined).map(k => [k, result[k]]));
    project.status = task ? 'unfinished' : pendingComponents(project).length === 0 ? 'completed' : 'unfinished'; this.save(project);
    if (task) { task.progress ||= {}; task.progress.projectId = project.id;
      task.progress.activeComponentId = component.complete ? null : componentId;
      task.progress.projectPendingComponents = pendingComponents(project).length;
      task.progress.localProjectPending = result.ok === true && result.complete === false && result.status === 'in_progress';
      if (task.id && task.status) this.memory.saveTask(task); }
  }
  migrateLegacy(task, bot) {
    if (!bot?.entity) return null;
    const targets = task?.progress?.latestBlueprintTargets;
    if (!targets?.length || targets.length > 10000) return null;
    const evidence = this.db.prepare('SELECT scope,before_json,after_json FROM brain_experiences WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task.id);
    const recorded = task.progress.scope || evidence?.scope;
    if (recorded !== this.scope) return null;
    const before = JSON.parse(evidence?.before_json || '{}'), after = JSON.parse(evidence?.after_json || '{}');
    const dimension = task.progress.projectDimension || task.progress.selectedBuildSite?.dimension || after.dimension || before.dimension;
    if (!dimension || dimension !== (bot.game?.dimension || 'overworld')) return null;
    const min = new Vec3(Math.min(...targets.map(p => p.x)), Math.min(...targets.map(p => p.y)), Math.min(...targets.map(p => p.z)));
    const blueprint = { name: 'recovered_saved_build', template: 'custom', blocks: targets.map(p => ({ dx: p.x - min.x, dy: p.y - min.y, dz: p.z - min.z, block: p.block, ...(p.item ? { item: p.item } : {}) })),
      dimensions: { width: Math.max(...targets.map(p => p.x)) - min.x + 1, height: Math.max(...targets.map(p => p.y)) - min.y + 1, length: Math.max(...targets.map(p => p.z)) - min.z + 1 } };
    return this.register(task, bot, 'blueprint', { origin: min, blueprint }).project;
  }
}

function projectsFor(memory, config) {
  if (typeof memory?.db?.prepare !== 'function') return null;
  memory.setWorldScope?.(scopeFor(config));
  if (memory.projects?.scope !== scopeFor(config)) memory.projects = new BuildProjects(memory, config);
  return memory.projects;
}
module.exports = { BuildProjects, projectsFor, scopeFor, resumeRequest, explicitNew, leavingProject };
