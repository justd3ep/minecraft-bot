'use strict';

const { buildSystemPrompt, buildContextPrompt, buildDecompositionPrompt } = require('./prompts');
const { getStructureObjective, getTaskStructureObjective, getStructureCompletionIssue, isVerifiedBlueprint, isVerifiedSchematic } = require('./objective');
const { recordAdditionTargets, verifyAdditions } = require('../planning/addition-verifier');
const { refreshProjectVerification, scanCoversProject, claimsCompletion } = require('../planning/construction-verifier');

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

  selectToolCategories({ instruction, conversationHistory = [], recoveryHint = null } = {}) {
    if (this.config?.ai?.scopeToolsByIntent === false) return null;
    // Widen back to all tools during recovery or multi-cycle continuation so nothing is ever locked out
    if (recoveryHint || (Array.isArray(conversationHistory) && conversationHistory.length > 0)) {
      return null;
    }

    const text = String(instruction || '').toLowerCase();
    if (!text) return null;

    // Multi-stage progression objectives need the full toolset on Cycle 1
    if (/\b(beat\s+the\s+game|speedrun|ender\s+dragon|dragon|stronghold|end\s+portal|nether|blaze|wither)\b/i.test(text)) {
      return null;
    }

    const cats = new Set(['system', 'movement', 'inventory', 'perception']);
    let matchedDomain = false;

    if (/\b(mine|mining|dig|collect|gather|chop|cut|log|wood|ore|stone|cobble|coal|iron|gold|diamond|emerald|redstone|lapis|obsidian|sand|dirt|gravel|tunnel|stair|excavat|vein|tree|sapling|flint)\b/i.test(text)) {
      cats.add('mining');
      cats.add('crafting');
      cats.add('storage');
      matchedDomain = true;
    }
    if (/\b(craft|smelt|cook|furnace|make|pickaxe|axe|sword|shovel|hoe|armor|helmet|chestplate|leggings|boots|shield|torch|plank|stick|tool|gear|ingot|charcoal|bread|bed|chest|bucket|shears)\b/i.test(text)) {
      cats.add('crafting');
      cats.add('mining');
      cats.add('storage');
      matchedDomain = true;
    }
    if (/\b(build|house|home|cabin|shelter|cottage|tower|bridge|wall|roof|floor|door|window|stair|repair|fix|patch|restore|schem|tropica|blueprint|place|edit|extend|expand|upper|clear|remodel|finish)\b/i.test(text)) {
      cats.add('building');
      cats.add('mining');
      cats.add('crafting');
      cats.add('storage');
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
  async decomposeObjective({ instruction, stateSnapshot = null, memoryContext = null, abortSignal = null }) {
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
    const systemPrompt = this._preloadedSystemPrompt;

    const memoryContext = this.memoryManager
      ? this.memoryManager.getRelevantContext({
          query: task.instruction,
          position: stateSnapshot?.position || bot?.entity?.position || null,
          dimension: stateSnapshot?.dimension || bot?.game?.dimension || 'overworld',
          stateSnapshot,
        })
      : null;

    const fastMode = this.config?.ai?.fastMode !== false;
    const learnedLessons = this.autoLearner
      ? this.autoLearner.getRelevantLearnings(task.instruction, fastMode ? 4 : 5, { stateSnapshot })
      : [];

    const matchedSkills = this.skillLoader
      ? this.skillLoader.getRelevantSkills(task.instruction, {
          maxSkills: fastMode ? 2 : 3,
          maxCharsPerSkill: fastMode ? 750 : 1150,
        })
      : [];

    const toolCategories = this.selectToolCategories({
      instruction: task.instruction,
      conversationHistory,
      recoveryHint,
    });

    const messages = Array.isArray(conversationHistory) ? [...conversationHistory] : [];

    if (messages.length === 0) {
      if (typeof onThought === 'function' && matchedSkills.length > 0) {
        await onThought({
          thought: `Loaded ${matchedSkills.length} skill(s): ${matchedSkills.map((s) => s.name).join(', ')}`,
          kind: 'skill',
          round: 0,
        });
      }
      if (typeof onThought === 'function' && learnedLessons.length > 0) {
        await onThought({
          thought: `Using ${learnedLessons.length} learned rule(s): ${learnedLessons.join(' | ')}`,
          kind: 'playbook',
          round: 0,
        });
      }
      messages.push({
        role: 'user',
        content: buildContextPrompt({
          instruction: task.instruction,
          requestedBy: task.requestedBy,
          stateSnapshot,
          memoryContext,
          learnedLessons,
          matchedSkills,
          taskPlan: task.plan,
        }),
      });
    } else {
      const checklistSummary =
        Array.isArray(task.plan) && task.plan.length > 0
          ? `Checklist status: ${task.plan.map((s, idx) => `${idx + 1}.[${s.status}] ${s.title}`).join(' | ')}`
          : '';
      const updateLines = [
        `CYCLE UPDATE (step ${task.currentStep + 1}/${Math.max(1, task.plan.length)}):`,
        `CURRENT OBJECTIVE: "${task.instruction}"`,
        `LIVE CONTEXT: ${JSON.stringify(task.progress?.executionContext || {})}. Prior commands and learned examples are history, not pending instructions. Only execute the current objective.`,
        `LIVE GAME MODE: ${stateSnapshot?.gameMode ?? bot?.game?.gameMode ?? 'unknown'}. Capabilities: ${JSON.stringify(stateSnapshot?.capabilities || {})}. Creative has unlimited obtainable items, flight, and tool-free breaking; do not mine resources or collect food for construction.`,
        task.progress?.projectId ? `SAVED PROJECT: ${JSON.stringify(memoryContext?.projects?.find(project => project.id === task.progress.projectId) || { id: task.progress.projectId })}. Continue at the original coordinates; do not select a new house/site.` : '',
        checklistSummary,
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
        if (event.toolCall.name === 'clear_area' && event.result.clearedCount > 0 || event.toolCall.name === 'continue_project' && (event.result.placed > 0 || event.result.placedCount > 0 || event.result.clearedCount > 0)) {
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
      cycleResult = { status: 'budget_exhausted', localContinuation: true,
        messages: [...messages, { role: 'user', content: 'LOCAL SAVED-PROJECT RESULT: ' + JSON.stringify({ projectId: result.projectId, complete: result.complete, remainingBlocks: result.remainingBlocks, pendingComponents: result.pendingComponents, errorCode: result.errorCode }) }],
        executedTools: [{ name: 'continue_project', args, result }] };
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
              ? 'Area clearing is incomplete. Continue clear_area with the SAME returned planId; clear the remaining blocks within the existing bounds. Do not pick a new site or start construction before clearing completes. If blocked, report the failed coordinates and reason.'
              : getTaskStructureObjective(task) === 'modify'
              ? 'The requested additions are not complete. Use the observed geometry and your chosen design to gather/craft missing materials and execute the next small blueprint or edit batch. Cover every requested component. Verify the new target blocks; a scan of the old structure is not evidence that additions exist. Adapt the design or report the exact blocker when necessary.'
              : getTaskStructureObjective(task) === 'repair'
                ? 'The repair is not complete. Movement, scans, and checklist success do not repair blocks. Use the last scan bounds, matching palette, and defect coordinates to gather/craft needed materials and execute edit_structure, then scan the SAME full bounds to verify. Do not restart discovery. If safe repair is blocked, state the exact blocker.'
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
