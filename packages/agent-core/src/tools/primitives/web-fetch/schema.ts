import type { JsonSchemaObject } from '../../../types/tools.js';

export interface WebFetchToolInput extends Record<string, unknown> {
  readonly url: string;
  readonly prompt: string;
}

export const webFetchToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      minLength: 1,
      description: 'Fully-formed HTTP or HTTPS URL to fetch content from (http:// is upgraded to https://).',
    },
    prompt: {
      type: 'string',
      minLength: 1,
      description: 'Specific question or extraction instructions to run against the fetched page content.',
    },
  },
  required: ['url', 'prompt'],
  additionalProperties: false,
};
