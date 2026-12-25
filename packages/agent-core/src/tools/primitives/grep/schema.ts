import type { JsonSchemaObject } from '../../../types/tools.js';

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

export interface GrepToolInput extends Record<string, unknown> {
  readonly pattern: string;
  readonly path?: string;
  readonly glob?: string;
  readonly type?: string;
  readonly output_mode?: GrepOutputMode;
  readonly '-B'?: number;
  readonly '-A'?: number;
  readonly '-C'?: number;
  readonly before_context?: number;
  readonly after_context?: number;
  readonly context?: number;
  readonly '-n'?: boolean;
  readonly line_numbers?: boolean;
  readonly '-i'?: boolean;
  readonly case_insensitive?: boolean;
  readonly head_limit?: number;
  readonly offset?: number;
  /** Backwards-compatible aliases */
  readonly max_matches?: number;
  readonly maxMatches?: number;
  readonly caseSensitive?: boolean;
}

export const grepToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      minLength: 1,
      description: 'Regular expression pattern to search for.',
    },
    path: {
      type: 'string',
      description: 'Optional directory relative to cwd to search within (default: ".").',
    },
    glob: {
      type: 'string',
      description: 'Optional glob filter restricting which files are searched (e.g., "**/*.ts").',
    },
    type: {
      type: 'string',
      description: 'Optional file type filter (e.g., "ts", "js", "py", "json", "md").',
    },
    output_mode: {
      type: 'string',
      enum: ['content', 'files_with_matches', 'count'],
      description: 'Output mode: "files_with_matches" (default), "content", or "count".',
    },
    '-B': {
      type: 'integer',
      minimum: 0,
      description: 'Number of context lines to show before each match (content mode).',
    },
    '-A': {
      type: 'integer',
      minimum: 0,
      description: 'Number of context lines to show after each match (content mode).',
    },
    '-C': {
      type: 'integer',
      minimum: 0,
      description: 'Number of context lines to show before and after each match (content mode).',
    },
    before_context: {
      type: 'integer',
      minimum: 0,
      description: 'Alias for "-B".',
    },
    after_context: {
      type: 'integer',
      minimum: 0,
      description: 'Alias for "-A".',
    },
    context: {
      type: 'integer',
      minimum: 0,
      description: 'Alias for "-C".',
    },
    '-n': {
      type: 'boolean',
      description: 'Show line numbers in content mode (default: true).',
    },
    line_numbers: {
      type: 'boolean',
      description: 'Alias for "-n".',
    },
    '-i': {
      type: 'boolean',
      description: 'Perform case-insensitive matching (default: false).',
    },
    case_insensitive: {
      type: 'boolean',
      description: 'Alias for "-i".',
    },
    head_limit: {
      type: 'integer',
      minimum: 0,
      description: 'Maximum number of output entries/lines to return (default: 100; 0 = unlimited).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      description: 'Skip the first N output entries/lines before applying head_limit (default: 0).',
    },
    max_matches: {
      type: 'integer',
      minimum: 0,
      description: 'Backwards-compatible alias for head_limit.',
    },
    maxMatches: {
      type: 'integer',
      minimum: 0,
      description: 'Backwards-compatible alias for head_limit.',
    },
    caseSensitive: {
      type: 'boolean',
      description: 'Backwards-compatible inverted alias for case_insensitive.',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};
