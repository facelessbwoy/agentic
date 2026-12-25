/**
 * Permission-Scoped WhatsApp Group Transcript Retrieval Tools.
 *
 * Gives the agent on-demand read-only access to archived WhatsApp group chat
 * transcripts WITHOUT loading full group histories into DM or channel memory.
 *
 * Strict scope rules enforced inside the tool closure:
 * - 1-to-1 DM: ONLY groups shared in common with that specific contact.
 * - Owner Self-Chat: All participating WhatsApp groups on the linked account.
 * - Group Chat: ONLY the current group chat (never other groups or private DMs).
 */

import type { AgentTool } from '../../../types/tools.js';
import type {
  InboundGroupTranscriptAccess,
  InboundHistoryMessage,
  InboundSharedGroupInfo,
} from '../../types.js';

export const WHATSAPP_LIST_GROUPS_TOOL = 'whatsapp_list_groups';
export const WHATSAPP_READ_GROUP_TRANSCRIPT_TOOL = 'whatsapp_read_group_transcript';

function normalizeGroupMatch(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function resolveAllowedGroup(
  requested: string | undefined,
  allowedGroups: readonly InboundSharedGroupInfo[],
  defaultChatId?: string,
):
  | { readonly group: InboundSharedGroupInfo }
  | { readonly error: string } {
  if (allowedGroups.length === 0) {
    return { error: 'No WhatsApp groups are accessible from this chat.' };
  }

  const trimmed = requested?.trim();
  if (!trimmed) {
    if (defaultChatId) {
      const def = allowedGroups.find((g) => g.chatId === defaultChatId);
      if (def) return { group: def };
    }
    if (allowedGroups.length === 1) {
      return { group: allowedGroups[0]! };
    }
    return {
      error: `Please specify which group to read. Accessible groups: ${allowedGroups.map((g) => `"${g.name}"`).join(', ')}.`,
    };
  }

  const lower = trimmed.toLowerCase();
  // 1. Exact chatId or exact case-insensitive name
  const exact = allowedGroups.find(
    (g) => g.chatId.toLowerCase() === lower || g.name.trim().toLowerCase() === lower,
  );
  if (exact) return { group: exact };

  // 2. Normalized exact match (ignores punctuation like "G.O.A.Ts" vs "GOATs")
  const normQuery = normalizeGroupMatch(trimmed);
  if (normQuery) {
    const compactQuery = normQuery.replace(/\s+/g, '');
    const normExact = allowedGroups.find((g) => {
      const gn = normalizeGroupMatch(g.name);
      return gn === normQuery || gn.replace(/\s+/g, '') === compactQuery;
    });
    if (normExact) return { group: normExact };

    // 3. Unambiguous substring match
    const partialMatches = allowedGroups.filter((g) => {
      const gn = normalizeGroupMatch(g.name);
      return (
        gn.includes(normQuery) ||
        gn.replace(/\s+/g, '').includes(compactQuery) ||
        g.chatId.toLowerCase().includes(lower)
      );
    });
    if (partialMatches.length === 1) {
      return { group: partialMatches[0]! };
    }
    if (partialMatches.length > 1) {
      return {
        error: `Multiple accessible groups matched "${trimmed}": ${partialMatches.map((g) => `"${g.name}"`).join(', ')}. Please be more specific.`,
      };
    }
  }

  return {
    error: `Group "${trimmed}" is not accessible from this chat. Accessible groups: ${allowedGroups.map((g) => `"${g.name}"`).join(', ')}.`,
  };
}

function formatIsoTime(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ');
}

function formatIsoDate(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function formatTranscriptLine(
  msg: InboundHistoryMessage,
  agentName: string,
  isSelfChat: boolean,
): string {
  const ts = formatIsoTime(msg.timestamp);
  const speaker = msg.fromMe
    ? msg.sentByBot === true
      ? `${agentName} (bot)`
      : isSelfChat
        ? 'You (phone)'
        : `Account owner / ${agentName} (sent from phone)`
    : msg.senderName?.trim() || msg.senderId;
  return `[${ts} UTC] ${speaker}: ${msg.text}`;
}

export interface CreateWhatsappGroupTranscriptToolsParams {
  readonly access: InboundGroupTranscriptAccess;
  readonly agentName: string;
  readonly isGroup: boolean;
  readonly isSelfChat: boolean;
  readonly currentChatId: string;
}

export function createWhatsappGroupTranscriptTools(
  params: CreateWhatsappGroupTranscriptToolsParams,
): AgentTool<Record<string, unknown>, unknown>[] {
  const { access, agentName, isGroup, isSelfChat, currentChatId } = params;
  const allowedGroups = access.allowedGroups;
  const groupNamesSummary = allowedGroups.map((g) => g.name).join(', ');

  const listGroupsTool: AgentTool<Record<string, never>, unknown> = {
    name: WHATSAPP_LIST_GROUPS_TOOL,
    isReadOnly: true,
    description: isGroup
      ? `Show transcript archive stats for the current WhatsApp group (${groupNamesSummary}).`
      : isSelfChat
        ? `List all participating WhatsApp groups whose transcripts you can check for the owner (${groupNamesSummary}).`
        : `List the WhatsApp groups shared in common with this contact whose transcripts you can read (${groupNamesSummary}).`,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      if (allowedGroups.length === 0) {
        return { content: 'No accessible WhatsApp groups are available in this chat.' };
      }
      const lines: string[] = [];
      for (const g of allowedGroups) {
        const stats = await access.getGroupStats(g.chatId);
        const range =
          stats.earliestTimestamp && stats.latestTimestamp
            ? ` | archived: ${formatIsoDate(stats.earliestTimestamp)} to ${formatIsoDate(stats.latestTimestamp)}`
            : '';
        lines.push(
          `- ${g.name} (id: ${g.chatId}) — ${stats.messageCount} message${stats.messageCount === 1 ? '' : 's'} total, ${stats.todayCount} today${range}`,
        );
      }
      return {
        content: [`Accessible WhatsApp groups (${allowedGroups.length}):`, ...lines].join('\n'),
        data: { groups: allowedGroups },
      };
    },
  };

  const readTranscriptTool: AgentTool<
    {
      group?: string;
      date?: string;
      from?: string;
      to?: string;
      query?: string;
      sender?: string;
      limit?: number;
    },
    unknown
  > = {
    name: WHATSAPP_READ_GROUP_TRANSCRIPT_TOOL,
    isReadOnly: true,
    description: isGroup
      ? `Read archived messages from THIS WhatsApp group's transcript (${groupNamesSummary}) filtered by date, date range, speaker, or keyword. Use this when members ask what happened earlier or on a specific day.`
      : `Read archived messages from an accessible WhatsApp group transcript (${groupNamesSummary}) filtered by date ("today", "yesterday", or "YYYY-MM-DD"), date range (from/to), speaker, or keyword. Always use this before answering questions about what was discussed in a group.`,
    inputSchema: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          description: isGroup
            ? 'Optional group name or chatId (only this current group is allowed).'
            : `Group name or chatId to read. Accessible: ${groupNamesSummary}.`,
        },
        date: {
          type: 'string',
          description: 'Filter to a single UTC day: "today", "yesterday", or "YYYY-MM-DD".',
        },
        from: {
          type: 'string',
          description: 'Optional start date ("today", "yesterday", "YYYY-MM-DD", or ISO timestamp).',
        },
        to: {
          type: 'string',
          description: 'Optional end date ("today", "yesterday", "YYYY-MM-DD", or ISO timestamp).',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive keyword filter matching message text or sender.',
        },
        sender: {
          type: 'string',
          description: 'Optional filter by sender name or phone digits.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of messages to return (default 80, max 150).',
          minimum: 1,
          maximum: 150,
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const resolved = resolveAllowedGroup(
        input.group,
        allowedGroups,
        isGroup ? currentChatId : undefined,
      );
      if ('error' in resolved) {
        return { content: resolved.error, isError: true };
      }

      const target = resolved.group;
      const result = await access.readTranscript({
        chatId: target.chatId,
        date: input.date,
        from: input.from,
        to: input.to,
        query: input.query,
        sender: input.sender,
        limit: input.limit,
      });

      if (result.messages.length === 0) {
        const availableNote =
          result.earliestTimestamp && result.latestTimestamp
            ? ` Archived messages for this group span ${formatIsoDate(result.earliestTimestamp)} to ${formatIsoDate(result.latestTimestamp)}.`
            : ' No messages have been archived for this group yet.';
        return {
          content: `No messages found in "${target.name}" for ${result.effectiveRangeLabel}.${availableNote}`,
          data: {
            group: target,
            totalMatched: 0,
            truncated: false,
          },
        };
      }

      const headerParts = [
        `Transcript for "${target.name}" (${result.effectiveRangeLabel})`,
        `showing ${result.messages.length} of ${result.totalMatched} matching message${result.totalMatched === 1 ? '' : 's'}`,
      ];
      if (result.truncated) {
        headerParts.push('most recent shown — narrow with date or query for older messages');
      }

      const lines = result.messages.map((m) =>
        formatTranscriptLine(m, agentName, isSelfChat),
      );
      return {
        content: [headerParts.join(' — ') + ':', ...lines].join('\n'),
        data: {
          group: target,
          totalMatched: result.totalMatched,
          truncated: result.truncated,
        },
      };
    },
  };

  return [
    listGroupsTool as unknown as AgentTool<Record<string, unknown>, unknown>,
    readTranscriptTool as unknown as AgentTool<Record<string, unknown>, unknown>,
  ];
}
