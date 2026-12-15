'use strict';

const { getTaskStructureObjective, isGameplayObjective } = require('./objective');
const { assertTaskContext, liveContext } = require('../bot/runtime-context');

const OBSERVATION_TOOLS = new Set([
  'get_inventory',
  'get_player_status',
  'get_task_status',
  'recall_memory',
  'list_build_generators',
  'inspect_build_area',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
]);

// Initial one-time setup discovery lookups shouldn't burn scan/repair loop budget unless repeated
const ONE_SHOT_SETUP_TOOLS = new Set([
  'list_build_generators',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
]);

function ensureEfficiencyState(progress) {
  const efficiency = (progress.efficiency && typeof progress.efficiency === 'object')
    ? progress.efficiency
    : (progress.efficiency = {});
  if (!Number.isFinite(efficiency.requests)) efficiency.requests = 0;
  if (!Number.isFinite(efficiency.observations)) efficiency.observations = 0;
  if (!efficiency.failures || typeof efficiency.failures !== 'object') efficiency.failures = {};
  if (!efficiency.setupSeen || typeof efficiency.setupSeen !== 'object') efficiency.setupSeen = {};
  return efficiency;
}

/**
 * Executes an LLM tool-calling reasoning cycle with bounded iterations,
 * conversation window management, and structured tool results.
 */
class ToolCaller {
  constructor({ openrouter, registry, config, logger } = {}) {
    this.openrouter = openrouter;
    this.registry = registry;
    this.config = config;
    this.logger = logger;
  }

  /**
   * Run a multi-turn tool calling loop for one planning cycle until either:
   * - The LLM emits a final answer without tool calls
   * - The max tool-call budget for this cycle is reached
   * - The abort signal cancels execution
   */
  async runCycle({
    systemPrompt,
    messages,
    toolContext,
    maxToolCalls,
    categories = null,
    onToolResult = null,
    onThought = null,
  }) {
    const limit = maxToolCalls ?? this.config?.ai?.maxToolCallsPerCycle ?? 8;
    const tools = this.registry.toOpenAITools(categories);
    const workingMessages = this._trimConversation(systemPrompt, messages);
    // Persist limits across cycles; restarting a cycle must not reset spending.
    const progress = toolContext?.task
      ? (toolContext.task.progress ||= {})
      : {};
    if (toolContext?.task) progress.executionContext ||= liveContext(toolContext.bot, this.config);
    const efficiency = ensureEfficiencyState(progress);
    const requestLimit = this.config?.ai?.maxRequestsPerTask ?? 40;
    const observationLimit = this.config?.ai?.maxObservationCalls ?? 6;
    const structureObjective = getTaskStructureObjective(toolContext?.task);
    const providerConfig = this.openrouter.getProviderConfig?.() || this.config?.openrouter || {};
    const maxOutputTokens = this.config?.ai?.maxDecisionTokens ?? 4096;
    const baseOutputTokens = Math.min(providerConfig.maxTokens || 1500, maxOutputTokens);
    const maxOutputRecoveries = this.config?.ai?.maxOutputRecoveries ?? 2;
    const actionObjective = Boolean(structureObjective) || isGameplayObjective(toolContext?.task?.instruction);
    let blockedReason = null;
    const blocked = (errorCode, finalText) => ({
      status: 'blocked', errorCode, finalText, executedTools, messages: workingMessages,
    });
    const isObservation = (name) => OBSERVATION_TOOLS.has(name) ||
      this.registry.get?.(name)?.category === 'perception';
    const trackResult = (name, args, result) => {
      if (name === 'run_checklist' && Array.isArray(result?.stepResults)) return; // Executed checklists count their substeps individually.
      if (['build_blueprint', 'build_schematic', 'continue_project', 'edit_structure', 'add_upper_floor', 'place_block'].includes(name)) {
        const state = efficiency.construction ||= { failures: {}, verified: {} };
        const project = result?.projectId || progress.projectId || 'active-build';
        const verified = Number(result?.verifiedCount);
        if (Number.isFinite(verified) && verified > (state.verified[project] || 0)) {
          state.verified[project] = verified;
          state.failures = {};
        }
        if (result?.ok === false) {
          const target = result.failedSample?.[0];
          const targetPos = target?.pos || (Number.isFinite(target?.x) ? { x: target.x, y: target.y, z: target.z } : null);
          const pos = targetPos || result.area?.protectedConflict?.pos || result.origin || (Number.isFinite(args?.x) ? { x: args.x, y: args.y, z: args.z } : { x: args?.originX, y: args?.originY, z: args?.originZ });
          const key = JSON.stringify([project, pos?.x, pos?.y, pos?.z, target?.block || '', result.pauseReason || result.errorCode]);
          state.failures[key] = (state.failures[key] || 0) + 1;
          if (state.failures[key] >= 3) blockedReason = `Stopped repeated construction failure at ${JSON.stringify(pos)} without additional verified build progress. Movement or mining between retries does not resolve this blocker. ${result.error || ''}`;
        }
      }
      if (isObservation(name)) {
        if (ONE_SHOT_SETUP_TOOLS.has(name) && result?.ok && !efficiency.setupSeen?.[name]) {
          efficiency.setupSeen = { ...(efficiency.setupSeen || {}), [name]: true };
        } else {
          efficiency.observations += 1;
        }
      } else if (result?.ok && this.registry.get?.(name)?.category !== 'system' &&
                 !(structureObjective && this.registry.get?.(name)?.category === 'movement')) {
        efficiency.actionCalls = (efficiency.actionCalls || 0) + 1;
        efficiency.observations = 0;
        efficiency.setupSeen = {};
        efficiency.failures = {};
      }
      if (result?.ok === false) {
        const key = JSON.stringify([name, args, result.errorCode]);
        efficiency.failures[key] = (efficiency.failures[key] || 0) + 1;
        if (efficiency.failures[key] >= 3) {
          blockedReason = `Stopped after the same tool failed three times: ${name} (${result.errorCode}). ${result.error || ''}`;
        }
      }
    };

    let totalToolCallsExecuted = 0;
    const executedTools = [];
    let finalText = '';
    let rounds = 0;

    while (rounds < limit + 1) {
      try { assertTaskContext(toolContext?.task, toolContext?.bot, this.config); }
      catch (error) { return blocked(error.code, error.message); }
      if (toolContext?.abortSignal?.aborted) {
        return {
          status: 'cancelled',
          finalText: 'Cycle cancelled.',
          executedTools,
          messages: workingMessages,
        };
      }

      if (toolContext?.task?.progress?.localProjectPending) return {
        status: 'budget_exhausted', finalText: 'Saved work can continue locally without another model decision.', executedTools, messages: workingMessages,
      };
      if (blockedReason) return blocked('NO_PROGRESS', blockedReason);
      if (actionObjective && efficiency.observations >= observationLimit) {
        return blocked('NO_PROGRESS', `Stopped after ${efficiency.observations} inspection calls without a successful action. Repair/build remains unverified; review the last scan and target bounds before rerunning.`);
      }
      if (efficiency.requests >= requestLimit) {
        return blocked('TASK_REQUEST_LIMIT', `Stopped at the task limit of ${requestLimit} AI requests. Objective remains incomplete.`);
      }
      if (actionObjective && efficiency.observations >= 3) {
        workingMessages.push({
          role: 'user',
          content: 'You have enough inspection results. Act now using the supplied state/schematic/scan results: gather/craft missing materials or execute build_schematic(planId) / build_blueprint / edit_structure / add_upper_floor. Do not repeat scans, inspect_blocks, or status checks before taking action.',
        });
      }

      rounds += 1;
      efficiency.requests += 1;
      const completion = await this.openrouter.chatCompletion({
        messages: this._trimConversation(systemPrompt, workingMessages),
        tools,
        // Keep 'auto' universally; providers like Meta reject tool_choice: 'none'
        toolChoice: 'auto',
        maxTokens: Math.min(efficiency.outputTokens || baseOutputTokens, maxOutputTokens),
        reasoningEffort: efficiency.outputRecoveryEffort || undefined,
        abortSignal: toolContext?.abortSignal || null,
      });

      // Providers can finish a request after cancellation. Such a response must
      // never become a decision or action in the replacement task/world.
      if (toolContext?.abortSignal?.aborted) return { status: 'cancelled', finalText: 'Discarded stale model response.', executedTools, messages: workingMessages };
      try { assertTaskContext(toolContext?.task, toolContext?.bot, this.config); }
      catch (error) { return blocked(error.code, error.message); }

      workingMessages.push(completion.rawAssistantMessage);
      efficiency.lastCompletion = {
        finishReason: completion.finishReason || null,
        completionTokens: completion.usage?.completionTokens || 0,
        reasoningTokens: completion.usage?.reasoningTokens || 0,
      };

      const rawThought = String(completion.reasoning || (completion.toolCalls?.length ? completion.content : '') || '').trim();
      if (typeof onThought === 'function') {
        if (rawThought) {
          await onThought({
            thought: rawThought,
            kind: 'thought',
            round: rounds,
          });
        } else if (Array.isArray(completion.toolCalls) && completion.toolCalls.length > 0) {
          const summary = completion.toolCalls
            .map((t) => {
              const argsStr =
                t.arguments && Object.keys(t.arguments).length > 0 ? JSON.stringify(t.arguments) : '';
              return `${t.name}(${argsStr})`;
            })
            .join(' -> ');
          await onThought({
            thought: summary,
            kind: 'decision',
            round: rounds,
          });
        }
      }

      if (completion.finishReason === 'length') {
        // Never execute even apparently valid calls from a truncated plan: its
        // arguments or remaining batch may be incomplete. Keep tool history valid.
        for (const tc of completion.toolCalls || []) {
          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              errorCode: 'OUTPUT_TRUNCATED',
              error: 'Not executed: the model response was cut off. Reissue a complete, smaller batch.',
            }),
          });
        }
        const currentOutputTokens = Math.min(efficiency.outputTokens || baseOutputTokens, maxOutputTokens);
        if ((efficiency.outputRecoveries || 0) >= maxOutputRecoveries || currentOutputTokens >= maxOutputTokens) {
          return blocked('MODEL_OUTPUT_LIMIT', `The model exhausted its output limit before completing a decision. Bounded recovery stopped at ${currentOutputTokens} tokens; no truncated tool calls were executed.`);
        }
        efficiency.outputRecoveries = (efficiency.outputRecoveries || 0) + 1;
        efficiency.outputTokens = Math.min(maxOutputTokens, Math.max(currentOutputTokens * 2, currentOutputTokens + 512));
        efficiency.outputRecoveryEffort = 'minimal';
        this.logger?.warn(`AI output was truncated; retrying with minimal reasoning and a ${efficiency.outputTokens}-token limit (${efficiency.outputRecoveries}/${maxOutputRecoveries}).`);
        workingMessages.push({
          role: 'user',
          content: 'Your response was cut off before a complete decision. Continue from the preserved reasoning and existing tool results; do not restart inspection or redesign from scratch. Return the next small, complete tool batch. Use build_schematic, build_blueprint, edit_structure, or gather/craft tools for the requested design, then verify.',
        });
        continue;
      }

      if (!completion.toolCalls || completion.toolCalls.length === 0) {
        finalText = completion.content || '';
        const hasRelevantAction = structureObjective ? progress.structureEditCount > 0 : efficiency.actionCalls > 0;
        const verifiedStructure = structureObjective === 'modify'
          ? progress.additionVerification?.complete
          : progress.buildVerification || progress.structureVerification?.isIntact;
        if (actionObjective && !hasRelevantAction && !verifiedStructure) {
          if (efficiency.actionNudged) {
            const detail = completion.finishReason === 'length'
              ? 'The model exhausted its output token limit before producing an action. Lower OPENROUTER_REASONING_EFFORT or use a model that reliably returns tool calls.'
              : finalText || 'The model returned no tool calls or final answer.';
            return blocked('NO_PROGRESS', `No gameplay action was executed after a corrective retry. ${detail}`);
          }
          efficiency.actionNudged = true;
          workingMessages.push({
            role: 'user',
            content: 'No objective-relevant action has been executed. Choose the next concrete tool now: prepare materials or execute build_schematic / build_blueprint / edit_structure / add_upper_floor using the supplied state and prior results. Movement, scans, and checklist wrappers alone do not complete construction. If blocked, state the exact missing prerequisite.',
          });
          continue;
        }
        return {
          status: 'completed',
          finalText,
          executedTools,
          messages: workingMessages,
          usage: completion.usage,
        };
      }

      for (const tc of completion.toolCalls) {
        if (toolContext?.abortSignal?.aborted) {
          return {
            status: 'cancelled',
            finalText: 'Cycle cancelled during tool execution.',
            executedTools,
            messages: workingMessages,
          };
        }

        if (totalToolCallsExecuted >= limit) {
          const skippedResult = {
            ok: false,
            tool: tc.name,
            errorCode: 'TOOL_CALL_LIMIT_REACHED',
            error: `Reached maximum tool calls per cycle (${limit}). Stop calling tools and summarize progress or yield.`,
          };
          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(skippedResult),
          });
          continue;
        }

        totalToolCallsExecuted += 1;
        let result;

        if (tc.parseError) {
          result = {
            ok: false,
            tool: tc.name,
            errorCode: 'MALFORMED_TOOL_ARGUMENTS',
            error: tc.parseError,
          };
        } else {
          if (this.logger) {
            this.logger.info(`Executing tool "${tc.name}" args=${JSON.stringify(tc.arguments)}`);
          }
          const enrichedContext = {
            ...toolContext,
            executeTool: async (subName, subArgs, subCtx = toolContext) => {
              if (!blockedReason && actionObjective && efficiency.observations >= observationLimit && isObservation(subName)) {
                blockedReason = `Stopped after ${efficiency.observations} inspection calls without a successful action. Repair/build remains unverified; review the last scan and target bounds before rerunning.`;
              }
              if (blockedReason) {
                return { ok: false, errorCode: 'NO_PROGRESS', error: blockedReason };
              }
              return this.registry.executeTool(subName, subArgs, subCtx);
            },
            onSubStepResult: async ({ toolCall: subCall, result: subRes, ignoredByChecklist = false }) => {
              trackResult(subCall.name, subCall.arguments, subRes);
              executedTools.push({
                name: subCall.name,
                args: subCall.arguments,
                result: subRes,
                ignoredByChecklist,
              });
              if (typeof onToolResult === 'function') {
                await onToolResult({ toolCall: subCall, result: subRes, totalToolCallsExecuted });
              }
            },
          };
          if (!blockedReason && actionObjective && efficiency.observations >= observationLimit && isObservation(tc.name)) {
            blockedReason = `Stopped after ${efficiency.observations} inspection calls without a successful action. Repair/build remains unverified; review the last scan and target bounds before rerunning.`;
          }
          if (blockedReason) {
            result = { ok: false, errorCode: 'NO_PROGRESS', error: blockedReason };
          } else {
            result = await this.registry.executeTool(tc.name, tc.arguments, enrichedContext);
          }
        }
        trackResult(tc.name, tc.arguments, result);
        if (result?.ok === false) this.logger?.warn?.(`Tool "${tc.name}" blocked (${result.errorCode || 'FAILED'}): ${result.error || result.hint || 'See tool result.'}${result.suggestedProjectId ? ` Suggested saved project: ${result.suggestedProjectId}.` : ''}`);

        executedTools.push({
          name: tc.name,
          args: tc.arguments,
          result,
        });

        if (typeof onToolResult === 'function') {
          await onToolResult({ toolCall: tc, result, totalToolCallsExecuted });
        }

        workingMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: this._truncateToolOutput(result),
        });
      }

      if (blockedReason) return blocked('NO_PROGRESS', blockedReason);
      if (totalToolCallsExecuted >= limit) {
        return {
          status: 'budget_exhausted',
          finalText: `Completed ${totalToolCallsExecuted} tool call(s) in this cycle; continuing in next cycle.`,
          executedTools,
          messages: workingMessages,
        };
      }
    }

    return {
      status: 'budget_exhausted',
      finalText: finalText || `Reached max tool-call budget (${limit}) for this planning cycle.`,
      executedTools,
      messages: workingMessages,
    };
  }

  _trimConversation(systemPrompt, messages) {
    const maxHistory = this.config?.ai?.contextHistoryLimit || 24;
    const clean = (messages || []).filter((m) => m && m.role !== 'system');
    let sliced = clean.length > maxHistory ? clean.slice(-maxHistory) : [...clean];

    // Never start with an orphaned 'tool' role message
    while (sliced.length > 0 && sliced[0].role === 'tool') {
      sliced = sliced.slice(1);
    }

    // Never keep an assistant(tool_calls) whose tool responses were truncated or incomplete
    const sanitized = [];
    for (let i = 0; i < sliced.length; i++) {
      const msg = sliced[i];
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const expectedIds = new Set(msg.tool_calls.map((tc) => tc.id).filter(Boolean));
        const followingTools = [];
        let j = i + 1;
        while (j < sliced.length && sliced[j].role === 'tool') {
          if (expectedIds.has(sliced[j].tool_call_id)) {
            followingTools.push(sliced[j]);
          }
          j += 1;
        }
        if (followingTools.length === expectedIds.size && expectedIds.size > 0) {
          sanitized.push(msg, ...followingTools);
        }
        i = j - 1;
      } else if (msg.role !== 'tool') {
        sanitized.push(msg);
      }
    }

    const objective = clean.find(m => m.role === 'user' && String(m.content || '').startsWith('CURRENT OBJECTIVE:'));
    if (objective && !sanitized.includes(objective)) {
      sanitized.unshift({ role: 'user', content: objective.content.split('\n\n')[0] });
    }
    return [{ role: 'system', content: systemPrompt }, ...sanitized];
  }

  _truncateToolOutput(result) {
    const serialized = JSON.stringify(result);
    if (serialized.length <= 10000) return serialized;
    return JSON.stringify({
      ok: result.ok,
      tool: result.tool,
      truncated: true,
      summary: serialized.slice(0, 9400) + '... [truncated]',
    });
  }
}

module.exports = {
  ToolCaller,
};
