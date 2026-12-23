'use strict';

const { buildSystemPrompt, buildContextPrompt, buildDecompositionPrompt } = require('./prompts');
const { getStructureObjective, getTaskStructureObjective, getStructureCompletionIssue, isVerifiedBlueprint, isVerifiedSchematic, isUndoBuildObjective } = require('./objective');
const { recordAdditionTargets, verifyAdditions } = require('../planning/addition-verifier');
const { refreshProjectVerification, scanCoversProject, claimsCompletion } = require('../planning/construction-verifier');
const { getActiveBuildSite, formatActiveBuildHint } = require('../planning/build-site-anchor');
const { LocalThoughtCache } = require('../brain/local-thought-cache');
const { verifyTaskCompletion } = require('../planning/completion-verifier');
const { buildCompactPromptState } = require('../bot/events');
const { focusStarterPlan } = require('../survival/survival-starter');
const { normalizeGameMode } = require('../utils/game-mode');
const { SkillLoader } = require('../skills/skill-loader');
const { buildWorldModel } = require('../brain/world-model');
const { buildSpatialSnapshot } = require('../tools/perception');
const path = require('path');

function numberedSkillSteps(skill) {
  if (!skill?.enabled) return [];
  const lines = String(skill.body).split(/\r?\n/).filter(line => /^\d+\.\s/.test(line));
  return lines.map((line, i) => ({
    title: line.replace(/^\d+\.\s*/, '').slice(0, 120),
    ...(skill.milestones?.length === lines.length ? { milestone: skill.milestones[i] } : {}),
  }));
}

function compactSkillReminder(skills, maxChars = 1100) {
  const lines = [];
  const selected = (skills || []).slice(0, 2);
  for (const skill of selected) {
    const skillStart = lines.join('\n').length;
    const skillLimit = Math.min(maxChars, skillStart + Math.floor(maxChars / selected.length));
    const header = `- ${skill.name}:`;
    if (lines.join('\n').length + header.length >= maxChars) break;
    lines.push(header);
    for (const line of String(skill.body || '').split(/\r?\n/)) {
      if (!/^\d+\./.test(line.trim())) continue;
      if (lines.join('\n').length + line.length + 1 > skillLimit) break;
      lines.push(line.trim());
    }
  }
  return lines.join('\n');
}

/**
 * High-level LLM planner: decomposes natural-language instructions into
 * structured step checklists and drives bounded tool-calling cycles.
 */
class Planner {
  constructor({ openrouter, toolCaller, memoryManager, autoLearner, skillLoader, config, logger } = {}) {
    this.openrouter = openrouter;
    this.toolCaller = toolCaller;
    this.memoryManager = memoryManager;
    this.autoLearner = autoLearner;
    this.skillLoader = skillLoader || null;
    this.config = config;
    this.logger = logger;
    this._preloadedSystemPrompt = null;
    this._preloadedSignature = null;
    this._fallbackThoughtCache = null;
  }

  survivalGuidance(stateSnapshot, bot) {
    const raw = bot?.game?.gameMode ?? stateSnapshot?.gameMode;
    if (raw === undefined || raw === null || normalizeGameMode(raw) !== 'survival') return null;
    let skill = this.skillLoader?.getSkill?.('early-survival');
    if (!skill) {
      this._survivalSkillLoader ||= new SkillLoader(this.skillLoader?.skillsDir || this.config?.storage?.skillsDir || path.resolve(__dirname, '../../skills'));
      skill = this._survivalSkillLoader.getSkill('early-survival');
    }
    if (!skill?.enabled || !skill.body) {
      if (!this._survivalSkillWarning) this.logger?.warn?.('Standing Survival guidance is missing or disabled: skills/early-survival/SKILL.md.');
      this._survivalSkillWarning = true;
      return null;
    }
    return { id: skill.id, name: skill.name, description: skill.description,
      body: `STANDING SURVIVAL GUIDANCE: Keep the current objective/project. Apply only unmet prerequisites from live inventory. The starter's completion milestone applies only to the automatic starter task.\n${skill.body}` };
  }

  getLocalThoughtCache() {
    if (this.memoryManager?.experienceBrain?.localThoughts) {
      return this.memoryManager.experienceBrain.localThoughts;
    }
    if (!this._fallbackThoughtCache && this.memoryManager?.db) {
      this._fallbackThoughtCache = new LocalThoughtCache({
        memoryManager: this.memoryManager,
        config: this.config,
        logger: this.logger,
      });
    }
    return this._fallbackThoughtCache;
  }

  matchLocalThoughtProcess({ instruction, stateSnapshot = null, requestedBy = null } = {}) {
    if (this.config?.ai?.localThoughtCache === false) return null;
    const text = String(instruction || '').trim();
    // Instant local resume for active anchored schematic builds ("continue", "resume tropica3", etc.) -> 0 LLM wait
    if (
      /^(?:continue|resume|keep\s+(?:going|building)|finish(?:\s+(?:it|this|building|the\s+(?:last\s+)?build|\S+))?)\b/i.test(text) &&
      !/\b(new\s+(?:spot|site|location)|somewhere\s+else|start\s+over|abandon|cancel|repair|fix|dragon|nether)\b/i.test(text)
    ) {
      const dim = stateSnapshot?.dimension || 'overworld';
      const activeSite = getActiveBuildSite({ task: { instruction }, memoryManager: this.memoryManager, dimension: dim });
      if (
        activeSite?.tool === 'build_schematic' &&
        activeSite.planId &&
        (activeSite.remainingBlocks === undefined || activeSite.remainingBlocks > 0)
      ) {
        return {
          source: 'active_build_anchor',
          thoughtKey: `resume_schematic:${activeSite.planId}`,
          goalKind: 'build',
          targetItem: activeSite.blueprintName || '',
          thoughtSummary: `Resuming active schematic "${activeSite.blueprintName}" at (${activeSite.origin?.x}, ${activeSite.origin?.y}, ${activeSite.origin?.z}) directly without waiting on LLM.`,
          successCount: 1,
          steps: [
            {
              title: `Resume ${activeSite.blueprintName || 'schematic'} (${activeSite.planId.slice(0, 8)})`,
              tool: 'build_schematic',
              args: {
                planId: activeSite.planId,
                ...(activeSite.mode === 'survival_best_effort' ? { allowPartial: true } : {}),
              },
            },
          ],
        };
      }
    }
    const cache = this.getLocalThoughtCache();
    if (!cache) return null;
    return cache.findMatch(instruction, { stateSnapshot, requestedBy });
  }

  saveLocalThoughtProcess(task, { durationMs = 0 } = {}) {
    if (this.config?.ai?.localThoughtCache === false || !task || task._localThoughtSaved) return null;
    const cache = this.getLocalThoughtCache();
    if (!cache || !cache.isEnabled()) return null;
    const saved = cache.saveFromTask(task, { durationMs });
    if (saved) task._localThoughtSaved = true;
    return saved;
  }

  /**
   * Execute a cached or deterministic local thought process with zero LLM API round-trips.
   * Returns null if no reliable local thought process matches, or { status: 'fallback_to_llm', ... }
   * when any step fails verification so the caller seamlessly continues with the LLM.
   */
  async runLocalThoughtProcess({
    task,
    bot,
    stateSnapshot = null,
    conversationHistory = [],
    abortSignal = null,
    onToolResult = null,
    onThought = null,
    onChecklistUpdate = null,
  }) {
    if (!task || task._localThoughtAttempted || task.progress?.requiredSkillIds?.length) return null;
    const registry = this.toolCaller?.registry;
    if (!registry || typeof registry.executeTool !== 'function') return null;

    const match = this.matchLocalThoughtProcess({
      instruction: task.instruction,
      stateSnapshot,
      requestedBy: task.requestedBy,
    });
    if (!match || !Array.isArray(match.steps) || match.steps.length === 0) return null;

    task._localThoughtAttempted = true;
    task.progress = task.progress || {};
    const efficiency = (task.progress.efficiency ||= { requests: 0, observations: 0, failures: {}, setupSeen: {} });
    efficiency.localBrainHits = (efficiency.localBrainHits || 0) + 1;
    task.progress.localBrainUsed = true;
    task.progress.localThoughtKey = match.thoughtKey;
    task.progress.localThoughtScope = match.sourceScope || this.getLocalThoughtCache()?.scope;
    task.progress.procedureFingerprint = match.procedureFingerprint || null;

    if (typeof onThought === 'function') {
      await onThought({
        thought: `[LOCAL BRAIN] Reusing stored thought process (${match.source}, verified ${match.successCount || 1}x): ${match.thoughtSummary}`,
        kind: 'local-brain',
        round: 0,
      });
    }

    const planSteps = match.steps.map((step, idx) => ({
      id: `local_${idx + 1}`,
      index: idx,
      title: step.title || step.tool,
      type: match.goalKind || 'general',
      tool: step.tool,
      args: step.args || {},
      status: idx === 0 ? 'in_progress' : 'pending',
      localThoughtKey: match.thoughtKey,
    }));
    task.plan = planSteps;
    task.currentStep = 0;
    if (typeof onChecklistUpdate === 'function') onChecklistUpdate(task);

    const cache = this.getLocalThoughtCache();
    const executedTools = [];
    const messages = Array.isArray(conversationHistory) ? [...conversationHistory] : [];
    const toolContext = {
      bot,
      config: this.config,
      memoryManager: this.memoryManager,
      logger: this.logger,
      abortSignal,
      task,
      onChecklistUpdate,
    };

    const failToFallback = (reason, failedTool = null) => {
      if (match.source === 'cached_thought_process' && cache?.isEnabled()) {
        cache.recordOutcome(match.thoughtKey, { ok: false, sourceScope: match.sourceScope, taskId: task.id });
      }
      task.progress.localBrainUsed = false;
      const doneList = executedTools.filter((t) => t.result?.ok).map((t) => `${t.name}(${JSON.stringify(t.args)})`).join(', ');
      messages.push({
        role: 'user',
        content: `[LOCAL BRAIN FALLBACK] Local thought replay "${match.thoughtKey}" stopped (${reason}). ${doneList ? `Already completed locally: ${doneList}. ` : ''}${failedTool ? `Last step ${failedTool} needs LLM reasoning.` : 'Continue and complete remaining requirements cleanly.'}`,
      });
      return {
        status: 'fallback_to_llm',
        localThought: true,
        thoughtKey: match.thoughtKey,
        executedTools,
        messages,
        recoveryHint: reason,
      };
    };

    for (let i = 0; i < planSteps.length; i++) {
      if (abortSignal?.aborted) {
        return {
          status: 'cancelled',
          localThought: true,
          executedTools,
          finalText: 'Local brain execution cancelled.',
          messages,
        };
      }

      const step = planSteps[i];
      step.status = 'in_progress';
      task.currentStep = i;
      if (typeof onChecklistUpdate === 'function') onChecklistUpdate(task);

      let result;
      const maxBatchLoops = match.source === 'active_build_anchor' ? 4 : 1;
      for (let subBatch = 0; subBatch < maxBatchLoops; subBatch++) {
        if (abortSignal?.aborted) break;
        try {
          result = await registry.executeTool(step.tool, step.args || {}, toolContext);
        } catch (err) {
          result = { ok: false, errorCode: err.code || 'TOOL_ERROR', error: err.message };
        }
        const event = {
          toolCall: { name: step.tool, arguments: step.args || {} },
          result,
        };
        if (step.tool === 'build_schematic') {
          if (result?.placed > 0) {
            task.progress.constructionChanged = true;
            task.progress.structureEditCount = (task.progress.structureEditCount || 0) + 1;
          }
          if (isVerifiedSchematic(result)) {
            const verifiedCount = result.verifiedCount ?? result.placed ?? 0;
            task.progress.structureVerification = { isIntact: true, method: 'exact_schematic', planId: result.planId };
            task.progress.buildVerification = {
              method: 'exact_schematic',
              planId: result.planId,
              verifiedCount,
              totalPlanned: verifiedCount,
              origin: result.origin,
            };
          }
        }
        executedTools.push({ name: step.tool, args: step.args || {}, result });
        if (typeof onToolResult === 'function') {
          await onToolResult(event);
        }
        if (
          match.source === 'active_build_anchor' &&
          result?.ok &&
          !result?.complete &&
          result?.status === 'in_progress' &&
          (result?.placed || 0) > 0 &&
          (result?.remainingBlocks || 0) > 0 &&
          subBatch + 1 < maxBatchLoops
        ) {
          continue;
        }
        break;
      }

      if (result?.ok && (!result?.partial || result?.complete === true || (match.source === 'active_build_anchor' && result?.status === 'in_progress'))) {
        step.status = result?.complete === false ? 'partial' : 'done';
        if (i + 1 < planSteps.length) {
          planSteps[i + 1].status = 'in_progress';
        }
        if (typeof onChecklistUpdate === 'function') onChecklistUpdate(task);
        if (match.source === 'active_build_anchor' && result?.complete === false && result?.status === 'in_progress') {
          return failToFallback(
            `Placed ${result.placed || 0} block(s); ${result.remainingBlocks ?? 'some'} remaining. Continue build_schematic(planId="${step.args?.planId}").`,
            step.tool
          );
        }
      } else {
        step.status = result?.partial ? 'partial' : 'pending';
        if (typeof onChecklistUpdate === 'function') onChecklistUpdate(task);
        return failToFallback(result?.error || result?.errorCode || 'Step did not complete', step.tool);
      }
    }

    if (bot?.entity) {
      const endSnap = buildCompactPromptState(bot, this.config);
      if (endSnap) {
        task._endSnapshot = {
          position: endSnap.position ? { ...endSnap.position } : null,
          health: endSnap.health,
          food: endSnap.food,
          inventoryCounts: { ...(endSnap.inventoryCounts || {}) },
          equipped: { ...(endSnap.equipped || {}) },
        };
      }
    }

    refreshProjectVerification(task, bot, this.memoryManager);
    const verification = verifyTaskCompletion(task, { strictQuantity: true });
    if (!verification.verified) {
      return failToFallback(verification.critique || verification.errorCode || 'Strict verification incomplete');
    }

    const summary = `Completed locally via stored brain thought process (${match.steps.map((s) => s.tool).join(' -> ')}): ${match.thoughtSummary}`;
    messages.push({ role: 'assistant', content: summary });
    return {
      status: 'completed',
      localThought: true,
      thoughtKey: match.thoughtKey,
      executedTools,
      finalText: summary,
      messages,
    };
  }

  /**
   * Preload static instructions, skill Markdown files, and cached tool schemas
   * at startup so the first planning request executes with zero cold setup work.
   */
  preload() {
    const botUsername = this.config?.minecraft?.username || 'AI_Bot';
    const allowChat = String(this.config?.chat?.allowAutonomousChat ?? true);
    const lowFood = String(this.config?.safety?.lowFoodThreshold ?? 14);
    const critHealth = String(this.config?.safety?.criticalHealthThreshold ?? 5);
    const sig = `${botUsername}|${allowChat}|${lowFood}|${critHealth}`;

    if (this._preloadedSignature !== sig || !this._preloadedSystemPrompt) {
      this._preloadedSystemPrompt = buildSystemPrompt({
        botUsername,
        config: this.config,
      });
      this._preloadedSignature = sig;
    }

    if (this.skillLoader && typeof this.skillLoader.preload === 'function') {
      this.skillLoader.preload();
    }
    if (this.toolCaller?.registry && typeof this.toolCaller.registry.toOpenAITools === 'function') {
      this.toolCaller.registry.toOpenAITools(null);
    }

    return {
      systemPromptLength: this._preloadedSystemPrompt.length,
      skillsLoaded: this.skillLoader?._skills?.length || 0,
    };
  }

  selectToolCategories({ instruction, conversationHistory = [], recoveryHint = null, stateSnapshot = null } = {}) {
    if (this.config?.ai?.scopeToolsByIntent === false) return null;
    if (recoveryHint) {
      return null;
    }
    const hadToolFailure = Array.isArray(conversationHistory) && conversationHistory.some(
      (m) => m?.role === 'tool' && typeof m.content === 'string' && m.content.includes('"ok":false')
    );
    if (hadToolFailure) {
      return null;
    }

    const text = String(instruction || '').toLowerCase();
    if (!text) return null;

    // Multi-stage progression objectives need the full toolset on Cycle 1
    if (/\b(beat\s+the\s+game|speedrun|ender\s+dragon|dragon|stronghold|end\s+portal|nether|blaze|wither)\b/i.test(text)) {
      return null;
    }

    const isCreativeMode = stateSnapshot?.gameMode === 'creative' || stateSnapshot?.gameMode === 1;
    const cats = new Set(['system', 'movement', 'inventory', 'perception']);
    let matchedDomain = false;

    if (/\b(mine|mining|dig|collect|gather|chop|cut|log|wood|ore|stone|cobble|coal|iron|gold|diamond|emerald|redstone|lapis|obsidian|sand|dirt|gravel|tunnel|stair|excavat|vein|tree|sapling|flint|clear_area|flatten|nuke)\b/i.test(text)) {
      cats.add('mining');
      if (!isCreativeMode) {
        cats.add('crafting');
        cats.add('storage');
      }
      matchedDomain = true;
    }
    if (/\b(craft|smelt|cook|furnace|make|pickaxe|axe|sword|shovel|hoe|armor|helmet|chestplate|leggings|boots|shield|torch|plank|stick|tool|gear|ingot|charcoal|bread|bed|chest|bucket|shears)\b/i.test(text)) {
      cats.add('crafting');
      cats.add('mining');
      cats.add('storage');
      matchedDomain = true;
    }
    if (/\b(build|house|home|cabin|cottage|tower|bridge|wall|roof|floor|door|window|balcony|climb|climbing|foothold|scaffold|repair|fix|patch|restore|schem|tropica|blueprint|edit|extend|expand|upper|remodel|finish|undo|rollback|revert|continue|resume)\b|roll\s+back|\b(?:add|make|install|extend|put)\s+(?:a\s+|an\s+|the\s+|some\s+)?(?:stairs?|ladder)\b/i.test(text)) {
      cats.add('building');
      if (!isCreativeMode) {
        cats.add('mining');
        cats.add('crafting');
        cats.add('storage');
      }
      matchedDomain = true;
    }
    if (/\b(attack|kill|hunt|fight|defend|guard|mob|zombie|skeleton|creeper|spider|enderman|food|meat|beef|pork|mutton|chicken|eat|hunger|health|survive|sheep|cow|pig|goat)\b/i.test(text)) {
      cats.add('combat');
      matchedDomain = true;
    }
    if (/\b(chest|store|deposit|withdraw|put\s+away|dump|drop|sort|stash|barrel)\b/i.test(text)) {
      cats.add('storage');
      matchedDomain = true;
    }
    if (/\b(bed|sleep|night|respawn|door|gate|trapdoor|lever|button|bell|villager|trade|emerald|cleric|librarian|bucket|water_bucket|lava_bucket|flint_and_steel|portal|obsidian|ender_eye|shears|bone_meal|hoe|farm|seed|crop|surface)\b/i.test(text)) {
      cats.add('interaction');
      matchedDomain = true;
    }

    return matchedDomain ? Array.from(cats) : null;
  }

  /**
   * Decompose a natural-language instruction into an ordered task plan.
   * Uses fast local decomposition by default to save an LLM round-trip, or OpenRouter when AI_LLM_DECOMPOSE=true.
   */
  async decomposeObjective({ instruction, stateSnapshot = null, memoryContext = null, requestedBy = null, abortSignal = null, requiredSkillIds = [] }) {
    // A pinned Markdown workflow supplies its checklist without a second model request.
    const playbookSteps = requiredSkillIds.flatMap(id => numberedSkillSteps(this.skillLoader?.getSkill(id)));
    if (playbookSteps.length) return playbookSteps.map((step, index) => ({
      ...step, index, type: 'general', status: index === 0 ? 'in_progress' : 'pending',
    }));
    const localMatch = this.matchLocalThoughtProcess({ instruction, stateSnapshot, requestedBy });
    if (localMatch && Array.isArray(localMatch.steps) && localMatch.steps.length > 0) {
      return localMatch.steps.map((s, idx) => ({
        id: `local_${idx + 1}`,
        index: idx,
        title: String(s.title || s.tool || `Step ${idx + 1}`).slice(0, 120),
        type: String(localMatch.goalKind || 'general'),
        tool: s.tool,
        args: s.args || {},
        localThoughtKey: localMatch.thoughtKey,
        status: idx === 0 ? 'in_progress' : 'pending',
      }));
    }

    const fallbackPlan = this._heuristicDecompose(instruction, stateSnapshot);
    if (!this.config?.ai?.llmDecompose || abortSignal?.aborted) {
      return fallbackPlan;
    }

    try {
      const prompt = buildDecompositionPrompt({
        instruction,
        stateSnapshot,
        memoryContext,
      });

      const completion = await this.openrouter.chatCompletion({
        messages: [
          {
            role: 'system',
            content: 'You are a concise Minecraft planning assistant. Respond with valid JSON only.',
          },
          { role: 'user', content: prompt },
        ],
        maxTokens: 500,
        temperature: 0.1,
        abortSignal,
      });

      const parsed = this._extractJsonObject(completion.content);
      if (parsed && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
        return parsed.steps.slice(0, 10).map((s, idx) => ({
          index: idx,
          title: String(s.title || `Step ${idx + 1}`).slice(0, 120),
          type: String(s.type || 'general'),
          status: idx === 0 ? 'in_progress' : 'pending',
        }));
      }
    } catch (err) {
      if (err.code === 'INVALID_API_KEY' || err.code === 'INSUFFICIENT_CREDITS' || err.code === 'MISSING_API_KEY') {
        throw err;
      }
      if (this.logger) {
        this.logger.warn(`Objective decomposition fell back to heuristic plan: ${err.message}`);
      }
    }

    return fallbackPlan;
  }

  /**
   * Execute one LLM reasoning & tool-calling cycle for the active task.
   */
  async runReasoningCycle({
    task,
    bot,
    stateSnapshot,
    conversationHistory,
    recoveryHint = null,
    abortSignal = null,
    onToolResult = null,
    onThought = null,
    onChecklistUpdate = null,
  }) {
    this.preload();
    let systemPrompt = this._preloadedSystemPrompt;

    if (task.requestedBy === 'survival-starter' && normalizeGameMode(bot?.game?.gameMode ?? stateSnapshot?.gameMode) === 'survival') {
      // Older saved starter plans have numbered general steps but no milestone IDs.
      // Only upgrade the original book plan. Player/tool-generated checklists keep their own cursor.
      if (task.plan?.length && task.progress?.requiredSkillIds?.includes('early-survival') &&
          task.plan.every((step, index) => step.index === index && step.type === 'general' && !step.milestone && !step.tool)) {
        const book = numberedSkillSteps(this.skillLoader?.getSkill?.('early-survival'));
        if (book.length === task.plan.length && book.every((s, i) => s.milestone && task.plan[i].title.split(' ')[0] === s.title.split(' ')[0])) {
          task.plan.forEach((step, i) => { step.milestone = book[i].milestone; });
        }
      }
      focusStarterPlan(task, stateSnapshot);
    }
    const memoryContext = this.memoryManager
      ? this.memoryManager.getRelevantContext({
          query: task.instruction,
          position: stateSnapshot?.position || bot?.entity?.position || null,
          dimension: stateSnapshot?.dimension || bot?.game?.dimension || 'overworld',
          stateSnapshot,
          task,
        })
      : null;
    const worldModel = buildWorldModel({ stateSnapshot, memoryContext, task });

    const fastMode = this.config?.ai?.fastMode !== false;
    const learnedLessons = this.autoLearner
      ? this.autoLearner.getRelevantLearnings(task.instruction, fastMode ? 2 : 4, { stateSnapshot })
      : [];

    const currentStepTitle = Array.isArray(task.plan) ? task.plan[task.currentStep]?.title : null;
    const skillQuery = conversationHistory?.length && currentStepTitle
      ? `${task.instruction} ${currentStepTitle}`
      : task.instruction;
    const relevantSkills = this.skillLoader
      ? this.skillLoader.getRelevantSkills(skillQuery, {
          maxSkills: fastMode ? 2 : 3,
          maxCharsPerSkill: fastMode ? 1700 : 2000,
        })
      : [];
    const requiredSkills = (task.progress?.requiredSkillIds || [])
      .map(id => this.skillLoader?.getSkill?.(id))
      .filter(skill => skill?.enabled && skill.body)
      .map(skill => ({ id: skill.id, name: skill.name, description: skill.description, body: skill.body.slice(0, fastMode ? 1700 : 2000) }));
    const survivalGuidance = this.survivalGuidance(stateSnapshot, bot);
    const liveMode = bot?.game?.gameMode ?? stateSnapshot?.gameMode;
    if (liveMode !== undefined && normalizeGameMode(liveMode) !== 'survival') {
      for (let i = requiredSkills.length - 1; i >= 0; i--) if (requiredSkills[i].id === 'early-survival') requiredSkills.splice(i, 1);
    }
    if (survivalGuidance) {
      const prior = requiredSkills.findIndex(s => s.id === survivalGuidance.id);
      if (prior >= 0) requiredSkills.splice(prior, 1);
      requiredSkills.unshift(survivalGuidance);
      systemPrompt += `\n\n${survivalGuidance.body}`;
    }
    const requiredIds = new Set(requiredSkills.map(skill => skill.id));
    const matchedSkills = [...requiredSkills, ...relevantSkills.filter(skill => !requiredIds.has(skill.id) &&
      (skill.id !== 'early-survival' || survivalGuidance))].slice(0, fastMode ? 2 : 3);
    const promptSkill = skill => survivalGuidance && skill.id === survivalGuidance.id
      ? { ...skill, body: 'The complete early-survival skill is pinned in the system message for every request. Apply only unmet prerequisites while preserving the current objective.' }
      : skill;

    const toolCategories = this.selectToolCategories({
      instruction: task.instruction,
      conversationHistory,
      recoveryHint,
      stateSnapshot,
    });
    if ((survivalGuidance || task.progress?.modeChange?.to === 'survival') && Array.isArray(toolCategories)) {
      for (const category of ['combat', 'crafting', 'mining']) if (!toolCategories.includes(category)) toolCategories.push(category);
    }

    const messages = Array.isArray(conversationHistory) ? [...conversationHistory] : [];

    if (messages.length === 0) {
      if (typeof onThought === 'function' && matchedSkills.length > 0) {
        await onThought({
          thought: `Loaded ${matchedSkills.length} skill(s): ${matchedSkills.map((s) => s.name).join(', ')}`,
          kind: 'skill',
          round: 0,
        });
      }
      const activeBuild = getActiveBuildSite({
        task,
        memoryManager: this.memoryManager,
        dimension: stateSnapshot?.dimension || bot?.game?.dimension || 'overworld',
      });
      let spatialView = null;
      if (bot?.entity?.position && typeof bot.blockAt === 'function') {
        try {
          spatialView = buildSpatialSnapshot(bot, { radius: 5, includeFirstPerson: false });
        } catch (_err) {
          spatialView = null;
        }
      }
      messages.push({
        role: 'user',
        content: buildContextPrompt({
          instruction: task.instruction,
          requestedBy: task.requestedBy,
          stateSnapshot,
          spatialView,
          memoryContext,
          worldModel,
          learnedLessons,
          matchedSkills: matchedSkills.map(promptSkill),
          taskPlan: task.plan?.[task.currentStep]?.milestone ? [task.plan[task.currentStep]] : task.plan,
          activeBuildSite: activeBuild,
          task,
        }),
      });
    } else {
      const checklistSummary =
        task.plan?.[task.currentStep]?.milestone ? `Current survival milestone: ${currentStepTitle}` :
        Array.isArray(task.plan) && task.plan.length > 0
          ? `Checklist status: ${task.plan.map((s, idx) => `${idx + 1}.[${s.status}] ${s.title}`).join(' | ')}`
          : '';
      const activeBuild = getActiveBuildSite({
        task,
        memoryManager: this.memoryManager,
        dimension: stateSnapshot?.dimension || bot?.game?.dimension || 'overworld',
      });
      const updateLines = [
        `CYCLE UPDATE (step ${task.currentStep + 1}/${Math.max(1, task.plan.length)}):`,
        `CURRENT OBJECTIVE: "${task.instruction}"`,
        task.progress?.modeChange ? `BUILD MODE HANDOFF: ${JSON.stringify(task.progress.modeChange)}. Keep the same project/design/site. Survival: acquire missing tools/materials/food and resume. Creative: skip gathering and continue the saved build.` : '',
        `LIVE CONTEXT: ${JSON.stringify(task.progress?.executionContext || {})}. Prior commands and learned examples are history, not pending instructions. Only execute the current objective.`,
        `LIVE GAME MODE: ${stateSnapshot?.gameMode ?? bot?.game?.gameMode ?? 'unknown'}. Capabilities: ${JSON.stringify(stateSnapshot?.capabilities || {})}. Creative has unlimited obtainable items, flight, and tool-free breaking; do not mine resources or collect food for construction.`,
        task.progress?.projectId ? `SAVED PROJECT: ${JSON.stringify(memoryContext?.projects?.find(project => project.id === task.progress.projectId) || { id: task.progress.projectId })}. Continue at the original coordinates; do not select a new house/site.` : '',
        activeBuild ? formatActiveBuildHint(activeBuild) : '',
        checklistSummary,
        matchedSkills.length ? `CURRENT SKILL GUIDANCE:\n${requiredSkills.length ? requiredSkills.map(promptSkill).map(skill => `${skill.name}:\n${skill.body}`).join('\n') + '\n' + compactSkillReminder(matchedSkills.filter(skill => !requiredIds.has(skill.id)), 600) : compactSkillReminder(matchedSkills)}` : '',
        `WORLD MODEL: ${JSON.stringify({ checklist: worldModel.checklist, activeBuild: worldModel.activeBuild, knownLocations: worldModel.knownLocations })}`,
        memoryContext?.experienceBrain ? `EXPERIENCE BRAIN (observed evidence; adapt to current state): ${JSON.stringify(memoryContext.experienceBrain)}` : '',
        stateSnapshot
          ? `Pos: ${JSON.stringify(stateSnapshot.position)}, HP: ${stateSnapshot.health}/20, Food: ${stateSnapshot.food}/20, Equipped: ${JSON.stringify(stateSnapshot.equipped || {})}, Inventory: ${JSON.stringify(stateSnapshot.inventoryCounts || {})}`
          : '',
        recoveryHint
          ? `RECOVERY GUIDANCE: ${recoveryHint}`
          : 'Continue remaining checklist steps via run_checklist or finish cleanly once verified.',
      ].filter(Boolean);

      messages.push({
        role: 'user',
        content: updateLines.join('\n'),
      });
    }

    const handleToolResult = async (event) => {
        task.progress = task.progress || {};
        // Runtime tool intent covers arbitrary object names without maintaining
        // a separate list of every structure a player could request.
        if (!getTaskStructureObjective(task)) {
          if (['build_blueprint', 'build_schematic'].includes(event.toolCall.name)) {
            task.progress.inferredConstruction = 'build';
          } else if (
            event.toolCall.name === 'place_block' ||
            (event.toolCall.name === 'edit_structure' &&
              event.toolCall.arguments?.operations?.some((op) => op.op !== 'clear'))
          ) {
            task.progress.inferredConstruction = 'modify';
          }
        }
        if (['edit_structure', 'add_upper_floor', 'build_blueprint', 'build_schematic', 'place_block', 'mine_block', 'excavate_pattern', 'clear_area', 'continue_project'].includes(event.toolCall.name)) {
          task.progress.structureVerification = null;
          task.progress.buildVerification = null;
          task.progress.additionVerification = null;
          task.progress.projectWorldVerification = null;
        }
        if (getTaskStructureObjective(task) === 'modify') {
          recordAdditionTargets(task, event.toolCall, event.result, bot);
        }
        if (event.toolCall.name === 'build_blueprint' && isVerifiedBlueprint(event.result)) {
          task.progress.buildVerification = {
            totalPlanned: event.result.totalPlanned,
            verifiedCount: event.result.verifiedCount,
            origin: event.result.origin,
          };
        }
        if (event.toolCall.name === 'build_schematic' && isVerifiedSchematic(event.result)) {
          const verifiedCount = event.result.verifiedCount ?? event.result.placed ?? 0;
          task.progress.structureVerification = { isIntact: true, method: 'exact_schematic', planId: event.result.planId };
          task.progress.buildVerification = {
            method: 'exact_schematic',
            planId: event.result.planId,
            verifiedCount,
            totalPlanned: verifiedCount,
            origin: event.result.origin,
          };
        }
        if (
          ['build_blueprint', 'build_schematic', 'edit_structure', 'add_upper_floor', 'place_block'].includes(event.toolCall.name) &&
          (event.result.placed > 0 || event.result.placedCount > 0 || event.result.clearedCount > 0 || event.result.placedBlock)
        ) {
          task.progress.constructionChanged = true;
          task.progress.structureEditCount = (task.progress.structureEditCount || 0) + 1;
        }
        if ((event.toolCall.name === 'clear_area' && event.result.clearedCount > 0) ||
            (event.toolCall.name === 'continue_project' && (event.result.placed > 0 || event.result.placedCount > 0 || event.result.clearedCount > 0 || event.result.complete))) {
          task.progress.structureEditCount = (task.progress.structureEditCount || 0) + 1;
        }
        if (event.toolCall.name === 'scan_structure') {
          const project = this.memoryManager?.projects?.get(task.progress.projectId);
          if (project && !scanCoversProject(event.result, project) && event.result.damageReport) {
            event.result.damageReport = { ...event.result.damageReport, enclosureIntact: event.result.damageReport.isIntact, isIntact: false, overallVerdict: 'PARTIAL_SCAN', issues: [...(event.result.damageReport.issues || []), 'This scan omits part of the saved project and cannot certify the entire build.'] };
          }
          if (event.result.ok && task.progress.additionBaseY === undefined) {
            task.progress.additionBaseY = event.result.bounds?.min?.y;
          }
          task.progress.structureVerification = event.result.ok ? event.result.damageReport : null;
          if (event.result.ok && event.result.damageReport?.isIntact && task.progress.constructionChanged) {
            task.progress.buildVerification = { scannedIntact: true, bounds: event.result.bounds };
          }
        }
        if (event.toolCall.name === 'continue_project') refreshProjectVerification(task, bot, this.memoryManager);
        if (onToolResult) await onToolResult(event);
    };

    let cycleResult;
    const registry = this.toolCaller?.registry;
    const cachedPlan = (
      this.config?.ai?.enablePromptCache !== false &&
      !task.progress?.requiredSkillIds?.length &&
      !task.progress?.localProjectPending &&
      !task.progress?.projectId &&
      !task.progress?.resumeExistingProject &&
      !task.progress?.cacheAttempted &&
      !recoveryHint &&
      (!Array.isArray(conversationHistory) || conversationHistory.length === 0) &&
      this.memoryManager?.getCachedPromptPlan &&
      registry
    )
      ? this.memoryManager.getCachedPromptPlan({
          instruction: task.instruction,
          gameMode: stateSnapshot?.gameMode ?? bot?.game?.gameMode,
          dimension: stateSnapshot?.dimension ?? bot?.game?.dimension,
        })
      : null;

    if (cachedPlan && registry.has?.(cachedPlan.toolName) && (!toolCategories || toolCategories.includes(registry.get?.(cachedPlan.toolName)?.category))) {
      task.progress ||= {};
      task.progress.cacheAttempted = true;
      await onThought?.({ thought: `Reusing cached plan (${cachedPlan.toolName}) from SQLite cache; skipping redundant LLM design turn.`, kind: 'plan' });
      const cachedContext = {
        bot,
        task,
        config: this.config,
        memoryManager: this.memoryManager,
        logger: this.logger,
        abortSignal,
        executeTool: (subName, subArgs, subCtx) => registry.executeTool(subName, subArgs, subCtx || { bot, task, config: this.config, memoryManager: this.memoryManager, abortSignal }),
      };
      const result = await registry.executeTool(cachedPlan.toolName, cachedPlan.args, cachedContext);
      await handleToolResult({ toolCall: { name: cachedPlan.toolName, arguments: cachedPlan.args }, result });
      refreshProjectVerification(task, bot, this.memoryManager);
      if (result?.ok) {
        if (task.progress?.localProjectPending) {
          cycleResult = {
            status: 'budget_exhausted',
            localContinuation: true,
            messages: [...messages, { role: 'user', content: 'CACHED BUILD STARTED: ' + JSON.stringify({ projectId: result.projectId, placed: result.placed, remainingBlocks: result.remainingBlocks }) }],
            executedTools: [{ name: cachedPlan.toolName, args: cachedPlan.args, result }],
          };
        } else if (!getStructureCompletionIssue(task)) {
          return {
            status: 'completed',
            localContinuation: true,
            finalText: `Completed "${task.instruction}" using cached plan (${cachedPlan.toolName}).`,
            messages,
            executedTools: [{ name: cachedPlan.toolName, args: cachedPlan.args, result }],
          };
        }
      } else {
        this.memoryManager?.invalidateCachedPromptPlan?.({
          instruction: task.instruction,
          gameMode: stateSnapshot?.gameMode ?? bot?.game?.gameMode,
          dimension: stateSnapshot?.dimension ?? bot?.game?.dimension,
        });
      }
    }

    if (!cycleResult && task.progress?.localProjectPending && !recoveryHint && registry?.has?.('continue_project')) {
      await onThought?.({ thought: 'Continuing the saved project locally at its original coordinates; no model request for this batch.', kind: 'plan' });
      const args = { projectId: task.progress.projectId };
      const result = await registry.executeTool('continue_project', args, { bot, task, config: this.config, memoryManager: this.memoryManager, abortSignal });
      await handleToolResult({ toolCall: { name: 'continue_project', arguments: args }, result });
      cycleResult = {
        status: 'budget_exhausted',
        localContinuation: true,
        messages: [...messages, { role: 'user', content: 'LOCAL SAVED-PROJECT RESULT: ' + JSON.stringify({ projectId: result.projectId, complete: result.complete, remainingBlocks: result.remainingBlocks, pendingComponents: result.pendingComponents, errorCode: result.errorCode, missingMaterials: result.missingMaterials, error: result.error }) }],
        executedTools: [{ name: 'continue_project', args, result }],
      };
    } else if (!cycleResult) {
      cycleResult = await this.toolCaller.runCycle({
        systemPrompt,
        messages,
        categories: toolCategories,
        toolContext: {
          bot,
          config: this.config,
          memoryManager: this.memoryManager,
          logger: this.logger,
          abortSignal,
          task,
          onChecklistUpdate,
        },
        maxToolCalls: this.config.ai.maxToolCallsPerCycle,
        onToolResult: handleToolResult,
        onThought,
      });
    }

    if (getTaskStructureObjective(task) === 'modify') {
      task.progress ||= {};
      verifyAdditions(task, bot);
    }
    if (cycleResult.status === 'completed') refreshProjectVerification(task, bot, this.memoryManager);
    const completionIssue = getStructureCompletionIssue(task);
    if (completionIssue && cycleResult.status === 'completed') {
      task.progress ||= {};
      const editCount = task.progress.structureEditCount || 0;
      if (!cycleResult.executedTools?.length) {
        cycleResult.status = 'blocked';
        cycleResult.errorCode = 'NO_PROGRESS';
        cycleResult.finalText = completionIssue + (!claimsCompletion(cycleResult.finalText) && cycleResult.finalText ? ` ${cycleResult.finalText}` : '');
      } else {
        task.progress.unverifiedStructureAnswers = task.progress.lastUnverifiedEditCount === editCount
          ? (task.progress.unverifiedStructureAnswers || 0) + 1
          : 1;
        task.progress.lastUnverifiedEditCount = editCount;
        if (task.progress.unverifiedStructureAnswers >= 2) {
          cycleResult.status = 'blocked';
          cycleResult.errorCode = 'NO_PROGRESS';
          cycleResult.finalText = `${completionIssue} Repeated completion answers without construction progress.`;
        } else {
          cycleResult.status = 'budget_exhausted';
          cycleResult.finalText = completionIssue;
          cycleResult.messages.push({
            role: 'user',
            content: task.progress.projectPendingComponents > 0
              ? 'The saved project is unfinished. Use continue_project at the original site, or resolve its reported missing materials/blocker. Do not survey or build a different house.'
              : Object.values(task.progress.clearAreaPlans || {}).some(plan => !plan.complete)
              ? 'Area clearing is incomplete. Continue clear_area with the SAME returned planId and bounds. Resolve reported failed coordinates if blocked.'
              : getTaskStructureObjective(task) === 'modify'
              ? 'The requested additions are not complete. Use the observed geometry and your chosen design to gather/craft missing materials and execute the next small blueprint or edit batch. Cover every requested component. Verify the new target blocks; a scan of the old structure is not evidence that additions exist. Adapt the design or report the exact blocker when necessary.'
              : getTaskStructureObjective(task) === 'repair'
                ? 'The repair is not complete. Movement, scans, and checklist success do not repair blocks. Use the last scan bounds, matching palette, and defect coordinates to gather/craft needed materials and execute edit_structure, then scan the SAME full bounds to verify. Do not restart discovery. If safe repair is blocked, state the exact blocker.'
                : task.progress?.activeBuildSite
                  ? formatActiveBuildHint(task.progress.activeBuildSite)
                  : 'The build objective is not complete. Inspection, material gathering, and narration do not complete a house. Execute build_schematic(planId) (via list_schematics -> find_flat_build_site -> inspect_schematic) or build_blueprint at the selected site and check totalPlanned, verifiedCount, remainingBlocks, and failedCount; alternatively verify actual structure edits with a full scan. If the site/design is ambiguous, report the exact missing detail.',
          });
        }
      }
    } else if (!completionIssue && task.progress) {
      delete task.progress.unverifiedStructureAnswers;
      delete task.progress.lastUnverifiedEditCount;
    }

    return cycleResult;
  }

  _extractJsonObject(text) {
    if (!text || typeof text !== 'string') return null;
    const stripped = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
    try {
      return JSON.parse(stripped);
    } catch (_err) {
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(stripped.slice(start, end + 1));
        } catch (_innerErr) {
          return null;
        }
      }
      return null;
    }
  }

  _heuristicDecompose(instruction, stateSnapshot = null) {
    const lower = String(instruction || '').toLowerCase();
    const steps = [{ title: 'Inspect status, inventory, and surroundings', type: 'inspect' }];
    const creative = stateSnapshot?.gameMode === 'creative' || stateSnapshot?.gameMode === 1;

    if (isUndoBuildObjective(instruction)) {
      return [
        { title: 'Preview the most recent recorded edit batch and confirm it is the requested undo', type: 'inspect' },
        { title: 'Roll back that exact batch only if all targets are safe', type: 'build' },
        { title: 'Verify restored block names and states at the previewed coordinates', type: 'verify' },
      ];
    }

    if (creative && getStructureObjective(instruction)) {
      return [
        { title: 'Inspect build site or existing structure and choose design coordinates', type: 'inspect' },
        { title: 'Construct using creative materials and flight through blueprint/schematic/edit tools', type: 'build' },
        { title: 'Verify all requested blocks and architectural components', type: 'verify' },
      ];
    }

    const isRepairTask =
      lower.includes('fix') ||
      lower.includes('repair') ||
      lower.includes('patch') ||
      lower.includes('damage') ||
      lower.includes('broken') ||
      lower.includes('hole') ||
      lower.includes('remodel') ||
      lower.includes('cluster') ||
      lower.includes('clean') ||
      ((lower.includes('house') || lower.includes('roof') || lower.includes('wall') || lower.includes('shelter')) &&
        (lower.includes('finish') || lower.includes('complete') || lower.includes('check') || lower.includes('inspect')));

    if (getStructureObjective(instruction) === 'modify') {
      steps.push(
        { title: 'Inspect existing structure and choose addition coordinates', type: 'inspect' },
        { title: 'Gather or craft matching materials for all requested additions', type: 'gather' },
        { title: 'Execute requested additions through blueprint/edit batches', type: 'build' },
        { title: 'Verify every requested component at its intended coordinates', type: 'verify' }
      );
    } else if (lower.includes('armor') || lower.includes('smelt') || lower.includes('ingot')) {
      steps.push(
        { title: 'Check crafting and smelting dependencies', type: 'craft' },
        { title: 'Gather missing raw ores, stone, and fuel', type: 'gather' },
        { title: 'Smelt ores in furnace and craft items', type: 'smelt' },
        { title: 'Verify crafted result in inventory', type: 'verify' }
      );
    } else if (isRepairTask) {
      steps.push(
        { title: 'Scan full 3D structure layers, gaps, and debris via scan_structure', type: 'inspect' },
        { title: 'Gather or craft matching materials missing for repairs', type: 'gather' },
        { title: 'Clear debris and patch missing walls/roof/floor via edit_structure', type: 'build' },
        { title: 'Re-scan structure to confirm repairs are complete', type: 'verify' }
      );
    } else if (lower.includes('schematic')) {
      steps.push(
        { title: 'Find flat build site, list schematics, and inspect selected schematic', type: 'build' },
        { title: 'Gather or craft missing schematic construction materials', type: 'gather' },
        { title: 'Construct structure via build_schematic using inspected planId', type: 'build' },
        { title: 'Verify completed build and save location', type: 'verify' }
      );
    } else if (lower.includes('build') || lower.includes('house') || lower.includes('base') || lower.includes('shelter')) {
      steps.push(
        { title: 'Calculate schematic or blueprint materials and inspect build area', type: 'build' },
        { title: 'Gather or craft missing construction materials', type: 'gather' },
        { title: 'Construct structure via build_schematic or blueprint engine', type: 'build' },
        { title: 'Verify completed build and save location', type: 'verify' }
      );
    } else if (lower.includes('collect') || lower.includes('mine') || lower.includes('find') || lower.includes('get')) {
      steps.push(
        { title: 'Verify required tools and locate target resource', type: 'gather' },
        { title: 'Mine and collect requested resources', type: 'gather' },
        { title: 'Verify collected inventory count', type: 'verify' }
      );
    } else {
      steps.push(
        { title: 'Execute requested gameplay actions', type: 'general' },
        { title: 'Verify objective completion', type: 'verify' }
      );
    }

    return steps.map((s, index) => ({
      index,
      title: s.title,
      type: s.type,
      status: index === 0 ? 'in_progress' : 'pending',
    }));
  }
}

module.exports = {
  Planner,
};
