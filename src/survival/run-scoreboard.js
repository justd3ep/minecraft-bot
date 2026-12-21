'use strict';

const { randomUUID } = require('node:crypto');
const { isOverworld } = require('./night-survival');

const KEY = 'survival_scores_v1';
const LIMIT = 10;

class SurvivalScoreboard {
  constructor({ memory, requests = () => 0, now = Date.now }) {
    Object.assign(this, { memory, requests, now });
    this.history = [];
  }

  start(bot) {
    if (this.current || !isOverworld(bot) || !Number.isFinite(bot.time?.timeOfDay)) return;
    if (!this.loaded) {
      this.loaded = true;
      try {
        const rows = JSON.parse(this.memory?.getFact?.(KEY) || '[]');
        if (Array.isArray(rows)) this.history = rows.slice(0, LIMIT).map(row =>
          row.status === 'running' ? { ...row, status: 'interrupted', firstNight: row.firstNight === 'pending' ? 'unverified' : row.firstNight } : row);
      } catch { /* A fresh series can still be measured. */ }
    }
    this.requestStart = this.requests();
    this.current = { id: randomUUID(), startedAt: this.now(), status: 'running', firstNight: 'pending',
      firstMealMs: null, deaths: 0, modelRequests: 0, ageMs: 0 };
    this.nightSeen = false;
    this.dayStarted = Number.isFinite(bot.time.day) ? bot.time.day : null;
    this.save();
  }

  observe(bot) {
    if (!this.current) this.start(bot);
    if (!this.current) return;
    this.tally();
    if (this.current.firstNight !== 'pending' || !isOverworld(bot)) return;
    if (bot.time?.timeOfDay >= 12541) this.nightSeen = true;
    const laterDay = this.dayStarted === null || (Number.isFinite(bot.time?.day) && bot.time.day > this.dayStarted);
    if (this.nightSeen && laterDay && bot.time?.timeOfDay < 12541 && (bot.health ?? 20) > 0) {
      this.current.firstNight = 'survived';
      this.save();
    }
  }

  recordMeal() {
    if (this.current && this.current.firstMealMs === null) {
      this.current.firstMealMs = this.now() - this.current.startedAt;
      this.save();
    }
  }

  death() {
    if (!this.current) return;
    this.current.deaths++;
    if (this.current.firstNight === 'pending') this.current.firstNight = 'died before dawn';
    this.save();
  }

  finish() {
    if (!this.current) return;
    this.current.status = 'ended';
    if (this.current.firstNight === 'pending') this.current.firstNight = 'unverified';
    this.save();
    this.history.unshift(this.current);
    this.history = this.history.slice(0, LIMIT);
    this.current = null;
  }

  tally() {
    this.current.ageMs = Math.max(0, this.now() - this.current.startedAt);
    this.current.modelRequests = Math.max(0, this.requests() - this.requestStart);
  }

  save() {
    this.tally();
    try {
      this.memory?.rememberFact?.({ key: KEY, topic: 'survival runtime', importance: 1, content: JSON.stringify(this.rows()) });
    } catch { /* Telemetry cannot interrupt the bot. */ }
  }

  rows() { return [this.current, ...this.history].filter(Boolean).slice(0, LIMIT); }
}

module.exports = { SurvivalScoreboard };
