import type { JsonSchemaObject } from '../../../types/tools.js';

export interface ReadToolInput extends Record<string, unknown> {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
}

export const readToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description: 'File path relative to the execution environment working directory.',
    },
    offset: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-based line number to start reading from.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of lines to return.',
    },
  },
  required: ['path'],
  additionalProperties: false,
};
