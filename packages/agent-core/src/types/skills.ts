/**
 * Extension contracts for markdown-defined skills, plugins/MCP endpoints,
 * and typed agent lifecycle hooks.
 */

import type { Message, ToolCall, ToolResult } from './messages.js';
import type { ReasoningEffort } from './providers.js';
import type { AgentTool } from './tools.js';

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly triggers?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly arguments?: readonly string[];
  readonly model?: string;
  readonly tags?: readonly string[];
  readonly version?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SkillDefinition {
  readonly id: string;
  /** Slash-command or semantic trigger name (e.g., "review-pr"). */
  readonly trigger: string;
  readonly frontmatter: SkillFrontmatter;
  /** Markdown prompt template body after frontmatter stripping. */
  readonly promptTemplate: string;
  /** Optional origin path or URI for debugging and reload support. */
  readonly source?: string;
  /** Optional base directory containing `SKILL.md` and companion resources/scripts. */
  readonly baseDir?: string;
}

export type McpTransportType = 'stdio' | 'sse' | 'streamable-http' | 'in-process';

export interface McpServerConfig {
  readonly name: string;
  readonly transport: McpTransportType;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly disabled?: boolean;
}

export interface PluginAgentDescriptor {
  readonly agentType: string;
  readonly whenToUse: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxTurns?: number;
  readonly skills?: readonly string[];
  readonly systemPrompt: string;
}

export interface PluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly tools?: readonly AgentTool[];
  readonly skills?: readonly SkillDefinition[];
  readonly agents?: readonly PluginAgentDescriptor[];
  readonly mcpServers?: readonly McpServerConfig[];
  readonly hooks?: readonly HookRegistration[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type HookEvent =
  | 'pre_tool_use'
  | 'post_tool_use'
  | 'pre_compact'
  | 'session_end';

export type HookDecision = 'allow' | 'deny' | 'modify';

export interface PreToolUsePayload {
  readonly toolCall: ToolCall;
  readonly toolIsReadOnly: boolean;
}

export interface PostToolUsePayload {
  readonly toolCall: ToolCall;
  readonly toolResult: ToolResult;
  readonly durationMs: number;
}

export interface PreCompactPayload {
  readonly messages: readonly Message[];
  readonly estimatedTokens: number;
  readonly thresholdTokens: number;
}

export interface SessionEndPayload {
  readonly sessionId: string;
  readonly turnCount: number;
  readonly reason: 'completed' | 'aborted' | 'error' | 'max_turns';
}

export interface HookPayloadMap {
  readonly pre_tool_use: PreToolUsePayload;
  readonly post_tool_use: PostToolUsePayload;
  readonly pre_compact: PreCompactPayload;
  readonly session_end: SessionEndPayload;
}

export interface HookContext<E extends HookEvent = HookEvent> {
  readonly event: E;
  readonly sessionId: string;
  readonly payload: HookPayloadMap[E];
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HookResult {
  readonly decision?: HookDecision;
  readonly reason?: string;
  /** Optional replacement payload (e.g., sanitized tool input on `pre_tool_use` `modify`). */
  readonly updatedInput?: Record<string, unknown>;
  /** Optional replacement output text on `post_tool_use` `modify` (e.g., redaction). */
  readonly updatedContent?: string;
  /** Optional override for `isError` on `post_tool_use` `modify`. */
  readonly updatedIsError?: boolean;
  /** Optional extra or replacement metadata on `post_tool_use` `modify`. */
  readonly updatedMetadata?: Readonly<Record<string, unknown>>;
  /** Optional extra system/context note injected by the hook. */
  readonly additionalContext?: string;
}

export type HookHandler<E extends HookEvent = HookEvent> = (
  context: HookContext<E>,
) => Promise<HookResult | void> | HookResult | void;

export interface HookRegistration<E extends HookEvent = HookEvent> {
  readonly id: string;
  readonly event: E;
  /** Optional tool-name matcher (used for tool lifecycle hooks). */
  readonly toolNameMatcher?: string;
  readonly handler: HookHandler<E>;
}
