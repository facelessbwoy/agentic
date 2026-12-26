import type { JsonSchemaObject } from '../../../types/tools.js';

export interface GetTimeToolInput extends Record<string, unknown> {
  readonly location: string;
  readonly description: string;
}

export const getTimeToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    location: {
      type: 'string',
      minLength: 1,
      description:
        'A city, region, or country (e.g. "Kampala, Uganda"), or an IANA timezone name (e.g. "Africa/Kampala").',
    },
    description: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description:
        'A short present-tense sentence saying what you are doing, e.g. "Checking the time in Tokyo".',
    },
  },
  required: ['location', 'description'],
  additionalProperties: false,
};
