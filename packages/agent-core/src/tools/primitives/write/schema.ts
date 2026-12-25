import type { JsonSchemaObject } from '../../../types/tools.js';

export interface WriteToolInput extends Record<string, unknown> {
  readonly path: string;
  readonly content: string;
}

export const writeToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description: 'Destination file path relative to the working directory.',
    },
    content: {
      type: 'string',
      description: 'Full UTF-8 file content to write.',
    },
  },
  required: ['path', 'content'],
  additionalProperties: false,
};
