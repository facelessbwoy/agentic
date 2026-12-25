import type { JsonSchemaObject } from '../../../types/tools.js';

export interface EditToolInput extends Record<string, unknown> {
  readonly path: string;
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all?: boolean;
}

export const editToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description: 'Path to the file to edit.',
    },
    old_string: {
      type: 'string',
      description: 'Exact substring to replace (or empty string to create a new file / populate an empty file).',
    },
    new_string: {
      type: 'string',
      description: 'Replacement string.',
    },
    replace_all: {
      type: 'boolean',
      description: 'Replace every occurrence instead of requiring a unique match (default: false).',
    },
  },
  required: ['path', 'old_string', 'new_string'],
  additionalProperties: false,
};
