import type { JsonSchemaObject } from '../../../types/tools.js';

export interface BashToolInput extends Record<string, unknown> {
  readonly command: string;
  readonly cwd?: string;
  readonly timeout_ms?: number;
}

export const bashToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      minLength: 1,
      description: 'The shell command string to execute.',
    },
    cwd: {
      type: 'string',
      description: 'Optional working directory relative to the environment root.',
    },
    timeout_ms: {
      type: 'integer',
      minimum: 1,
      maximum: 600_000,
      description: 'Execution timeout in milliseconds (default: 120000, max: 600000).',
    },
  },
  required: ['command'],
  additionalProperties: false,
};
