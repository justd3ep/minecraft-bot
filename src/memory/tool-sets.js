'use strict';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'please', 'now',
  'some', 'more', 'your', 'about', 'can', 'you', 'bot', 'just', 'get', 'then',
  'again',
]);

// Core read-only perception / state query tools (do not mutate the world).
const OBSERVATION_TOOLS = new Set([
  'get_inventory',
  'get_player_status',
  'look_around',
  'look_snapshot',
  'get_nearby_players',
  'find_nearest_block',
  'find_nearest_entity',
  'inspect_block',
  'inspect_blocks',
  'scan_structure',
  'get_task_status',
  'recall_memory',
]);

// Broader read-only + meta tools skipped during skill/review extraction.
const READ_ONLY_TOOLS = new Set([
  ...OBSERVATION_TOOLS,
  'stop_current_task',
  'run_checklist',
  'inspect_build_area',
  'list_build_generators',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
  'get_villager_trades',
]);

// Communication / memory / observation calls that do not represent world work.
const NON_WORK_TOOLS = new Set([
  'send_chat',
  'remember_fact',
  'save_location',
  'recall_memory',
  'get_inventory',
  'get_player_status',
  'look_around',
  'look_snapshot',
  'get_nearby_players',
  'get_task_status',
]);

// Non-action tools ignored when extracting reusable procedures.
const IGNORED_PROCEDURE_TOOLS = new Set([
  ...NON_WORK_TOOLS,
  'inspect_block',
  'inspect_blocks',
  'scan_structure',
  'find_nearest_block',
  'find_nearest_entity',
  'list_build_generators',
  'inspect_build_area',
  'plan_crafting_dependencies',
  'list_schematics',
  'inspect_schematic',
  'find_flat_build_site',
  'get_villager_trades',
]);

function extractTokens(text) {
  const lower = String(text || '').toLowerCase();
  return [...new Set(`${lower} ${lower.replace(/_/g, ' ')}`.split(/[^a-z_]+/).flatMap((word) => {
    if (word.length < 3 || STOP_WORDS.has(word)) return [];
    return [word, word.replace(/(?:ing|ed|s)$/, '')];
  }).filter(Boolean))].slice(0, 30);
}

module.exports = {
  STOP_WORDS,
  OBSERVATION_TOOLS,
  READ_ONLY_TOOLS,
  NON_WORK_TOOLS,
  IGNORED_PROCEDURE_TOOLS,
  extractTokens,
};
