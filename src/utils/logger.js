'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const winston = require('winston');

const logEvents = new EventEmitter();
const RECENT_LOGS_LIMIT = 250;
const recentLogs = [];

/**
 * Redact API keys and Bearer tokens from any string or nested object.
 */
function redactSecrets(value, secretHints = []) {
  if (value === null || value === undefined) return value;

  const patterns = [
    /sk-or-v1-[a-zA-Z0-9_-]+/g,
    /sk-nous-[a-zA-Z0-9_-]+/g,
    /Bearer\s+[a-zA-Z0-9._-]+/gi,
  ];
  for (const hint of secretHints) {
    if (hint && hint.length >= 6) {
      const escaped = hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      patterns.push(new RegExp(escaped, 'g'));
    }
  }

  const sanitizeString = (str) => {
    let out = str;
    for (const pat of patterns) {
      out = out.replace(pat, '[REDACTED]');
    }
    return out;
  };

  if (typeof value === 'string') return sanitizeString(value);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secretHints));
  if (typeof value === 'object') {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: sanitizeString(value.message || ''),
        stack: value.stack ? sanitizeString(value.stack) : undefined,
      };
    }
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (/api[-_]?key|authorization|token|secret|password/i.test(k)) {
        clean[k] = v ? '[REDACTED]' : '';
      } else {
        clean[k] = redactSecrets(v, secretHints);
      }
    }
    return clean;
  }
  return value;
}

function createLogger(options = {}) {
  const logDir = options.logDir || path.resolve(process.cwd(), 'logs');
  const level = options.level || process.env.LOG_LEVEL || 'info';
  const apiKeyHint = options.apiKeyHint || process.env.OPENROUTER_API_KEY || '';
  const extraHints = Array.isArray(options.apiKeyHints) ? options.apiKeyHints : [];
  const defaultHints = [apiKeyHint, process.env.NOUS_API_KEY || '', ...extraHints].filter(Boolean);
  const silent = Boolean(options.silent);

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const secretRedactor = winston.format((info) => {
    const hints = defaultHints;
    info.message = redactSecrets(info.message, hints);
    for (const key of Object.keys(info)) {
      if (key !== 'level' && key !== 'timestamp' && key !== 'message' && typeof key !== 'symbol') {
        info[key] = redactSecrets(info[key], hints);
      }
    }
    return info;
  });

  const streamBroadcastFormat = winston.format((info) => {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: info.timestamp || new Date().toISOString(),
      level: info.level,
      module: info.module || 'app',
      message: info.message,
      meta: info.meta || undefined,
    };
    recentLogs.push(entry);
    if (recentLogs.length > RECENT_LOGS_LIMIT) {
      recentLogs.shift();
    }
    logEvents.emit('log', entry);
    return info;
  });

  const consoleFormat = winston.format.combine(
    winston.format.timestamp({ format: 'HH:mm:ss' }),
    secretRedactor(),
    streamBroadcastFormat(),
    winston.format.colorize({ all: true }),
    winston.format.printf(({ timestamp, level: lvl, module: mod, message, ...rest }) => {
      const modTag = mod ? `[${mod}] ` : '';
      const extraKeys = Object.keys(rest).filter(
        (k) => k !== 'splat' && k !== 'meta' && typeof rest[k] !== 'symbol'
      );
      const extra = extraKeys.length > 0 ? ` ${JSON.stringify(rest)}` : '';
      return `${timestamp} ${lvl}: ${modTag}${message}${extra}`;
    })
  );

  const fileFormat = winston.format.combine(
    winston.format.timestamp(),
    secretRedactor(),
    winston.format.json()
  );

  const transports = [
    new winston.transports.File({
      filename: path.join(logDir, 'error.log'),
      level: 'error',
      format: fileFormat,
      maxsize: 5 * 1024 * 1024,
      maxFiles: 3,
    }),
    new winston.transports.File({
      filename: path.join(logDir, 'bot.log'),
      format: fileFormat,
      maxsize: 10 * 1024 * 1024,
      maxFiles: 5,
    }),
  ];

  if (!silent) {
    transports.push(
      new winston.transports.Console({
        format: consoleFormat,
      })
    );
  }

  const logger = winston.createLogger({
    level,
    transports,
    exitOnError: false,
  });

  logger.childModule = (moduleName) => logger.child({ module: moduleName });
  return logger;
}

const logger = createLogger({ silent: process.env.NODE_ENV === 'test' });

function getRecentLogs(limit = 100) {
  return recentLogs.slice(-limit);
}

module.exports = {
  logger,
  createLogger,
  redactSecrets,
  logEvents,
  getRecentLogs,
};
