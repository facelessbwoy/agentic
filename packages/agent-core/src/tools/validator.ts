/**
 * Zero-dependency JSON Schema validator for tool call inputs.
 *
 * Returns structured error strings instead of throwing so the orchestrator can
 * emit canonical `role: "tool"` messages with `isError: true` and let the LLM
 * self-correct its arguments.
 */

import type { JsonSchemaObject, JsonSchemaProperty } from '../types/tools.js';

export interface ValidationOutcome {
  readonly valid: boolean;
  readonly errors: readonly string[];
  /** Human- and model-readable error summary when `valid` is false. */
  readonly message?: string;
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesSingleType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return Object.is(a, b);
}

function validateValue(
  value: unknown,
  schema: JsonSchemaProperty,
  path: string,
  errors: string[],
): void {
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = allowedTypes.some((t) => matchesSingleType(value, t));
    if (!matches) {
      errors.push(
        `Invalid type at "${path}": expected ${allowedTypes.join(' | ')}, received ${describeType(value)}.`,
      );
      return;
    }
  }

  if (schema.enum !== undefined && !schema.enum.some((candidate) => deepEqual(value, candidate))) {
    const allowed = schema.enum.map((v) => JSON.stringify(v)).join(', ');
    errors.push(
      `Invalid value at "${path}": expected one of [${allowed}], received ${JSON.stringify(value)}.`,
    );
    return;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(
        `String at "${path}" must have length >= ${schema.minLength}, received ${value.length}.`,
      );
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(
        `String at "${path}" must have length <= ${schema.maxLength}, received ${value.length}.`,
      );
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`Number at "${path}" must be >= ${schema.minimum}, received ${value}.`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`Number at "${path}" must be <= ${schema.maximum}, received ${value}.`);
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      validateValue(value[i], schema.items, `${path}[${i}]`, errors);
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;

    if (schema.required !== undefined) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(record, reqKey) || record[reqKey] === undefined) {
          errors.push(`Missing required property "${path}.${reqKey}".`);
        }
      }
    }

    if (schema.properties !== undefined) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
          validateValue(record[key], propSchema, `${path}.${key}`, errors);
        }
      }
    }

    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      for (const [key, propVal] of Object.entries(record)) {
        const declared =
          schema.properties !== undefined &&
          Object.prototype.hasOwnProperty.call(schema.properties, key);
        if (declared || propVal === undefined) {
          continue;
        }
        if (schema.additionalProperties === false) {
          errors.push(`Unexpected property "${path}.${key}".`);
        } else {
          validateValue(propVal, schema.additionalProperties, `${path}.${key}`, errors);
        }
      }
    }
  }
}

export function validateToolInput(
  toolName: string,
  input: unknown,
  schema: JsonSchemaObject,
): ValidationOutcome {
  const errors: string[] = [];

  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    const message = `Invalid arguments for tool "${toolName}": expected a JSON object, received ${describeType(input)}.`;
    return { valid: false, errors: [message], message };
  }

  const record = input as Record<string, unknown>;

  if (schema.required !== undefined) {
    for (const reqKey of schema.required) {
      if (!Object.prototype.hasOwnProperty.call(record, reqKey) || record[reqKey] === undefined) {
        errors.push(`Missing required property "${reqKey}".`);
      }
    }
  }

  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      validateValue(record[key], propSchema, key, errors);
    }
  }

  if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
    for (const [key, propVal] of Object.entries(record)) {
      const declared = Object.prototype.hasOwnProperty.call(schema.properties, key);
      if (declared || propVal === undefined) {
        continue;
      }
      if (schema.additionalProperties === false) {
        errors.push(`Unexpected property "${key}".`);
      } else {
        validateValue(propVal, schema.additionalProperties, key, errors);
      }
    }
  }

  if (errors.length === 0) {
    return { valid: true, errors: [] };
  }

  return {
    valid: false,
    errors,
    message: `Invalid arguments for tool "${toolName}":\n- ${errors.join('\n- ')}`,
  };
}
