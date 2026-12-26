/**
 * Dynamic WhatsApp Chat Styles Loader & Selector Tool.
 *
 * Keeps system prompt context lean by exposing ONLY a 1-line-per-style index
 * in the prompt. Full style guides (`chatStyles/<style>.md`) are loaded
 * lazily from disk ONLY when the model chooses to activate or switch style via
 * `whatsapp_select_chat_style` as the user's tone or task category shifts.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';

export const WHATSAPP_SELECT_CHAT_STYLE_TOOL = 'whatsapp_select_chat_style';

export const WHATSAPP_CHAT_STYLE_IDS = [
  'professional',
  'friendly',
  'tutor',
  'advisor',
  'buddy',
  'manager',
  'peers',
] as const;

export type WhatsappChatStyleId = (typeof WHATSAPP_CHAT_STYLE_IDS)[number];

export interface WhatsappChatStyleMeta {
  readonly id: WhatsappChatStyleId;
  readonly summary: string;
}

export const WHATSAPP_CHAT_STYLE_CATALOG: readonly WhatsappChatStyleMeta[] = [
  { id: 'professional', summary: 'Formal work, clients, proposals, polished business writing.' },
  { id: 'friendly', summary: 'Warm everyday chats, casual questions, polite check-ins.' },
  { id: 'tutor', summary: 'Studying, homework, explaining concepts step-by-step on demand.' },
  { id: 'advisor', summary: 'Decisions, trade-offs, strategy, candid recommendations.' },
  { id: 'buddy', summary: 'Relaxed banter, close friends, jokes, venting, informal texting.' },
  { id: 'manager', summary: 'Project tracking, priorities, deadlines, owners, blockers.' },
  { id: 'peers', summary: 'Side-by-side collaboration with teammates, engineers, classmates.' },
] as const;

const STYLES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chatStyles');
const styleFileCache = new Map<WhatsappChatStyleId, string>();

export function isWhatsappChatStyleId(raw: string): raw is WhatsappChatStyleId {
  return (WHATSAPP_CHAT_STYLE_IDS as readonly string[]).includes(raw);
}

/**
 * Lazily reads and caches a single style guide markdown file from `chatStyles/`.
 * Throws if an invalid style name is requested (prevents path traversal).
 */
export async function loadWhatsappChatStyleGuide(styleId: WhatsappChatStyleId): Promise<string> {
  const cached = styleFileCache.get(styleId);
  if (cached !== undefined) return cached;
  if (!isWhatsappChatStyleId(styleId)) {
    throw new Error(`Unknown WhatsApp chat style "${String(styleId)}".`);
  }
  const filePath = path.join(STYLES_DIR, `${styleId}.md`);
  const content = (await fs.readFile(filePath, 'utf8')).trim();
  styleFileCache.set(styleId, content);
  return content;
}

/**
 * Builds the ultra-compact directory section placed in the cacheable WhatsApp
 * prompt prefix (no full style guides are ever dumped into context).
 */
export function buildWhatsappChatStyleIndexPrompt(activeStyle?: WhatsappChatStyleId): string {
  const lines = [
    '## Dynamic Chat Styles (On Demand)',
    'Match the user\'s tone and task. Call `whatsapp_select_chat_style({ style })` ONLY when adopting or shifting style:',
    ...WHATSAPP_CHAT_STYLE_CATALOG.map((s) => `- \`${s.id}\`: ${s.summary}`),
    ...(activeStyle
      ? [`Active style: \`${activeStyle}\` (switch anytime if tone shifts).`]
      : ['Skip the tool for trivial greetings/quick facts.']),
  ];
  return lines.join('\n');
}

export interface CreateWhatsappChatStyleToolParams {
  readonly sessionId: string;
  readonly getActiveStyle?: (sessionId: string) => WhatsappChatStyleId | undefined;
  readonly setActiveStyle?: (sessionId: string, style: WhatsappChatStyleId) => void;
}

export function createWhatsappChatStyleTool(
  params: CreateWhatsappChatStyleToolParams,
): AgentTool<{ style: WhatsappChatStyleId; reason?: string }, unknown> {
  return {
    name: WHATSAPP_SELECT_CHAT_STYLE_TOOL,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    description:
      'Dynamically load and activate one WhatsApp communication style guide (`professional`, `friendly`, `tutor`, `advisor`, `buddy`, `manager`, `peers`) matching the user\'s current tone or task. Use this when switching tone or responding in a specific category so you get its exact texting rhythm and examples without bloating context with unused styles.',
    inputSchema: {
      type: 'object',
      properties: {
        style: {
          type: 'string',
          enum: [...WHATSAPP_CHAT_STYLE_IDS],
          description: 'Communication style to load and activate for this chat.',
        },
        reason: {
          type: 'string',
          description: 'Optional short note on why this style fits the user right now.',
        },
      },
      required: ['style'],
      additionalProperties: false,
    },
    async execute(input): Promise<ToolExecutionResult> {
      const requested = String(input.style ?? '').trim().toLowerCase();
      if (!isWhatsappChatStyleId(requested)) {
        return {
          content: `Invalid chat style "${requested}". Choose one of: ${WHATSAPP_CHAT_STYLE_IDS.join(', ')}.`,
          isError: true,
        };
      }
      const prev = params.getActiveStyle?.(params.sessionId);
      const guide = await loadWhatsappChatStyleGuide(requested);
      params.setActiveStyle?.(params.sessionId, requested);
      return {
        content: [
          prev && prev !== requested
            ? `Switched WhatsApp chat style from "${prev}" to "${requested}". Follow the voice & conciseness guide below (mirror the user's vibe without announcing the style switch):`
            : `Activated WhatsApp chat style "${requested}". Follow the voice & conciseness guide below (mirror the user's vibe without announcing the style switch):`,
          '',
          guide,
        ].join('\n'),
        data: { style: requested, previousStyle: prev },
      };
    },
  };
}
