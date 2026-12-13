'use strict';

const Ajv = require('ajv');

const ajv = new Ajv({
  allErrors: true,
  coerceTypes: false,
  useDefaults: true,
  removeAdditional: false,
  strict: false,
});

const validatorCache = new WeakMap();

/**
 * Compile and cache an AJV validator for a JSON schema.
 */
function compileSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    throw new Error('Schema must be a valid JSON Schema object.');
  }
  if (validatorCache.has(schema)) {
    return validatorCache.get(schema);
  }
  const validate = ajv.compile(schema);
  validatorCache.set(schema, validate);
  return validate;
}

/**
 * Validate tool arguments against a JSON Schema.
 * Returns { valid: true, value } or { valid: false, errors, message }.
 */
function validateWithSchema(schema, args) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  const validate = compileSchema(schema);
  const valid = validate(input);
  if (valid) {
    return { valid: true, value: input };
  }

  const errors = (validate.errors || []).map((err) => {
    const field = err.instancePath ? err.instancePath.replace(/^\//, '').replace(/\//g, '.') : '(root)';
    return `${field}: ${err.message}`;
  });

  return {
    valid: false,
    errors,
    message: `Parameter validation failed: ${errors.join('; ')}`,
  };
}

/**
 * Safely parse JSON arguments returned by an LLM tool call.
 */
function parseToolArguments(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    return { ok: true, value: {} };
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, value: rawArgs };
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Tool arguments JSON must decode to an object.' };
      }
      return { ok: true, value: parsed };
    } catch (err) {
      return { ok: false, error: `Malformed JSON tool arguments: ${err.message}` };
    }
  }
  return { ok: false, error: 'Tool arguments must be a JSON string or plain object.' };
}

/**
 * Normalize a Minecraft item or block name (e.g. "Oak Log" -> "oak_log").
 */
function normalizeMinecraftName(name) {
  if (typeof name !== 'string') return '';
  return name
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/[\s-]+/g, '_');
}

module.exports = {
  ajv,
  compileSchema,
  validateWithSchema,
  parseToolArguments,
  normalizeMinecraftName,
};
