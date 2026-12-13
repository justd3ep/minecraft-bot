'use strict';

const { buildSystemPrompt, buildContextPrompt, buildDecompositionPrompt } = require('./prompts');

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
  }

  /**
   * Decompose a natural-language instruction into an ordered task plan.
   * Uses fast local decomposition by default to save an LLM round-trip, or OpenRouter when AI_LLM_DECOMPOSE=true.
   */
  async decomposeObjective({ instruction, stateSnapshot = null, memoryContext = null, abortSignal = null }) {
    const fallbackPlan = this._heuristicDecompose(instruction);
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
    const systemPrompt = buildSystemPrompt({
      botUsername: this.config.minecraft.username,
      config: this.config,
    });

    const memoryContext = this.memoryManager
      ? this.memoryManager.getRelevantContext({
          query: task.instruction,
          position: stateSnapshot?.position || bot?.entity?.position || null,
          dimension: stateSnapshot?.dimension || bot?.game?.dimension || 'overworld',
        })
      : null;

    const learnedLessons = this.autoLearner
      ? this.autoLearner.getRelevantLearnings(task.instruction, 5)
      : [];

    const matchedSkills = this.skillLoader
      ? this.skillLoader.getRelevantSkills(task.instruction, { maxSkills: 3, maxCharsPerSkill: 1150 })
      : [];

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
        checklistSummary,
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

    const cycleResult = await this.toolCaller.runCycle({
      systemPrompt,
      messages,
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
      onToolResult: async (event) => {
        task.progress = task.progress || {};
        if (['edit_structure', 'build_blueprint', 'place_block', 'mine_block', 'excavate_pattern'].includes(event.toolCall.name)) {
          task.progress.structureVerification = null;
        }
        if (event.toolCall.name === 'scan_structure') {
          task.progress.structureVerification = event.result.ok ? event.result.damageReport : null;
        }
        if (onToolResult) await onToolResult(event);
      },
      onThought,
    });

    const repairObjective = /\b(fix|repair|patch|finish|restore)\b/i.test(task.instruction) &&
      /\b(house|building|structure|shelter|roof|walls?|cottage)\b/i.test(task.instruction);
    if (repairObjective && cycleResult.status === 'completed' && !task.progress?.structureVerification?.isIntact) {
      cycleResult.status = 'budget_exhausted';
      cycleResult.finalText = 'Structure repair has not been verified.';
      cycleResult.messages.push({
        role: 'user',
        content: 'Repair completion is not verified. Scan the full target structure after the latest edits. Address confirmed defects and missing materials; do not claim the house is fine without evidence. Preserve intentional openings and roof design.',
      });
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

  _heuristicDecompose(instruction) {
    const lower = String(instruction || '').toLowerCase();
    const steps = [{ title: 'Inspect status, inventory, and surroundings', type: 'inspect' }];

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

    if (lower.includes('armor') || lower.includes('smelt') || lower.includes('ingot')) {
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
    } else if (lower.includes('build') || lower.includes('house') || lower.includes('base') || lower.includes('shelter')) {
      steps.push(
        { title: 'Calculate blueprint materials and inspect build area', type: 'build' },
        { title: 'Gather or craft missing construction materials', type: 'gather' },
        { title: 'Construct structure via blueprint engine', type: 'build' },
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
