'use strict';
const { isTranscriptLine } = require('../utils/command-history');

const EventEmitter = require('events');
const { isPlayerAuthorized } = require('../utils/safety');
const { summarizeInventory } = require('../tools/inventory');
const { redactSecrets } = require('../utils/logger');
const { CompanionChatResponder, classifyMessageIntent } = require('./companion-chat');

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAutomatedBotAnnouncement(text) {
  const clean = String(text || '').replace(/§[0-9a-fklmnor]/gi, '').trim();
  if (!clean) return false;
  if (/^(?:starting:\s*"|done:\s*"|failed\s+"|stopped task:\s*"|stopped\s+after\s+\d+|retrying\s*\(|resuming\s+saved\s+project)/i.test(clean)) {
    return true;
  }
  if (/\b(?:no gameplay action was executed after a corrective retry|preflight fails on|exceeds max(?:_| )?build(?:_| )?blocks)\b/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Listens to Minecraft chat, validates player authorization, handles instant
 * utility commands, replies conversationally via AI chat without interrupting
 * active tasks, and enqueues natural-language tasks for the autonomous planner.
 */
class ChatHandler extends EventEmitter {
  constructor({
    config,
    logger,
    taskManager,
    registry,
    connectionManager,
    memoryManager,
    openrouter = null,
    autoLearner = null,
    experienceBrain = null,
    companionChat = null,
  } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.taskManager = taskManager;
    this.registry = registry;
    this.connectionManager = connectionManager;
    this.memoryManager = memoryManager;
    this.openrouter = openrouter;
    this.autoLearner = autoLearner;
    this.experienceBrain = experienceBrain || memoryManager?.experienceBrain || null;

    this.lastChatSentAt = 0;
    this.lastTpAcceptAt = 0;
    this.chatQueue = [];
    this.sendingQueue = false;
    this.recentMessages = [];
    this._attachedBot = null;
    this._botListeners = [];
    this._seenChatPackets = new WeakSet();
    this._lastAddressHint = new Map();
    this.companionChat =
      companionChat ||
      new CompanionChatResponder({
        config,
        logger,
        openrouter: this.openrouter,
        taskManager,
        connectionManager,
        memoryManager,
        autoLearner: this.autoLearner,
        experienceBrain: this.experienceBrain,
      });
  }

  attachToBot(bot) {
    if (!bot || this._attachedBot === bot) return;
    for (const [event, listener] of this._botListeners) {
      this._attachedBot?.removeListener?.(event, listener);
    }
    this._botListeners = [];
    this._seenChatPackets = new WeakSet();
    this._attachedBot = bot;

    const bind = (event, listener) => {
      bot.on(event, listener);
      this._botListeners.push([event, listener]);
    };
    const route = (entry, packet) => {
      if (this._attachedBot !== bot) return;
      if (packet && typeof packet === 'object') {
        if (this._seenChatPackets.has(packet)) return;
        this._seenChatPackets.add(packet);
      }
      Promise.resolve(this.handleIncomingMessage(entry)).catch((err) => {
        this.logger?.error?.(
          `Minecraft chat handling failed: ${redactSecrets(
            err.message,
            [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)
          )}`
        );
      });
    };

    for (const channel of ['chat', 'whisper']) {
      bind(channel, (username, message, _translate, packet) => {
        // Modern sender UUID metadata arrives on messagestr in the same event turn.
        if (packet && typeof packet === 'object') {
          queueMicrotask(() => route({ username, message, channel }, packet));
        } else {
          route({ username, message, channel }, packet);
        }
      });
    }

    bind('messagestr', (message, position, packet, sender, verified) => {
      if (position === 'game_info') return;
      if (verified === false && packet && typeof packet === 'object') {
        this._seenChatPackets.add(packet);
        this.logger?.warn?.('Ignored Minecraft player message with an invalid signature.');
        return;
      }
      if (sender && packet && typeof packet === 'object') {
        const normalizedUuid = (value) =>
          Buffer.isBuffer(value) ? value.toString('hex') : String(value || '').replace(/-/g, '').toLowerCase();
        const player = Object.entries(bot.players || {}).find(
          ([, entry]) => normalizedUuid(entry.uuid) === normalizedUuid(sender)
        );
        if (!player) {
          this._seenChatPackets.add(packet);
          this.logger?.debug?.('Ignored player chat: sender UUID is not in the current player list.');
          return;
        }
        const json = packet.json || packet;
        const parts = packet.with || json.with;
        const partText = (part) => {
          if (typeof part === 'string' || typeof part === 'number') return String(part);
          if (part && typeof part.toString === 'function' && part.toString !== Object.prototype.toString) {
            return part.toString();
          }
          return typeof part?.text === 'string' ? part.text + (part.extra || []).map(partText).join('') : '';
        };
        let content = Array.isArray(parts) && parts.length >= 2 ? partText(parts.at(-1)) : '';
        // Custom player-chat formatting can omit translation arguments; the sender
        // still comes from protocol UUID metadata, never a name claimed by body text.
        if (!content) {
          const name = escapeRegExp(player[0]);
          const match = String(message || '')
            .replace(/§[0-9a-fklmnor]/gi, '')
            .match(new RegExp(`^(?:\\[[^\\]\\r\\n]{1,32}\\]\\s*)*<?${name}>?\\s*(?:[:»>]| -)\\s+(.+)$`, 'i'));
          content = match?.[1] || '';
        }
        if (content) {
          const channel = /(?:commands\.message\.display\.incoming|whispers?)/i.test(
            packet.translate || json.translate || ''
          )
            ? 'whisper'
            : 'chat';
          route({ username: player[0], message: content.replace(/§[0-9a-fklmnor]/gi, ''), channel }, packet);
          return;
        }
        this._seenChatPackets.add(packet);
        this.logger?.debug?.(`Ignored player chat from "${player[0]}": unsupported message format.`);
        return;
      }
      this.handleSystemMessage({ message, position });
    });

    const botName = bot.username || this.config.minecraft.username;
    this.logger?.info?.(
      `In-game commands: @${botName} <goal> or /msg ${botName} <goal>. Authorized players: ${
        this.config.chat.allowAllPlayers ? 'all players' : this.config.chat.authorizedPlayers.join(', ') || '(none)'
      }.`
    );
  }

  handleSystemMessage({ message, position = 'system' } = {}) {
    if (this.config.chat?.autoAcceptTpa === false) {
      return { handled: false, reason: 'disabled' };
    }
    const clean = String(message || '')
      .replace(/§[0-9a-fklmnor]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || /^<[^>]+>\s/.test(clean)) {
      return { handled: false, reason: 'ignored' };
    }

    const match =
      clean.match(
        /(?:^|\s)([a-zA-Z0-9_]{2,16})\s+(?:has\s+requested\s+(?:to\s+teleport\s+to\s+you|that\s+you\s+teleport\s+to\s+them)|wants\s+(?:to\s+teleport\s+to\s+you|you\s+to\s+teleport\s+to\s+them)|sent\s+you\s+a\s+(?:teleport|tp|tpa)\s+request)/i
      ) || clean.match(/teleport\s+request\s+from\s+([a-zA-Z0-9_]{2,16})\b/i);

    if (!match || !match[1]) {
      return { handled: false, reason: 'not_tpa' };
    }

    const requester = match[1];
    const botName = this.connectionManager?.getBot?.()?.username || this.config.minecraft.username || '';
    if (requester.toLowerCase() === botName.toLowerCase()) {
      return { handled: false, reason: 'own_message' };
    }

    if (!isPlayerAuthorized(requester, this.config)) {
      this.logger?.warn?.(`Ignored teleport request from unauthorized player "${requester}" (${position}).`);
      return { handled: false, reason: 'unauthorized', requester };
    }

    const now = Date.now();
    if (now - this.lastTpAcceptAt < 2500) {
      return { handled: false, reason: 'cooldown', requester };
    }

    this.lastTpAcceptAt = now;
    this.logger?.info?.(`Auto-accepting teleport request from authorized player "${requester}" (/tpaccept).`);
    this.sendChat('/tpaccept');
    return { handled: true, action: 'tpaccept', requester };
  }

  /**
   * Wire TaskManager lifecycle events so only authorized in-game chat commands
   * optionally emit chat updates (never leak terminal/system prompts to MC chat).
   */
  bindTaskUpdates() {
    if (!this.taskManager) return;

    const shouldAnnounce = (task) => {
      if (!task) return false;
      if (['terminal', 'system'].includes(task.requestedBy)) {
        return false; // Never show terminal or system prompts in public Minecraft chat
      }
      return Boolean(this.config.chat.announceTasks);
    };

    this.taskManager.on('task_started', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Starting: "${task.instruction}"`);
      }
    });

    this.taskManager.on('task_completed', (task) => {
      if (shouldAnnounce(task)) {
        const summary = task.resultSummary ? ` - ${task.resultSummary}` : '';
        this.sendChat(`Done: "${task.instruction}"${summary}`);
      }
    });

    this.taskManager.on('task_failed', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Failed "${task.instruction}": ${task.errorMessage || 'Unknown error'}`);
      }
    });

    this.taskManager.on('task_cancelled', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Stopped task: "${task.instruction}"`);
      }
    });
  }

  getRecentMessages(limit = 50) {
    return this.recentMessages.slice(-limit);
  }

  _recordMessage(entry) {
    const clean = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...entry,
      message: redactSecrets(
        entry.message,
        [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)
      ),
    };
    this.recentMessages.push(clean);
    if (this.recentMessages.length > 100) {
      this.recentMessages.shift();
    }
    this.emit('chat_message', clean);
  }

  parseAddressedInstruction(rawMessage) {
    const parsed = this.parseIncomingAddress(rawMessage, { channel: 'chat', includeFollowUp: false });
    return parsed?.addressed ? parsed.text : null;
  }

  _mentionsOtherOnlinePlayer(rawMessage, speaker) {
    const bot = this.connectionManager?.getBot?.();
    const myName = (bot?.username || this.config.minecraft.username || '').toLowerCase();
    const speakerLower = String(speaker || '').toLowerCase();
    const players = Object.keys(bot?.players || {});
    for (const name of players) {
      const cleanName = String(name || '').trim();
      if (!cleanName) continue;
      const lowerName = cleanName.toLowerCase();
      if (lowerName === myName || lowerName === speakerLower) continue;
      if (new RegExp(`(^|[^a-z0-9_])${escapeRegExp(cleanName)}(?=$|[^a-z0-9_])`, 'i').test(rawMessage)) {
        return true;
      }
    }
    return false;
  }

  parseIncomingAddress(rawMessage, { username = null, channel = 'chat', includeFollowUp = true } = {}) {
    const trimmed = String(rawMessage || '').trim();
    if (!trimmed) return { addressed: false, text: null, matchType: null, conversationalOnly: false };

    if (channel === 'whisper') {
      return { addressed: true, text: trimmed, matchType: 'whisper', conversationalOnly: false };
    }

    const botName = this.connectionManager?.getBot?.()?.username || this.config.minecraft.username;
    const prefix = this.config.chat.prefix || `@${botName}`;
    const aliases = Array.isArray(this.config.chat?.aliases) ? this.config.chat.aliases : [];
    const candidates = [...new Set([prefix, `@${botName}`, botName, ...aliases].filter(Boolean))];

    const lower = trimmed.toLowerCase();
    for (const p of candidates) {
      const pLower = p.toLowerCase();
      if (lower.startsWith(pLower)) {
        const after = trimmed.slice(p.length);
        if (/^(?:[:,\s.!?]|$)/.test(after)) {
          const remainder = after.replace(/^[:,.\s]+/, '').trim();
          return remainder
            ? { addressed: true, text: remainder, matchType: 'prefix', conversationalOnly: false }
            : { addressed: false, text: null, matchType: null, conversationalOnly: false };
        }
      }
    }

    // Natural mid-sentence or trailing mentions (e.g. "hey DimpyKhurana what's up?")
    const mentionTargets = [...new Set([botName, ...aliases.map((a) => String(a).replace(/^@/, ''))].filter(Boolean))];
    if (this.config.chat?.mentionAnywhere !== false && mentionTargets.length > 0) {
      for (const target of mentionTargets) {
        const mentionRe = new RegExp(
          `(?:^|[\\s,(["'])@?${escapeRegExp(target)}(?=$|[\\s,.)\\]"':!?])`,
          'i'
        );
        if (mentionRe.test(trimmed)) {
          let stripped = trimmed
            .replace(new RegExp(`(?:,\\s*|\\s+)?@?${escapeRegExp(target)}\\b([!?.]*)$`, 'i'), '$1')
            .replace(new RegExp(`@?${escapeRegExp(target)}\\b[:,\\s]*`, 'i'), ' ')
            .replace(/\s+([!?.,])/g, '$1')
            .replace(/\s+/g, ' ')
            .trim();
          if (!stripped && /^(?:hi|hey|hello|yo|hiya|heya|sup|howdy)\b/i.test(trimmed)) {
            stripped = 'hey';
          }
          if (stripped) {
            return { addressed: true, text: stripped, matchType: 'mention', conversationalOnly: false };
          }
        }
      }
    }

    // Active conversational follow-up window: allow same player to reply naturally without repeating @bot
    if (
      includeFollowUp &&
      username &&
      !trimmed.startsWith('/') &&
      this.companionChat?.hasActiveDialogue?.({ speaker: username, channel }) &&
      !this._mentionsOtherOnlinePlayer(trimmed, username)
    ) {
      return { addressed: true, text: trimmed, matchType: 'followup', conversationalOnly: true };
    }

    return { addressed: false, text: null, matchType: null, conversationalOnly: false };
  }

  async handleIncomingMessage({ username, message, channel = 'chat' }) {
    const bot = this.connectionManager?.getBot();
    const myName = bot?.username || this.config.minecraft.username;

    if (!username || username.toLowerCase() === myName.toLowerCase()) {
      return { ignored: true, reason: 'own_message' };
    }

    this._recordMessage({ sender: username, message, channel, direction: 'incoming' });

    if (isAutomatedBotAnnouncement(message)) {
      return { ignored: true, reason: 'bot_status_echo' };
    }

    const addr = this.parseIncomingAddress(message, { username, channel });

    if (addr?.text && isAutomatedBotAnnouncement(addr.text)) {
      return { ignored: true, reason: 'bot_status_echo' };
    }

    if (!addr.addressed || !addr.text) {
      if (isPlayerAuthorized(username, this.config) && classifyMessageIntent(message).intent === 'task') {
        const now = Date.now();
        const last = this._lastAddressHint.get(username.toLowerCase()) || 0;
        if (now - last > 10000) {
          this._lastAddressHint.set(username.toLowerCase(), now);
          this.logger?.info?.(
            `Ignored unaddressed message from authorized player "${username}". Use @${myName} <goal> or /msg ${myName} <goal>.`
          );
        }
      }
      return { ignored: true, reason: 'not_addressed' };
    }

    const authorized = isPlayerAuthorized(username, this.config);
    if (!authorized) {
      const lowerText = addr.text.toLowerCase();
      const isControlCmd =
        /^(?:say|chat)\s*:/i.test(addr.text) ||
        ['stop', 'cancel', 'abort', 'halt', 'rerun', 'retry', 'status', 'inventory', 'inv', 'what is in your inventory?', 'stop following', 'unfollow', 'eat', 'come here', 'return to base', 'go home', 'map', 'villages', 'go to village', 'farm', 'help', 'tpaccept', 'tpyes'].includes(lowerText) ||
        /^(?:follow|come\s+(?:to\s+)?)/i.test(lowerText) ||
        /^(?:please\s+|pls\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:accept\s+(?:my\s+|the\s+|this\s+)?(?:tp|tpa|tpahere|teleport)(?:\s+request)?|tpaccept|tpyes)(?:\s+(?:please|pls))?[?!.]*$/i.test(addr.text);
      const canPublicChat =
        Boolean(this.config.chat?.publicConversation) &&
        this.companionChat?.isConversationalFeatureEnabled?.() &&
        !isControlCmd &&
        classifyMessageIntent(addr.text).intent === 'chat';

      if (canPublicChat) {
        return this.executeCommand({
          instruction: addr.text,
          requestedBy: username,
          channel,
          mode: 'chat',
        });
      }

      this.logger.warn(`Unauthorized chat command from "${username}": "${addr.text}"`);
      this.sendChat(`Sorry ${username}, you are not authorized to command me.`);
      return { handled: false, reason: 'unauthorized' };
    }

    if (addr.conversationalOnly) {
      const intentInfo = classifyMessageIntent(addr.text);
      if (intentInfo.intent !== 'chat') {
        return { ignored: true, reason: 'not_addressed' };
      }
    }

    return this.executeCommand({ instruction: addr.text, requestedBy: username, channel });
  }

  async executeCommand({ instruction, requestedBy = 'terminal', channel = null, mode = 'auto' }) {
    const clean = String(instruction || '').trim();
    if (!clean) return { handled: false, reason: 'empty' };
    if (requestedBy === 'terminal' && isTranscriptLine(clean)) {
      return { handled: false, reason: 'transcript_output' };
    }

    const lower = clean.toLowerCase();
    const bot = this.connectionManager?.getBot();
    const botName = bot?.username || this.config.minecraft.username || 'AI_Bot';

    if (this.memoryManager && requestedBy !== 'terminal' && requestedBy !== 'system') {
      this.memoryManager.upsertPlayer({ username: requestedBy });
    }

    const isRemoteOperator = ['system', 'terminal'].includes(requestedBy);
    const effectiveChannel = channel || (isRemoteOperator ? requestedBy : 'chat');
    const replyInGame = (msg) => {
      if (!isRemoteOperator) {
        if (effectiveChannel === 'whisper' && typeof bot?.whisper === 'function') {
          try {
            bot.whisper(requestedBy, msg);
            this._recordMessage({
              sender: botName,
              message: msg,
              channel: 'whisper',
              direction: 'outgoing',
            });
            return;
          } catch (_err) {
            // Fall through to standard chat
          }
        }
        this.sendChat(msg);
      } else {
        this._recordMessage({
          sender: botName,
          message: msg,
          channel: effectiveChannel,
          direction: 'outgoing',
        });
      }
    };

    // Literal chat write shortcut: "say: hello" (0 LLM tokens)
    const literalSayMatch = clean.match(/^(?:say|chat)\s*:\s*(.+)$/i);
    if (literalSayMatch) {
      const msg = literalSayMatch[1].trim();
      if (msg) {
        this.sendChat(msg);
        return { handled: true, mode: 'instant', command: 'say', message: msg };
      }
    }

    // Instant teleport request acceptance ("accept my tp", "tpaccept", "can you accept my tp request?")
    if (
      /^(?:please\s+|pls\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:accept\s+(?:my\s+|the\s+|this\s+)?(?:tp|tpa|tpahere|teleport)(?:\s+request)?|tpaccept|tpyes)(?:\s+(?:please|pls))?[?!.]*$/i.test(
        clean
      )
    ) {
      this.lastTpAcceptAt = Date.now();
      this.sendChat('/tpaccept');
      if (isRemoteOperator) {
        replyInGame('Sent /tpaccept.');
      }
      return { handled: true, mode: 'instant', command: 'tpaccept' };
    }

    // 1. Instant local control commands (zero LLM tokens, instant response)
    if (['stop', 'cancel', 'abort', 'halt'].includes(lower)) {
      this.taskManager.cancelAllTasks(`Stopped by ${requestedBy}`);
      replyInGame('Stopped all tasks and movement.');
      return { handled: true, mode: 'instant', command: 'stop' };
    }

    if (['rerun', 'retry'].includes(lower)) {
      const rerunTask = this.taskManager.rerunLastTask({ requestedBy });
      if (!rerunTask) {
        replyInGame('No previous command found to rerun.');
        return { handled: true, mode: 'instant', command: 'rerun_empty' };
      }
      return { handled: true, mode: 'autonomous_task', command: 'rerun', taskId: rerunTask.id };
    }

    if (lower === 'status') {
      const snap = this.taskManager.getStatusSnapshot();
      const pos = bot?.entity?.position;
      const posText = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : 'offline';
      const hp = bot?.health !== undefined ? `HP ${Math.round(bot.health)}/20` : '';
      const taskText = snap.activeTask
        ? `Working on "${snap.activeTask.instruction}" (${snap.activeTask.status})`
        : 'Idle';
      replyInGame(`${taskText} | Pos ${posText} ${hp}`.trim());
      return { handled: true, mode: 'instant', command: 'status' };
    }

    if (lower === 'what is in your inventory?' || lower === 'inventory' || lower === 'inv') {
      if (!bot || !bot.entity) {
        replyInGame('I am not connected to the server right now.');
        return { handled: true, mode: 'instant', command: 'inventory' };
      }
      const inv = summarizeInventory(bot);
      const entries = Object.entries(inv.counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k, v]) => `${k} x${v}`);
      replyInGame(entries.length > 0 ? `Inventory: ${entries.join(', ')}` : 'My inventory is empty.');
      return { handled: true, mode: 'instant', command: 'inventory' };
    }

    if (lower === 'stop following' || lower === 'unfollow') {
      if (bot?.entity) {
        await this.registry.executeTool('stop_following', {}, { bot, config: this.config });
      }
      replyInGame('Stopped following.');
      return { handled: true, mode: 'instant', command: 'stop_following' };
    }

    if (lower === 'eat' || lower === 'eat food') {
      if (bot?.entity) {
        const res = await this.registry.executeTool('eat_food', {}, { bot, config: this.config });
        replyInGame(res.ok ? `Ate ${res.ate}.` : res.error);
        return { handled: true, mode: 'instant', command: 'eat_food', res };
      }
    }

    const followMatch = clean.match(/^follow\s+([A-Za-z0-9_]{1,16})$/i);
    if (followMatch && bot?.entity) {
      const targetUser = followMatch[1].toLowerCase() === 'me' && !isRemoteOperator ? requestedBy : followMatch[1];
      if (targetUser.toLowerCase() !== 'me') {
        await this.taskManager?.pauseForMovementCommand?.();
        const res = await this.registry.executeTool(
          'follow_player',
          { username: targetUser, comeOnce: false },
          { bot, config: this.config }
        );
        replyInGame(res.ok ? `Following ${targetUser}.` : res.error);
        return { handled: true, mode: 'instant', command: 'follow_player', res };
      }
    }

    const coordinateCome = clean.match(/^come\s+(?:to\s+)?(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)$/i);
    if (coordinateCome && bot?.entity) {
      await this.taskManager?.pauseForMovementCommand?.();
      const res = await this.registry.executeTool('move_to', { x: Number(coordinateCome[1]), y: Number(coordinateCome[2]), z: Number(coordinateCome[3]) }, { bot, config: this.config, memoryManager: this.memoryManager });
      replyInGame(res.ok ? 'Reached the supplied coordinates.' : res.error);
      return { handled: true, mode: 'instant', command: 'come_to_coordinates', res };
    }

    const comeMatch = clean.match(/^come\s+(?:to\s+)?([A-Za-z0-9_]{1,16})$/i);
    if (comeMatch && bot?.entity) {
      const word = comeMatch[1].toLowerCase();
      if (word !== 'here' && (word !== 'me' || !isRemoteOperator)) {
        const targetUser = word === 'me' ? requestedBy : comeMatch[1];
        await this.taskManager?.pauseForMovementCommand?.();
        const res = await this.registry.executeTool(
          'follow_player',
          { username: targetUser, comeOnce: true },
          { bot, config: this.config }
        );
        replyInGame(res.ok ? `Came to ${targetUser}.` : res.error);
        return { handled: true, mode: 'instant', command: 'come_to_player', res };
      }
    }

    if (lower === 'come here' && !isRemoteOperator && bot?.entity) {
      await this.taskManager?.pauseForMovementCommand?.();
      const res = await this.registry.executeTool(
        'follow_player',
        { username: requestedBy, comeOnce: true },
        { bot, config: this.config }
      );
      replyInGame(res.ok ? `Came to ${requestedBy}.` : res.error);
      return { handled: true, mode: 'instant', command: 'come_to_me', res };
    }

    if (lower === 'return to base' || lower === 'go home' || lower === 'go to base') {
      if (bot?.entity) {
        replyInGame('Returning to saved base...');
        const res = await this.registry.executeTool(
          'return_to_base',
          { locationName: 'base' },
          { bot, config: this.config, memoryManager: this.memoryManager }
        );
        replyInGame(res.ok ? 'Arrived back at base.' : res.error);
        return { handled: true, mode: 'instant', command: 'return_to_base', res };
      }
    }

    if (lower === 'map') {
      const map = this.taskManager?.survivalRoutine?.worldMap;
      if (!map) {
        replyInGame('No exploration map recorded yet.');
        return { handled: true, mode: 'instant', command: 'map' };
      }
      const dim = bot?.game?.dimension || 'overworld';
      const stats = map.getStats(dim);
      replyInGame(`Map (${dim}): ${stats.chunks || 0} explored chunks, ${stats.villages || 0} remembered villages.`);
      return { handled: true, mode: 'instant', command: 'map', stats };
    }

    if (lower === 'villages') {
      const map = this.taskManager?.survivalRoutine?.worldMap;
      if (!map) {
        replyInGame('No villages remembered yet.');
        return { handled: true, mode: 'instant', command: 'villages' };
      }
      const dim = bot?.game?.dimension || 'overworld';
      const villages = map.listVillages(dim).slice(0, 5);
      replyInGame(villages.length
        ? `Villages: ${villages.map(v => `(${v.chunk_x * 16 + 8}, ${v.surface_y ?? '?'}, ${v.chunk_z * 16 + 8})`).join(', ')}`
        : `No villages found yet in ${dim}.`);
      return { handled: true, mode: 'instant', command: 'villages', villages };
    }

    if (lower === 'go to village' && bot?.entity) {
      const map = this.taskManager?.survivalRoutine?.worldMap;
      const dim = bot.game?.dimension || 'overworld';
      const villages = map?.listVillages?.(dim) || [];
      if (!villages.length) {
        replyInGame(`No remembered villages in ${dim} yet.`);
        return { handled: true, mode: 'instant', command: 'go_to_village' };
      }
      const pos = bot.entity.position;
      const nearest = [...villages].sort((a, b) =>
        Math.hypot(a.chunk_x * 16 + 8 - pos.x, a.chunk_z * 16 + 8 - pos.z) -
        Math.hypot(b.chunk_x * 16 + 8 - pos.x, b.chunk_z * 16 + 8 - pos.z))[0];
      const tx = nearest.chunk_x * 16 + 8;
      const ty = nearest.surface_y ?? Math.round(pos.y);
      const tz = nearest.chunk_z * 16 + 8;
      replyInGame(`Heading to village (${tx}, ${ty}, ${tz})...`);
      const res = await this.registry.executeTool('move_to', { x: tx, y: ty, z: tz, range: 6 }, { bot, config: this.config, memoryManager: this.memoryManager });
      replyInGame(res.ok ? `Arrived at village (${tx}, ${ty}, ${tz}).` : (res.error || 'Could not reach village.'));
      return { handled: true, mode: 'instant', command: 'go_to_village', res };
    }

    if (lower === 'farm' && bot?.entity && this.registry?.has?.('farm_crops')) {
      const res = await this.registry.executeTool(
        'farm_crops',
        { action: 'cycle', radius: 12, maxPlots: 6 },
        { bot, config: this.config, memoryManager: this.memoryManager }
      );
      replyInGame(res.ok
        ? `Farm cycle: harvested ${res.harvested}, tilled ${res.tilled}, planted ${res.planted} (replanted ${res.replanted}).`
        : (res.error || 'Nothing to farm nearby.'));
      return { handled: true, mode: 'instant', command: 'farm_crops', res };
    }

    if (lower === 'help') {
      replyInGame(
        `Commands: ${this.config.chat.prefix} <goal or chat> | stop | status | inventory | follow me | come to me | return to base | map | villages | farm`
      );
      return { handled: true, mode: 'instant', command: 'help' };
    }

    // 2. Conversational AI chat -> Minecraft chat only (terminal bare lines always execute tasks unless /chat mode='chat' is explicit)
    const canConverse =
      mode === 'chat' ||
      (mode !== 'task' && requestedBy !== 'terminal' && this.companionChat?.isConversationalFeatureEnabled?.());
    if (canConverse) {
      const intentInfo = classifyMessageIntent(clean, { mode });
      if (intentInfo.intent === 'chat') {
        const chatResult = await this.companionChat.generateReply({
          speaker: requestedBy,
          channel: effectiveChannel,
          message: clean,
          mode,
          bypassCooldown: isRemoteOperator || mode === 'chat',
        });
        if (chatResult.ok && chatResult.reply) {
          replyInGame(chatResult.reply);
        }
        return {
          handled: true,
          mode: 'chat_reply',
          reply: chatResult.reply || '',
          source: chatResult.source || 'none',
          reason: chatResult.reason || null,
        };
      }
    }

    // 3. Natural-language objective -> immediately preempts any running task
    const task = this.taskManager.enqueueTask({
      instruction: clean,
      requestedBy,
      priority: 5,
      replaceCurrent: true,
    });
    if (!isRemoteOperator) {
      this.logger?.info?.(`Accepted Minecraft ${effectiveChannel} task from "${requestedBy}" (${task.id}).`);
    }

    return { handled: true, mode: 'autonomous_task', taskId: task.id };
  }

  sendChat(rawText) {
    const clean = redactSecrets(
      String(rawText || ''),
      [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)
    )
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (!clean) return;

    const maxLen = this.config.chat.maxMessageLength || 180;
    const text = clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;

    this._recordMessage({
      sender: this.config.minecraft.username,
      message: text,
      channel: 'chat',
      direction: 'outgoing',
    });

    this.chatQueue.push(text);
    this._flushChatQueue();
  }

  async _flushChatQueue() {
    if (this.sendingQueue) return;
    this.sendingQueue = true;
    try {
      while (this.chatQueue.length > 0) {
        const bot = this.connectionManager?.getBot();
        if (!bot || !bot.entity) {
          this.chatQueue = [];
          break;
        }

        const elapsed = Date.now() - this.lastChatSentAt;
        const cooldown = this.config.chat.cooldownMs ?? 1500;
        if (elapsed < cooldown) {
          await new Promise((r) => setTimeout(r, cooldown - elapsed));
        }

        const msg = this.chatQueue.shift();
        if (msg && this.connectionManager?.getBot()?.entity) {
          try {
            bot.chat(msg);
            this.lastChatSentAt = Date.now();
          } catch (err) {
            this.logger?.warn?.(`Failed to send Minecraft chat message: ${err.message}`);
          }
        }
      }
    } finally {
      this.sendingQueue = false;
    }
  }
}

module.exports = {
  ChatHandler,
};
