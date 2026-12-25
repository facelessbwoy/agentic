/**
 * Tool contracts and pluggable execution environment abstraction.
 *
 * Tools depend only on `ExecutionEnvironment` inside `ToolContext`, allowing
 * identical tool definitions to run locally, in-memory during tests, or inside
 * a remote sandbox (e.g., E2B) without code changes.
 */

import type { ProviderRegistry } from '../providers/index.js';
import type { DocumentContentBlock, ImageContentBlock } from './messages.js';

export type JsonSchemaType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null';

export interface JsonSchemaProperty {
  readonly type?: JsonSchemaType | readonly JsonSchemaType[];
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly default?: unknown;
  readonly items?: JsonSchemaProperty;
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaProperty;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface JsonSchemaObject {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaProperty;
  readonly description?: string;
}

export interface CommandExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CommandExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export interface FileEntry {
  readonly path: string;
  readonly name: string;
  readonly isDirectory: boolean;
  readonly sizeBytes?: number;
}

export interface FileStatResult {
  readonly exists: boolean;
  readonly mtimeMs: number;
  readonly size: number;
  readonly isDirectory: boolean;
}

export interface ReadFileStateEntry {
  readonly readAt: number;
  readonly mtimeMs?: number;
  readonly isPartial: boolean;
}

export type ReadFileStateMap = Map<string, ReadFileStateEntry>;

export interface ExecutionEnvironment {
  readonly cwd: string;
  execCommand(
    command: string,
    options?: CommandExecOptions,
  ): Promise<CommandExecResult>;
  readFile(path: string, encoding?: 'utf8' | 'base64'): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  /** Optional raw binary writer for staged uploads, rasterized PDF pages, and zip extraction. */
  writeBinaryFile?(path: string, data: Uint8Array): Promise<void>;
  /** Optional file deletion hook used by upload cleanup routes. */
  deleteFile?(path: string): Promise<void>;
  listFiles(dirPath: string, recursive?: boolean): Promise<FileEntry[]>;
  /** Optional metadata query used for read-before-edit guards, stale-mtime checks, and mtime sorting. */
  statFile?(filePath: string): Promise<FileStatResult>;
}

export interface ToolContext {
  readonly sessionId: string;
  readonly toolUseId: string;
  readonly env: ExecutionEnvironment;
  /** Optional external execution environment for runtime state and spilled outputs. */
  readonly stateEnv?: ExecutionEnvironment;
  /** Optional per-session file read/mtime tracking map (isolated per loop / sub-agent). */
  readonly readFileState?: ReadFileStateMap;
  /** Exact `providerId/modelId` currently active in the parent or sub-agent turn. */
  readonly activeModelTarget?: string;
  /** Optional provider registry enabling tool-less extraction/synthesis calls on the active model. */
  readonly providerRegistry?: ProviderRegistry;
  /** Injectable clock (ms since epoch) for deterministic date formatting and TTL cache tests. */
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Optional progress callback for long-running tools. */
  readonly onProgress?: (message: string, fraction?: number) => void;
  /** Optional nested event emitter used by orchestration tools (e.g. spawn_agent). */
  readonly emitEvent?: (event: unknown) => void;
}

export interface ToolExecutionResult<TOutput = unknown> {
  /** Serialized output returned to the LLM inside a tool_result block. */
  readonly content: string;
  readonly isError?: boolean;
  /** Optional rendered or loaded image blocks associated with this tool result. */
  readonly images?: readonly ImageContentBlock[];
  /** Optional native PDF document blocks associated with this tool result. */
  readonly documents?: readonly DocumentContentBlock[];
  /** Optional structured payload for programmatic consumers and hooks. */
  readonly data?: TOutput;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Serializable tool descriptor sent to LLM providers (without `execute`).
 */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly isReadOnly: boolean;
}

/**
 * Full executable tool contract used by the agent loop dispatcher.
 *
 * `isReadOnly` drives parallel vs. serial batching: consecutive read-only
 * tools may run concurrently, whereas mutating tools act as serial barriers.
 */
export interface AgentTool<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> extends Omit<ToolDefinition, 'description'> {
  /** Static description or dynamic evaluator invoked on every turn inside `ToolRegistry.listSchemas()`. */
  readonly description: string | (() => string);
  /**
   * Optional fine-grained concurrency predicate. When omitted, the dispatcher
   * may fall back to `isReadOnly`.
   */
  isConcurrencySafe?(input: TInput): boolean;
  execute(
    input: TInput,
    context: ToolContext,
  ): Promise<ToolExecutionResult<TOutput>>;
}

export function resolveToolDescription(
  tool: Pick<AgentTool<Record<string, unknown>, unknown>, 'description'>,
): string {
  return typeof tool.description === 'function' ? tool.description() : tool.description;
}

export function toToolDefinition(tool: AgentTool<Record<string, unknown>, unknown>): ToolDefinition {
  return {
    name: tool.name,
    description: resolveToolDescription(tool),
    inputSchema: tool.inputSchema,
    isReadOnly: tool.isReadOnly,
  };
}
