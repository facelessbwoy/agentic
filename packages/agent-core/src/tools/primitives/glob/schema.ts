import type { JsonSchemaObject } from '../../../types/tools.js';

export interface GlobToolInput extends Record<string, unknown> {
  readonly pattern: string;
  readonly path?: string;
  readonly ignore?: readonly string[];
  readonly max_results?: number;
}

export const globToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      minLength: 1,
      description: 'Glob pattern to match against relative file paths (e.g., "**/*.ts").',
    },
    path: {
      type: 'string',
      description: 'Optional directory root relative to cwd (default: ".").',
    },
    ignore: {
      type: 'array',
      items: { type: 'string' },
      description: 'Additional directory or file path segments to ignore.',
    },
    max_results: {
      type: 'integer',
      minimum: 1,
      maximum: 10_000,
      description: 'Maximum number of matching file paths to return (default: 100).',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};
