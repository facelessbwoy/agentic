/**
 * Provider-agnostic message, content block, tool call, and tool result contracts.
 *
 * Designed to normalize Anthropic, Google Gemini, and OpenAI-compatible
 * message formats into a single canonical representation.
 */

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface TextBlock {
  readonly type: 'text';
  readonly text: string;
  /** Optional opaque provider signature required by some APIs on replay. */
  readonly signature?: string;
}

export interface ThinkingBlock {
  readonly type: 'thinking';
  readonly thinking: string;
  /** Optional opaque provider signature required by some APIs on replay. */
  readonly signature?: string;
}

export interface ToolUseBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  /** Optional opaque provider signature required by some APIs on replay. */
  readonly signature?: string;
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface ImageContentBlock {
  readonly type: 'image';
  readonly mimeType: ImageMediaType;
  readonly data: string;
  readonly label?: string;
  readonly path?: string;
}

export interface DocumentContentBlock {
  readonly type: 'document';
  readonly mimeType: 'application/pdf';
  readonly data: string;
  readonly filename?: string;
  readonly pageCount?: number;
  readonly path?: string;
}

export interface MediaContentBlock {
  readonly type: 'media';
  readonly mediaKind: 'audio' | 'video';
  readonly mimeType: string;
  readonly data: string;
  readonly filename?: string;
  readonly ptt?: boolean;
  readonly label?: string;
  readonly path?: string;
  /** True for view-once or ephemeral media that must never be persisted to disk or checkpoints. */
  readonly ephemeral?: boolean;
}

export interface ToolResultBlock {
  readonly type: 'tool_result';
  readonly toolUseId: string;
  readonly name?: string;
  readonly content: string | readonly TextBlock[];
  readonly isError?: boolean;
  readonly images?: readonly ImageContentBlock[];
  readonly documents?: readonly DocumentContentBlock[];
}

export type ContentBlock =
  | TextBlock
  | ThinkingBlock
  | ImageContentBlock
  | DocumentContentBlock
  | MediaContentBlock
  | ToolUseBlock
  | ToolResultBlock;

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface ToolResult {
  readonly toolUseId: string;
  readonly name?: string;
  readonly content: string;
  readonly isError: boolean;
  readonly images?: readonly ImageContentBlock[];
  readonly documents?: readonly DocumentContentBlock[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface Message {
  readonly id?: string;
  readonly role: MessageRole;
  readonly content: readonly ContentBlock[];
  readonly name?: string;
  readonly timestamp?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function createTextMessage(
  role: MessageRole,
  text: string,
  options?: {
    id?: string;
    name?: string;
    timestamp?: number;
    metadata?: Readonly<Record<string, unknown>>;
  },
): Message {
  return {
    role,
    content: [{ type: 'text', text }],
    ...options,
  };
}

export function extractTextContent(message: Message): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

export function extractToolCalls(message: Message): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const block of message.content) {
    if (block.type === 'tool_use') {
      calls.push({
        id: block.id,
        name: block.name,
        input: block.input,
      });
    }
  }
  return calls;
}
