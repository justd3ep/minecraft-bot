'use strict';

const { fault } = require('./protocol');
const { compileDesign } = require('./design-store');

class BossPlanner {
  constructor({ store, config, logger, llm = null }) {
    Object.assign(this, { store, config, logger, llm });
    this.busy = false;
  }

  async plan(input) {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(input?.projectId || '') || typeof input.instruction !== 'string' || !input.instruction.trim() || input.instruction.length > 4000) throw fault(400, 'INVALID_OBJECTIVE', 'Provide a project ID and an instruction of at most 4000 characters.');
    const existing = this.store.scheduler.projectStatus(input.projectId);
    if (existing) return this.store.scheduler.resume({ projectId: input.projectId });
    if (this.busy) throw fault(409, 'PLANNER_BUSY', 'The boss already has a planning request in progress.');
    if (this.store.scheduler.status().some((project) => !['complete', 'cancelled'].includes(project.state))) throw fault(409, 'PROJECT_ACTIVE', 'Resume/cancel the existing design before starting another.');
    let origin = input.origin;
    if (!origin) {
      const reports = this.store.db.prepare('SELECT report FROM team_live_workers').all().map((row) => JSON.parse(row.report));
      const live = reports.find((entry) => entry.reportedAt + 15000 > this.store.now());
      if (!live) throw fault(409, 'ORIGIN_REQUIRED', 'Provide coordinates or connect a creative worker so here has a live position.');
      origin = { x: Math.floor(live.position.x) + 2, y: Math.floor(live.position.y), z: Math.floor(live.position.z) + 2 };
    }
    if (!['x', 'y', 'z'].every((key) => Number.isSafeInteger(origin[key]))) throw fault(400, 'INVALID_ORIGIN', 'Origin must be exact integer coordinates.');
    this.busy = true;
    try {
      const { listSkillGenerators } = require('../builder/skill-adapter');
      const generators = await listSkillGenerators();
      if (!this.llm) {
        const { OpenRouterClient } = require('../ai/openrouter');
        const config = { ...this.config, ai: { ...this.config.ai, llmFallbackEnabled: false },
          openrouter: { ...this.config.openrouter, maxRetries: 0 }, nous: { ...this.config.nous, maxRetries: 0 } };
        this.llm = new OpenRouterClient(config, { logger: this.logger });
      }
      const result = await this.llm.chatCompletion({
        messages: [{ role: 'system', content: 'Select one exact Minecraft generator design for the human objective. Return select_design once. The boss fixes the site and manages all workers. Do not plan tool loops, resource collection, or choose coordinates. Unsupported blocks fail preflight; use ordinary architectural blocks. No previous task history applies. Available generators: ' + JSON.stringify(generators) }, { role: 'user', content: input.instruction }],
        tools: [{ type: 'function', function: { name: 'select_design', description: 'Choose a generator and parameters for one saved design.', parameters: { type: 'object', properties: { template: { type: 'string' }, params: { type: 'object' }, width: { type: 'integer' }, length: { type: 'integer' }, height: { type: 'integer' }, material: { type: 'string' }, facing: { type: 'string' } }, required: ['template'], additionalProperties: false } } }],
        toolChoice: { type: 'function', function: { name: 'select_design' } }, reasoningEffort: 'minimal', maxTokens: 1800,
      });
      if (result.toolCalls?.length !== 1 || result.toolCalls[0].name !== 'select_design' || !result.toolCalls[0].arguments) throw fault(422, 'DESIGN_NOT_RETURNED', 'Planner returned no usable design; no automatic retry was made.');
      const spec = result.toolCalls[0].arguments;
      if (![...generators.map((entry) => entry.name), 'wooden_house', 'platform', 'shelter'].includes(spec.template)) throw fault(422, 'UNKNOWN_TEMPLATE', 'Planner selected an unsupported template.');
      const design = await compileDesign({ projectId: input.projectId, origin, source: { kind: 'blueprint', spec } }, this.store.world);
      return this.store.scheduler.import(design);
    } finally { this.busy = false; }
  }
}

module.exports = { BossPlanner };
