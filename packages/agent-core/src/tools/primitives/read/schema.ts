import type { JsonSchemaObject } from '../../../types/tools.js';

export interface ReadToolInput extends Record<string, unknown> {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly pages?: string;
  readonly entry?: string;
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
      description: 'Optional 1-based line number to start reading from (text files or ZIP entry lists).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of lines to return (text files or ZIP entry lists).',
    },
    pages: {
      type: 'string',
      minLength: 1,
      description: 'Optional 1-based PDF page range to read (e.g. "1-5", "3", "10-15"). Runs local OCR automatically on scanned PDFs. Maximum 10 pages per call.',
    },
    entry: {
      type: 'string',
      minLength: 1,
      description: 'Optional relative entry path inside a `.zip` archive to inspect without extracting (e.g. "src/index.ts").',
    },
  },
  required: ['path'],
  additionalProperties: false,
};
