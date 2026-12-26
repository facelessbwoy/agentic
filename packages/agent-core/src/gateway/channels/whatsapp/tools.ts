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
  InboundForwardAccess,
  InboundForwardTarget,
  InboundGroupTranscriptAccess,
  InboundHistoryMessage,
  InboundSharedGroupInfo,
} from '../../types.js';

export const WHATSAPP_LIST_GROUPS_TOOL = 'whatsapp_list_groups';
export const WHATSAPP_READ_GROUP_TRANSCRIPT_TOOL = 'whatsapp_read_group_transcript';
export const WHATSAPP_FORWARD_MESSAGE_TOOL = 'whatsapp_forward_message';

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

function resolveForwardTarget(
  requested: string,
  allowedTargets: readonly InboundForwardTarget[],
): { readonly target: InboundForwardTarget } | { readonly error: string } {
  const trimmed = requested.trim();
  if (!trimmed) {
    return {
      error: `Please specify a target chat. Authorized targets: ${allowedTargets.map((t) => `"${t.label}" (${t.chatId})`).join(', ')}.`,
    };
  }
  const lower = trimmed.toLowerCase();
  const digits = trimmed.replace(/\D+/g, '');
  const exact = allowedTargets.find(
    (t) =>
      t.chatId.toLowerCase() === lower ||
      t.label.trim().toLowerCase() === lower ||
      (digits.length >= 7 && t.chatId.replace(/\D+/g, '') === digits),
  );
  if (exact) return { target: exact };

  const normQuery = normalizeGroupMatch(trimmed);
  if (normQuery) {
    const partials = allowedTargets.filter((t) => {
      const nl = normalizeGroupMatch(t.label);
      return nl.includes(normQuery) || t.chatId.toLowerCase().includes(lower);
    });
    if (partials.length === 1) return { target: partials[0]! };
    if (partials.length > 1) {
      return {
        error: `Multiple authorized targets matched "${trimmed}": ${partials.map((t) => `"${t.label}"`).join(', ')}. Be more specific.`,
      };
    }
  }
  return {
    error: `Target "${trimmed}" is not authorized for forwarding from this chat. Authorized targets: ${allowedTargets.map((t) => `"${t.label}"`).join(', ')}.`,
  };
}

export interface CreateWhatsappForwardToolParams {
  readonly access: InboundForwardAccess;
  readonly currentMessageId?: string;
  readonly quotedMessageId?: string;
}

export function createWhatsappForwardTool(
  params: CreateWhatsappForwardToolParams,
): AgentTool<
  {
    target_chat: string;
    message_id?: string;
  },
  unknown
> {
  const { access, currentMessageId, quotedMessageId } = params;
  const targetSummary = access.allowedTargets.map((t) => `"${t.label}"`).join(', ');
  return {
    name: WHATSAPP_FORWARD_MESSAGE_TOOL,
    isReadOnly: false,
    description:
      `Forward a WhatsApp message natively (preserving media/captions and the "Forwarded" header). ` +
      `Defaults to the quoted message (if replying to one) or the current inbound message. ` +
      `View-once messages are blocked for privacy. Authorized target chats: ${targetSummary}.`,
    inputSchema: {
      type: 'object',
      properties: {
        target_chat: {
          type: 'string',
          description: `Authorized destination chat name, phone/JID, or "current". Allowed: ${targetSummary}.`,
        },
        message_id: {
          type: 'string',
          description: 'Optional specific recent message ID to forward (defaults to quoted or current message).',
        },
      },
      required: ['target_chat'],
      additionalProperties: false,
    },
    async execute(input) {
      const requestedTarget = String(input.target_chat ?? '').trim();
      const targetCandidate =
        requestedTarget.toLowerCase() === 'current' || requestedTarget.toLowerCase() === 'here'
          ? access.allowedTargets[0]
          : undefined;
      const resolved = targetCandidate
        ? { target: targetCandidate }
        : resolveForwardTarget(requestedTarget, access.allowedTargets);
      if ('error' in resolved) {
        return { content: resolved.error, isError: true };
      }
      const sourceMessageId =
        input.message_id?.trim() || quotedMessageId?.trim() || currentMessageId?.trim();
      const res = await access.forwardMessage({
        targetChatId: resolved.target.chatId,
        sourceMessageId,
        force: true,
      });
      if (!res.ok) {
        return {
          content: res.error || 'Failed to forward the WhatsApp message.',
          isError: true,
        };
      }
      return {
        content: `Forwarded message to "${resolved.target.label}".`,
        data: {
          ok: true,
          targetChatId: resolved.target.chatId,
          targetLabel: resolved.target.label,
          forwardedMessageId: res.forwardedMessageId,
        },
      };
    },
  };
}

