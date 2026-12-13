'use strict';

/**
 * Rolling multi-turn conversation memory inspired by Core Companion's
 * ConversationMemory & active dialogue focus window.
 *
 * Stores short per-speaker dialogue turns in memory with TTL expiration and
 * tracks whether a player currently has an active chat focus window so natural
 * follow-ups do not always need the bot's name repeated.
 */
class ConversationMemory {
  constructor({
    maxTurns = 10,
    dialogueWindowMs = 45000,
    memoryTtlMs = 30 * 60 * 1000,
  } = {}) {
    this.maxTurns = Math.max(2, Number(maxTurns) || 10);
    this.dialogueWindowMs = Math.max(0, Number(dialogueWindowMs) || 0);
    this.memoryTtlMs = Math.max(60000, Number(memoryTtlMs) || 30 * 60 * 1000);
    this._dialogues = new Map();
  }

  _keyFor(speaker, channel = 'chat') {
    const cleanChannel = String(channel || 'chat').trim().toLowerCase() || 'chat';
    const cleanSpeaker = String(speaker || 'player').trim().toLowerCase() || 'player';
    return `${cleanChannel}:${cleanSpeaker}`;
  }

  _getOrCreate(speaker, channel = 'chat') {
    const key = this._keyFor(speaker, channel);
    let entry = this._dialogues.get(key);
    if (!entry) {
      entry = {
        key,
        speaker: String(speaker || 'player').trim() || 'player',
        channel: String(channel || 'chat').trim().toLowerCase() || 'chat',
        turns: [],
        lastUserAt: 0,
        lastBotReplyAt: 0,
        lastBotReplyText: '',
        windowClosedAt: 0,
      };
      this._dialogues.set(key, entry);
    }
    return entry;
  }

  _prune(entry, now = Date.now()) {
    if (!entry) return;
    const cutoff = now - this.memoryTtlMs;
    if (entry.turns.length > 0) {
      entry.turns = entry.turns.filter((t) => (t.timestamp || 0) >= cutoff);
    }
    const maxMessages = this.maxTurns * 2;
    if (entry.turns.length > maxMessages) {
      entry.turns = entry.turns.slice(-maxMessages);
    }
  }

  recordTurn({
    speaker,
    channel = 'chat',
    role,
    text,
    kind = 'chat',
    timestamp = Date.now(),
  }) {
    const cleanText = String(text || '').trim();
    if (!cleanText || (role !== 'user' && role !== 'assistant')) {
      return null;
    }

    const entry = this._getOrCreate(speaker, channel);
    this._prune(entry, timestamp);

    const turn = {
      role,
      speaker: entry.speaker,
      content: cleanText,
      kind,
      timestamp,
    };
    entry.turns.push(turn);

    if (role === 'user') {
      entry.lastUserAt = timestamp;
    } else if (role === 'assistant') {
      entry.lastBotReplyAt = timestamp;
      entry.lastBotReplyText = cleanText;
      entry.windowClosedAt = 0;
    }

    this._prune(entry, timestamp);
    return turn;
  }

  getHistory({ speaker, channel = 'chat', limit = null, now = Date.now() } = {}) {
    const key = this._keyFor(speaker, channel);
    const entry = this._dialogues.get(key);
    if (!entry) return [];
    this._prune(entry, now);
    const maxItems = limit ? Math.max(1, limit) : this.maxTurns * 2;
    return entry.turns.slice(-maxItems).map((t) => ({
      role: t.role,
      speaker: t.speaker,
      content: t.content,
      kind: t.kind,
      timestamp: t.timestamp,
    }));
  }

  getRecentAssistantReplies({ speaker, channel = 'chat', limit = 3, now = Date.now() } = {}) {
    const history = this.getHistory({ speaker, channel, now });
    return history
      .filter((t) => t.role === 'assistant')
      .slice(-Math.max(1, limit))
      .map((t) => t.content);
  }

  getDialogueState({ speaker, channel = 'chat', now = Date.now() } = {}) {
    const key = this._keyFor(speaker, channel);
    const entry = this._dialogues.get(key);
    if (!entry) {
      return {
        active: false,
        turnCount: 0,
        lastUserAt: 0,
        lastBotReplyAt: 0,
        lastBotReplyText: '',
      };
    }
    this._prune(entry, now);
    const active =
      this.dialogueWindowMs > 0 &&
      entry.lastBotReplyAt > entry.windowClosedAt &&
      now - entry.lastBotReplyAt <= this.dialogueWindowMs;
    return {
      active,
      turnCount: entry.turns.length,
      lastUserAt: entry.lastUserAt,
      lastBotReplyAt: entry.lastBotReplyAt,
      lastBotReplyText: entry.lastBotReplyText,
    };
  }

  hasActiveDialogue({ speaker, channel = 'chat', now = Date.now() } = {}) {
    return this.getDialogueState({ speaker, channel, now }).active;
  }

  markDialogueEnded({ speaker, channel = 'chat', now = Date.now() } = {}) {
    const key = this._keyFor(speaker, channel);
    const entry = this._dialogues.get(key);
    if (entry) {
      entry.windowClosedAt = now;
    }
  }

  clear({ speaker, channel } = {}) {
    if (!speaker) {
      this._dialogues.clear();
      return;
    }
    const key = this._keyFor(speaker, channel || 'chat');
    this._dialogues.delete(key);
  }
}

module.exports = {
  ConversationMemory,
};
