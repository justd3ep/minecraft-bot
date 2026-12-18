'use strict';

const { buildCompactPromptState } = require('../bot/events');
const { isGameplayObjective, isCompletionStatement } = require('../ai/objective');
const { redactSecrets } = require('../utils/logger');
const { ConversationMemory } = require('./conversation-memory');

const GREETING_PATTERN =
  /^(?:hi|hey|hello|yo|hiya|heya|sup|wassup|what'?s up|wsg|howdy|good\s+(?:morning|afternoon|evening|night)|you there|say hello|greet me)[\s!.?,]*$/i;

const GOODBYE_PATTERN =
  /^(?:bye|goodbye|cya|see ya|see you later|later|gtg|brb|goodnight|gn|talk later|nevermind|nvm)[\s!.?,]*$/i;

const ACKNOWLEDGEMENT_PATTERN =
  /^(?:thanks|thank you|thx|ty|np|nice|cool|awesome|great|good job|gj|wp|lol|lmao|haha|hehe|omg|bruh|oof|rip|ok|okay|alright|sure|yep|yeah|yes|no|nope|nah|same|agreed|fair enough)[\s!.?,]*$/i;

const DIRECT_ACTION_VERB_PATTERN =
  /^(?:mine|dig|collect|gather|chop|cut|harvest|plant|replant|farm|build|construct|rebuild|fix|repair|patch|restore|finish|craft|smelt|cook|place|put|add|install|extend|expand|upgrade|clear|flatten|excavate|explore|walk|move|run|head|go|return|come|follow|lead|escort|find|search|locate|hunt|kill|slay|attack|fight|defend|guard|protect|deposit|store|drop|give|toss|throw|equip|wear|eat|sleep|sort|open|use|resume|continue|restart|beat|get|grab|acquire|obtain|prepare|prep|survive|speedrun|complete|win|enter|reach|travel|brew|enchant|trade|barter|raid|loot|breed|tame|fish|shear|light|ignite|gear|heal|escape)\b/i;

const POLITE_REQUEST_PREFIX =
  /^(?:(?:hi|hey|hello|yo|hiya|heya|sup|bro|mate|dude|please|pls|plz|kindly)\s+)*(?:(?:can|could|would|will)\s+you\s+|help\s+me\s+|i\s+need\s+you\s+to\s+|go\s+ahead\s+and\s+)?(.+)$/i;

const NON_GAMEPLAY_MAKE_OBJECT =
  /\b(?:make\s+(?:sense|sure|me\s+laugh|me\s+smile|jokes?|a\s+joke|conversation|smalltalk|up\s+your\s+mind|friends?))\b/i;

const GAMEPLAY_MAKE_OBJECT =
  /\bmake\s+(?:a|an|some|more|\d+|me\s+(?:a|an|some|\d+))?\s*(?:oak|spruce|birch|stone|iron|diamond|netherite|wooden|gold|golden|cobble|cobblestone|crafting|furnace|chest|bed|door|roof|wall|floor|stairs?|staircase|house|home|shelter|cabin|cottage|tower|bridge|pickaxe|axe|sword|shovel|hoe|shield|armor|helmet|chestplate|leggings|boots|planks?|sticks?|torches?|bread|tools?|gear|weapons?)\b/i;

const CONVERSATIONAL_START_PATTERN =
  /^(?:hi|hey|hello|yo|hiya|heya|sup|wassup|what'?s up|wsg|howdy|good\s+(?:morning|afternoon|evening|night)|morning|evening|bro|mate|dude|buddy|friend|thanks|thank you|thx|ty|nice|cool|awesome|great|lol|lmao|haha|omg|wtf|bruh|oof|rip|ok|okay|alright|sure|yep|yeah|yes|no|nope|nah|maybe|really|wait|who|what|what'?s|whats|where|where'?s|wheres|when|why|how|how'?s|hows|are|am|is|was|were|do|did|does|have|has|had|can\s+we|could\s+we|should\s+we|tell\s+me|explain|describe|remember)\b/i;

const CASUAL_OBSERVATION_OR_BANTER =
  /^(?:i\s+(?:am|feel|like|love|hate|think|hope|miss|saw|heard|have|'m|'ve)|you\s+(?:look|seem|are|re|'re|did|rock|suck)|that(?:'s|\s+is|\s+was)|this\s+(?:is|looks)|we\s+(?:are|did)|it(?:'s|\s+is)\s+|let'?s\s+(?:chat|talk)|talk\s+to\s+me|chat\s+with\s+me|say\s+something|no\s+way|gg|wdym|idk|oh\s+|ahh|haha)\b/i;

const CONVERSATIONAL_QUESTION_ABOUT_BOT =
  /^(?:(?:can|could|would|will)\s+you\s+(?:hear|see|talk|chat|speak|tell|explain|answer|remember|understand|read|laugh|chill|hang\s+out))\b/i;

function startsWithActionClause(clause) {
  const trimmed = String(clause || '')
    .trim()
    .replace(/^(?:hi|hey|hello|yo|hiya|heya|sup|bro|mate|dude|right|anyway|actually|btw|listen|look|and|then|so|now|also|okay|ok|alright|well|yeah|yep)\b[\s,]+/i, '')
    .trim();
  if (!trimmed) return false;

  if (CONVERSATIONAL_QUESTION_ABOUT_BOT.test(trimmed)) return false;

  if (NON_GAMEPLAY_MAKE_OBJECT.test(trimmed)) return false;
  if (GAMEPLAY_MAKE_OBJECT.test(trimmed)) return true;

  if (DIRECT_ACTION_VERB_PATTERN.test(trimmed)) {
    // Disambiguate "use schematic" vs conversational "get well" / "use your brain" / "go ahead"
    if (/^go\s+ahead(?:\s+and\s+(?:chat|talk|tell|answer))?/i.test(trimmed) && !/\b(?:to|mine|build|fix|collect|dig|get)\b/i.test(trimmed)) {
      return false;
    }
    if (/^get\s+(?:lost|real)\b/i.test(trimmed)) return false;
    if (/^come\s+on[\s!.?]*$/i.test(trimmed)) return false;
    if (/^wait[\s!.?]*$/i.test(trimmed)) return false;
    return true;
  }

  if (
    /^(?:start|begin|resume|continue|restart|get\s+back\s+to|back\s+to|work\s+on|focus\s+on|carry\s+on\s+with)\s+(?:(?:the|your|our)\s+(?:goal|task|mission|quest|work)\s+(?:of\s+)?|working(?:\s+on)?|building|mining|repairing|fixing|collecting|crafting|smelting|farming|killing|slaying|fighting|beating|getting|preparing|gathering|exploring|finding)\b/i.test(
      trimmed
    ) ||
    /^(?:get\s+back\s+to|back\s+to|resume|continue)\s+(?:the\s+)?(?:goal|task|mission|dragon|end|work|house|base)\b/i.test(
      trimmed
    )
  ) {
    return true;
  }

  const politeMatch = trimmed.match(POLITE_REQUEST_PREFIX);
  if (politeMatch && politeMatch[1] && politeMatch[1] !== trimmed) {
    const inner = politeMatch[1].trim();
    if (CONVERSATIONAL_QUESTION_ABOUT_BOT.test(trimmed)) return false;
    if (GAMEPLAY_MAKE_OBJECT.test(inner)) return true;
    if (DIRECT_ACTION_VERB_PATTERN.test(inner)) return true;
    if (isGameplayObjective(inner)) return true;
  }

  return false;
}

/**
 * Determine whether a natural-language player/operator message is conversational
 * chat or an autonomous gameplay objective.
 */
function classifyMessageIntent(rawMessage, { mode = 'auto' } = {}) {
  const text = String(rawMessage || '').trim();
  if (!text) {
    return { intent: 'chat', reason: 'empty', isGreeting: false, isGoodbye: false };
  }

  if (mode === 'chat') {
    return {
      intent: 'chat',
      reason: 'forced_chat',
      isGreeting: GREETING_PATTERN.test(text),
      isGoodbye: GOODBYE_PATTERN.test(text),
    };
  }
  if (mode === 'task') {
    return { intent: 'task', reason: 'forced_task', isGreeting: false, isGoodbye: false };
  }
  if (isCompletionStatement(text)) {
    return { intent: 'chat', reason: 'completion_statement', isGreeting: false, isGoodbye: false };
  }

  if (GREETING_PATTERN.test(text)) {
    return { intent: 'chat', reason: 'greeting', isGreeting: true, isGoodbye: false };
  }
  if (GOODBYE_PATTERN.test(text)) {
    return { intent: 'chat', reason: 'goodbye', isGreeting: false, isGoodbye: true };
  }
  if (ACKNOWLEDGEMENT_PATTERN.test(text)) {
    return { intent: 'chat', reason: 'acknowledgement', isGreeting: false, isGoodbye: false };
  }

  // Split multi-clause sentences to detect tasks like "hey bot, mine 10 oak logs" or "right get back to the goal of killing the dragon what's the progress?"
  const clauses = text
    .split(/[,.;?!]+|\b(?:and\s+then|then|and)\b|(?=\s+(?:what(?:'s|\s+is|\s+are)|how(?:'s|\s+is|\s+are)|where(?:'s|\s+is))\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);

  if (startsWithActionClause(clauses[0])) {
    return { intent: 'task', reason: 'action_command', isGreeting: false, isGoodbye: false };
  }

  for (let i = 1; i < clauses.length; i += 1) {
    if (startsWithActionClause(clauses[i])) {
      return { intent: 'task', reason: 'trailing_action_clause', isGreeting: false, isGoodbye: false };
    }
  }

  // Questions / pure smalltalk without action clauses stay conversational even if they mention "building", "diamonds", etc.
  if (CONVERSATIONAL_QUESTION_ABOUT_BOT.test(text)) {
    return { intent: 'chat', reason: 'conversational_question', isGreeting: false, isGoodbye: false };
  }
  if (CONVERSATIONAL_START_PATTERN.test(text)) {
    return { intent: 'chat', reason: 'conversational_phrase', isGreeting: false, isGoodbye: false };
  }

  // Explicit 3D coordinates usually indicate a navigation/build objective
  if (/(?:^|\s)-?\d+\s+-?\d+\s+-?\d+(?:\s|$)/.test(text)) {
    return { intent: 'task', reason: 'coordinates', isGreeting: false, isGoodbye: false };
  }

  if (isGameplayObjective(text)) {
    return { intent: 'task', reason: 'gameplay_objective', isGreeting: false, isGoodbye: false };
  }

  // Direct polite requests that start with "can you ..." etc. and weren't conversational -> check inner phrase
  const polite = text.match(/^(?:please|pls|plz)\s+(.+)$/i);
  if (polite && polite[1] && (startsWithActionClause(polite[1]) || isGameplayObjective(polite[1]))) {
    return { intent: 'task', reason: 'polite_action', isGreeting: false, isGoodbye: false };
  }

  if (/\?\s*$/.test(text) || CASUAL_OBSERVATION_OR_BANTER.test(text)) {
    return { intent: 'chat', reason: 'casual_chat', isGreeting: false, isGoodbye: false };
  }

  // Default non-question / non-greeting directives to autonomous tasks so gameplay commands are never ignored as chat
  return { intent: 'task', reason: 'default_objective', isGreeting: false, isGoodbye: false };
}

/**
 * Cleanly trim a reply at sentence or word boundaries for Minecraft chat.
 */
function boundChatSpeech(rawText, maxLength = 180) {
  const text = String(rawText || '').trim();
  const limit = Math.max(40, Number(maxLength) || 180);
  if (text.length <= limit) return text;

  const slice = text.slice(0, limit);
  // Look for the latest sentence boundary within allowed length
  let lastSentenceEnd = -1;
  const sentenceRegex = /[.!?…]+(?:['")\]”’]*)?(?=\s|$)/g;
  let match;
  while ((match = sentenceRegex.exec(slice)) !== null) {
    const endIdx = match.index + match[0].length;
    if (endIdx >= Math.floor(limit * 0.4)) {
      lastSentenceEnd = endIdx;
    }
  }
  if (lastSentenceEnd > 0) {
    return slice.slice(0, lastSentenceEnd).trim();
  }

  const lastSpace = slice.lastIndexOf(' ', limit - 3);
  if (lastSpace >= Math.floor(limit * 0.45)) {
    return `${slice.slice(0, lastSpace).trim()}...`;
  }
  return `${slice.slice(0, limit - 3).trim()}...`;
}

/**
 * Remove leaked reasoning, channel markers, JSON action blobs, fake tool calls,
 * stage directions, speaker prefixes, and secrets from model output.
 */
function sanitizeChatReply(
  rawText,
  { botName = '', maxLength = 180, secretHints = [] } = {}
) {
  let text = String(rawText || '').trim();
  if (!text) return '';

  // 1. Strip <think> blocks (both closed and unclosed streaming tail)
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, ' ');
  text = text.replace(/<think>[\s\S]*$/gi, ' ');

  // 2. Extract final Harmony channel message if present
  const harmonyMatch = text.match(/<\|channel\|>final(?:<\|constrain\|>[^<]*)?<\|message\|>([\s\S]*)$/i);
  if (harmonyMatch) {
    text = harmonyMatch[1].trim();
  }
  text = text.replace(/<\|[^|>]+?\|>/g, ' ').trim();

  // 3. Unwrap fenced JSON or plain JSON companion envelope if the model emitted one
  const fenceJsonMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceJsonMatch) {
    text = fenceJsonMatch[1].trim();
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const extracted = parsed.speech || parsed.reply || parsed.message || parsed.text;
        if (typeof extracted === 'string' && extracted.trim()) {
          text = extracted.trim();
        }
      }
    } catch (_err) {
      // Not valid JSON; proceed with regex stripping
    }
  }

  // 4. Strip fenced code blocks, fake XML tool calls, and internal directive lines
  text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, ' ');
  text = text.replace(/<call:[^>]+>[\s\S]*?<\/call:[^>]+>/gi, ' ');
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/\[(?:THOUGHT|PLAN|SKILL|PLAYBOOK|SUMMARY|CHECK|AI REVIEW|TOOL|LEARNED[^\]]*)\][^.\n]*/gi, ' ');
  text = text.replace(/^\s*(?:COMPANION_[A-Z_]+|Thought|Reasoning|Analysis)\s*:[^\n]*$/gim, ' ');

  // Strip trailing bare action/tool JSON object if appended after prose
  text = text.replace(/\{["']?(?:action|tool|plan|baritone|memory|relationship|mood|goal)["']?\s*:[\s\S]*$/i, '').trim();

  // 5. Drop leading reasoning label if prose follows on the next line
  text = text.replace(/^(?:Thought|Reasoning|Internal note)\s*:\s*[^\n]+\n+/i, '');

  // 6. Collapse whitespace/newlines into a single spoken chat line
  text = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();

  // 7. Strip leaked speaker prefix ("DimpyKhurana: ..."), bold markdown, and stage directions ("*waves*")
  if (botName) {
    const escaped = String(botName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`^${escaped}\\s*:\\s*`, 'i'), '');
  }
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/(?:^|\s)\*[a-z][a-z\s]{1,28}\*(?=\s|$|[.!?,])/gi, ' ');
  text = text.replace(/\s+/g, ' ').trim();

  // Unwrap wrapping straight/curly quotes
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('“') && text.endsWith('”'))
  ) {
    text = text.slice(1, -1).trim();
  }

  text = redactSecrets(text, secretHints);
  text = boundChatSpeech(text, maxLength);

  // Repair dangling mid-sentence cutoffs (e.g. token limit ending in ", and I'm" without terminal punctuation)
  if (
    text &&
    !/[.!?…)"'”’]$/.test(text) &&
    /(?:[,;]\s+(?:and|but|or|so)\s+[A-Za-z'’]{1,20}|\b(?:I'm|you're|we're|it's|that's|I've|we've|they're|the|a|an|to|of|and|with|at|in|for|or|but|so))$/i.test(text)
  ) {
    const lastEnd = Math.max(text.lastIndexOf('. '), text.lastIndexOf('! '), text.lastIndexOf('? '));
    if (lastEnd >= 20) {
      text = text.slice(0, lastEnd + 1).trim();
    } else {
      text = text.replace(/[,;]\s+(?:and|but|or|so)\s+[A-Za-z'’\s]{1,30}$/i, '.').trim();
    }
  }
  return text;
}

/**
 * Lightweight conversational companion responder separated from autonomous
 * task execution (Core Companion pattern).
 */
class CompanionChatResponder {
  constructor({
    config,
    logger,
    openrouter = null,
    taskManager = null,
    connectionManager = null,
    memoryManager = null,
    autoLearner = null,
    experienceBrain = null,
    conversationMemory = null,
  } = {}) {
    this.config = config;
    this.logger = logger;
    this.openrouter = openrouter;
    this.taskManager = taskManager;
    this.connectionManager = connectionManager;
    this.memoryManager = memoryManager;
    this.autoLearner = autoLearner;
    this.experienceBrain = experienceBrain || memoryManager?.experienceBrain || null;
    this.conversationMemory =
      conversationMemory ||
      new ConversationMemory({
        maxTurns: config?.chat?.conversationHistoryTurns ?? 10,
        dialogueWindowMs: config?.chat?.followUpWindowMs ?? 45000,
      });

    this._inFlightKeys = new Set();
    this._lastReplyAtByKey = new Map();
    this._lastGlobalReplyAt = 0;
  }

  _dialogueKey(speaker, channel) {
    return `${String(channel || 'chat').toLowerCase()}:${String(speaker || 'player').toLowerCase()}`;
  }

  isConversationalFeatureEnabled() {
    return this.config?.chat?.conversationEnabled !== false;
  }

  hasActiveDialogue({ speaker, channel = 'chat', now = Date.now() }) {
    if (!this.isConversationalFeatureEnabled()) return false;
    return this.conversationMemory.hasActiveDialogue({ speaker, channel, now });
  }

  _buildWorldAwarenessContext(query, speaker) {
    const bot = this.connectionManager?.getBot?.();
    const lines = [];

    if (bot && bot.entity) {
      const compact = buildCompactPromptState(bot, this.config);
      if (compact) {
        const pos = compact.position;
        const topInv = Object.entries(compact.inventoryCounts || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 16)
          .map(([name, count]) => `${name} x${count}`);
        const equippedEntries = Object.entries(compact.equipped || {});
        lines.push(
          `LIVE_STATE: Online in ${compact.dimension} at (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}) | ` +
            `HP ${compact.health}/20, Food ${compact.food}/20 | ${compact.isDay ? 'Daytime' : 'Nighttime'} | ` +
            `Held: ${compact.heldItem ? `${compact.heldItem.name} x${compact.heldItem.count}` : 'empty'}`
        );
        if (equippedEntries.length > 0) {
          lines.push(`EQUIPPED: ${equippedEntries.map(([slot, v]) => `${slot}=${v}`).join(', ')}`);
        }
        lines.push(`INVENTORY_TOP: ${topInv.length > 0 ? topInv.join(', ') : 'empty'}`);
        const nearbyBlocks = Object.entries(compact.nearbyBlocks || {})
          .slice(0, 10)
          .map(([n, c]) => `${n}(${c})`);
        if (nearbyBlocks.length > 0) {
          lines.push(`NEARBY_BLOCKS: ${nearbyBlocks.join(', ')}`);
        }
        if ((compact.nearbyPlayers || []).length > 0) {
          lines.push(
            `NEARBY_PLAYERS: ${compact.nearbyPlayers
              .slice(0, 6)
              .map((p) => (p.distance !== null ? `${p.username}(${p.distance}m)` : p.username))
              .join(', ')}`
          );
        }
        if ((compact.nearbyHostiles || []).length > 0) {
          lines.push(
            `NEARBY_HOSTILES: ${compact.nearbyHostiles
              .slice(0, 5)
              .map((h) => `${h.name}(${h.distance}m)`)
              .join(', ')}`
          );
        }
      }
    } else {
      const connStatus = this.connectionManager?.getStatus?.()?.status || 'disconnected';
      lines.push(`LIVE_STATE: Currently ${connStatus} (not spawned in world right now).`);
    }

    const taskSnap = this.taskManager?.getStatusSnapshot?.();
    if (taskSnap?.activeTask) {
      const active = taskSnap.activeTask;
      const plan = Array.isArray(active.plan) ? active.plan : [];
      const currentStepTitle = plan[active.currentStep]?.title || null;
      lines.push(
        `ACTIVE_TASK: Running "${active.instruction}" (${active.status})` +
          (currentStepTitle ? ` | Current step: ${currentStepTitle}` : '') +
          (taskSnap.queuedCount > 0 ? ` | Queued behind it: ${taskSnap.queuedCount}` : '')
      );
      const thoughts = this.taskManager.getRecentThoughts?.(3) || [];
      if (thoughts.length > 0) {
        lines.push(
          `RECENT_THOUGHTS: ${thoughts
            .map((t) => `[${t.kind}] ${String(t.thought || '').slice(0, 110)}`)
            .join(' | ')}`
        );
      }
    } else {
      lines.push('ACTIVE_TASK: Idle (no task currently running).');
    }

    if (this.memoryManager?.getRelevantContext) {
      try {
        const pos = bot?.entity?.position || null;
        const dim = bot?.game?.dimension || 'overworld';
        const mem = this.memoryManager.getRelevantContext({ query, position: pos, dimension: dim });
        if (mem.baseLocation) {
          lines.push(
            `BASE_LOCATION: (${Math.round(mem.baseLocation.x)}, ${Math.round(mem.baseLocation.y)}, ${Math.round(mem.baseLocation.z)}) in ${mem.baseLocation.dimension}`
          );
        }
        if ((mem.locations || []).length > 0) {
          lines.push(
            `SAVED_LOCATIONS: ${mem.locations
              .slice(0, 4)
              .map((l) => `${l.name}(${Math.round(l.x)},${Math.round(l.y)},${Math.round(l.z)})`)
              .join(', ')}`
          );
        }
        if ((mem.chests || []).length > 0) {
          lines.push(
            `KNOWN_CHESTS: ${mem.chests
              .slice(0, 3)
              .map((c) => {
                const items = (c.contents || [])
                  .slice(0, 5)
                  .map((i) => `${i.name}x${i.count}`)
                  .join(',');
                return `${c.label || 'chest'}@(${c.x},${c.y},${c.z}):[${items || 'unknown'}]`;
              })
              .join(' | ')}`
          );
        }
        if ((mem.recentTasks || []).length > 0) {
          lines.push(
            `RECENT_TASKS: ${mem.recentTasks
              .slice(0, 3)
              .map((t) => `"${t.instruction}"=>${t.status}`)
              .join('; ')}`
          );
        }
        if ((mem.facts || []).length > 0) {
          lines.push(
            `MEMORY_FACTS: ${mem.facts
              .slice(0, 4)
              .map((f) => f.content)
              .join(' | ')}`
          );
        }
      } catch (_err) {
        // Ignore memory lookup failure during chat
      }
    }

    if (this.experienceBrain?.voyager?.enabled) {
      try {
        const prog = this.experienceBrain.voyager.getCurriculumProgress();
        const next = this.experienceBrain.voyager.proposeNextTask();
        const vSkills = this.experienceBrain.voyager.listSkills(4);
        lines.push(
          `VOYAGER_PROGRESS: ${prog.completed.length}/${prog.totalMilestones} milestones completed` +
            (next ? ` | Next milestone (tier ${next.tier}): ${next.task}` : '') +
            (vSkills.length > 0 ? ` | Verified skills: ${vSkills.map((s) => `${s.name}@v${s.version}`).join(', ')}` : '')
        );
      } catch (_err) {
        // Ignore Voyager lookup failure
      }
    }

    if (this.autoLearner?.getRelevantLearnings) {
      try {
        const learnings = this.autoLearner.getRelevantLearnings(query, 3);
        const formatted = learnings.map((l) => (typeof l === 'string' ? l : l?.text || '')).filter(Boolean);
        if (formatted.length > 0) {
          lines.push(`LEARNED_LESSONS: ${formatted.join(' | ')}`);
        }
      } catch (_err) {
        // Ignore learnings lookup failure
      }
    }

    if (speaker) {
      lines.push(`SPEAKER: ${speaker}`);
    }
    return lines.join('\n');
  }

  _buildDeterministicFallbackReply({ speaker, message, intentInfo }) {
    const bot = this.connectionManager?.getBot?.();
    const taskSnap = this.taskManager?.getStatusSnapshot?.();
    const active = taskSnap?.activeTask || null;
    const base = this.memoryManager?.getBaseLocation?.();
    const lower = String(message || '').toLowerCase();
    const who = speaker && !['terminal', 'system'].includes(speaker) ? ` ${speaker}` : '';

    if (intentInfo?.isGoodbye) {
      return `Catch you later${who}!`;
    }

    if (intentInfo?.isGreeting) {
      if (active) {
        return `Hey${who}! I'm currently working on "${active.instruction}"${bot?.entity?.position ? ` near (${Math.round(bot.entity.position.x)}, ${Math.round(bot.entity.position.y)}, ${Math.round(bot.entity.position.z)})` : ''}.`;
      }
      return `Hey${who}! I'm ${bot && bot.entity ? 'online and ready' : 'here'} whenever you need a hand or just want to chat.`;
    }

    if (/\b(base|home|where.*base|coords?)\b/i.test(lower) && base) {
      return `Our saved base is at (${Math.round(base.x)}, ${Math.round(base.y)}, ${Math.round(base.z)}) in ${base.dimension || 'overworld'}.`;
    }

    if (/\b(where\s+are\s+you|your\s+location|position|what\s+are\s+you\s+doing|status|busy|progress|goal|dragon|end\s+portal)\b/i.test(lower)) {
      const posText = bot?.entity?.position
        ? `at (${Math.round(bot.entity.position.x)}, ${Math.round(bot.entity.position.y)}, ${Math.round(bot.entity.position.z)}) with ${Math.round(bot.health ?? 20)}/20 HP and ${Math.round(bot.food ?? 20)}/20 food`
        : 'not spawned right now';
      const voyager = this.experienceBrain?.voyager?.enabled ? this.experienceBrain.voyager : null;
      const prog = voyager?.getCurriculumProgress?.();
      const next = voyager?.proposeNextTask?.();
      const progText = prog
        ? ` Progress: ${prog.completed.length}/${prog.totalMilestones} milestones done${next ? `, next up: ${next.task}` : ''}.`
        : '';
      if (active) {
        return `I'm ${posText} and currently working on "${active.instruction}".${progText}`;
      }
      return `I'm ${posText}, idle right now.${progText}`;
    }

    if (/\b(inventory|items?|have\s+any|got\s+any|how\s+many)\b/i.test(lower) && bot?.inventory?.items) {
      const counts = new Map();
      for (const it of bot.inventory.items()) {
        counts.set(it.name, (counts.get(it.name) || 0) + it.count);
      }
      const top = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([n, c]) => `${n} x${c}`);
      return top.length > 0
        ? `I'm carrying ${top.join(', ')}.`
        : 'My inventory is empty right now.';
    }

    if (active) {
      return `I'm still busy on "${active.instruction}", feel free to keep chatting though!`;
    }
    return `Gotcha${who}! I'm hanging out ready to chat or help out.`;
  }

  _buildMessages({ speaker, channel, message, intentInfo, history, recentReplies, worldContext }) {
    const botName = this.config?.minecraft?.username || 'AI_Bot';
    const isRemoteOperator = channel === 'terminal';
    const lengthGuidance = isRemoteOperator
      ? 'Keep the reply concise (1-3 natural sentences).'
      : 'Keep the reply short enough for Minecraft chat (1-2 brief sentences).';

    const systemLines = [
      `You are ${botName}, a friendly, grounded Minecraft companion and player talking directly with ${speaker}.`,
      lengthGuidance,
      'Rules:',
      '- Speak naturally in first person as a real Minecraft buddy. Do NOT sound like a customer support receptionist or robotic quest giver.',
      '- Base every factual claim about your location, health, inventory, chests, nearby mobs/blocks, or current/past tasks STRICTLY on the LIVE_STATE, ACTIVE_TASK, MEMORY_FACTS, and LEARNED_LESSONS below.',
      '- If something is not shown in your state or memory, say honestly that you cannot see it or do not remember.',
      '- Do NOT invent unrequested tasks or pretend you started mining/building unless ACTIVE_TASK actually shows it running.',
      '- Plain spoken text only: NO name prefix, NO markdown lists or headers, NO stage directions like *waves*, NO JSON or tool tags.',
    ];

    if (intentInfo?.isGreeting && history.length === 0) {
      systemLines.push(`- This is the opening exchange with ${speaker}; greet them warmly in your own voice.`);
    }
    if (recentReplies.length > 0) {
      systemLines.push(
        `- Avoid repeating these recent replies verbatim: ${recentReplies.map((r) => `"${r}"`).join(' | ')}`
      );
    }

    systemLines.push('', 'Current grounded context:', worldContext);

    const messages = [{ role: 'system', content: systemLines.join('\n') }];
    for (const turn of history) {
      messages.push({
        role: turn.role,
        content: turn.content,
      });
    }
    messages.push({ role: 'user', content: message });
    return messages;
  }

  async generateReply({
    speaker = 'Player',
    channel = 'chat',
    message,
    maxLength = null,
    mode = 'auto',
    bypassCooldown = false,
  }) {
    const cleanMessage = String(message || '').trim();
    if (!cleanMessage) {
      return { ok: false, reason: 'empty', reply: '' };
    }

    const intentInfo = classifyMessageIntent(cleanMessage, { mode });
    const botName = this.config?.minecraft?.username || 'AI_Bot';
    const key = this._dialogueKey(speaker, channel);
    const effectiveMaxLength =
      maxLength ||
      (channel === 'terminal'
        ? 500
        : this.config?.chat?.maxMessageLength || 180);

    if (this._inFlightKeys.has(key)) {
      return { ok: false, reason: 'in_flight', reply: '' };
    }

    const now = Date.now();
    const cooldownMs = bypassCooldown
      ? 0
      : Number(this.config?.chat?.replyCooldownMs ?? 2500);
    const lastForSpeaker = this._lastReplyAtByKey.get(key) || 0;
    if (cooldownMs > 0 && now - lastForSpeaker < cooldownMs) {
      return { ok: false, reason: 'cooldown', reply: '' };
    }

    const history = this.conversationMemory.getHistory({ speaker, channel, now });
    const recentReplies = this.conversationMemory.getRecentAssistantReplies({
      speaker,
      channel,
      limit: 3,
      now,
    });

    this.conversationMemory.recordTurn({
      speaker,
      channel,
      role: 'user',
      text: cleanMessage,
      timestamp: now,
    });

    const finishWithReply = (rawReply, source = 'llm') => {
      const secretHints = [
        this.config?.openrouter?.apiKey,
        this.config?.nous?.apiKey,
      ].filter(Boolean);
      const reply = sanitizeChatReply(rawReply, {
        botName,
        maxLength: effectiveMaxLength,
        secretHints,
      });
      if (!reply) {
        return { ok: false, reason: 'empty_reply', reply: '', source };
      }

      const replyTs = Date.now();
      this._lastReplyAtByKey.set(key, replyTs);
      this._lastGlobalReplyAt = replyTs;
      this.conversationMemory.recordTurn({
        speaker,
        channel,
        role: 'assistant',
        text: reply,
        timestamp: replyTs,
      });

      if (intentInfo.isGoodbye) {
        this.conversationMemory.markDialogueEnded({ speaker, channel, now: replyTs });
      }

      return { ok: true, reply, source, intentInfo };
    };

    if (!this.openrouter || typeof this.openrouter.chatCompletion !== 'function') {
      const fallback = this._buildDeterministicFallbackReply({
        speaker,
        message: cleanMessage,
        intentInfo,
      });
      return finishWithReply(fallback, 'fallback');
    }

    this._inFlightKeys.add(key);
    try {
      const worldContext = this._buildWorldAwarenessContext(cleanMessage, speaker);
      const messages = this._buildMessages({
        speaker,
        channel,
        message: cleanMessage,
        intentInfo,
        history,
        recentReplies,
        worldContext,
      });

      const configuredChatTokens = Number(this.config?.chat?.replyMaxTokens) || 500;
      const response = await this.openrouter.chatCompletion({
        messages,
        tools: [],
        maxTokens: channel === 'terminal'
          ? Math.max(configuredChatTokens, 700)
          : configuredChatTokens,
        temperature: this.config?.chat?.replyTemperature ?? 0.65,
        reasoningEffort: 'minimal',
      });

      const sanitized = sanitizeChatReply(response?.content || '', {
        botName,
        maxLength: effectiveMaxLength,
        secretHints: [
          this.config?.openrouter?.apiKey,
          this.config?.nous?.apiKey,
        ].filter(Boolean),
      });

      if (!sanitized) {
        const fallback = this._buildDeterministicFallbackReply({
          speaker,
          message: cleanMessage,
          intentInfo,
        });
        return finishWithReply(fallback, 'fallback');
      }

      return finishWithReply(sanitized, 'llm');
    } catch (err) {
      this.logger?.warn?.(`Companion chat LLM failed (${err.message}); using local fallback.`);
      const fallback = this._buildDeterministicFallbackReply({
        speaker,
        message: cleanMessage,
        intentInfo,
      });
      return finishWithReply(fallback, 'fallback_error');
    } finally {
      this._inFlightKeys.delete(key);
    }
  }
}

module.exports = {
  CompanionChatResponder,
  classifyMessageIntent,
  sanitizeChatReply,
  boundChatSpeech,
};
