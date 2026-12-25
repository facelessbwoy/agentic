import type { JsonSchemaObject } from '../../../types/tools.js';

export interface WebSearchToolInput extends Record<string, unknown> {
  readonly query: string;
  readonly allowed_domains?: readonly string[];
  readonly blocked_domains?: readonly string[];
}

export const webSearchToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      description: 'Search query string. Include the current year when looking for recent information.',
    },
    allowed_domains: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional list of domains to exclusively include in results (do not combine with blocked_domains).',
    },
    blocked_domains: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional list of domains to exclude from results (do not combine with allowed_domains).',
    },
  },
  required: ['query'],
  additionalProperties: false,
};
