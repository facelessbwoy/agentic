/**
 * OpenClaw-inspired WhatsApp status reactions & rolling editable progress drafts.
 *
 * - Status reactions (`off` | `ack` | `status`) are debounced so instant replies
 *   never flicker, preserve `messageKey.participant` so WhatsApp group reactions
 *   are not silently dropped, and serialize updates to avoid out-of-order emojis.
 * - Progress drafts send ONE editable status message on slower foreground turns,
 *   throttle `{ text, edit: draftKey }` updates, and replace it in place with
 *   the final single-chunk text reply (or clean up if attachments/multi-chunk).
 */

import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { StatusReactionMode } from '../../types.js';

export const DEFAULT_STATUS_REACTION_DELAY_MS = 800;
export const DEFAULT_PROGRESS_DRAFT_DELAY_MS = 4_000;
export const DEFAULT_PROGRESS_DRAFT_MIN_EDIT_MS = 2_000;

export function formatToolProgressLabel(toolName: string): string {
  const name = toolName.trim().toLowerCase();
  if (name === 'web_search') return 'Searching the web';
  if (name === 'web_fetch') return 'Reading web page';
  if (name === 'read') return 'Reading file';
  if (name === 'write' || name === 'edit') return 'Updating file';
  if (name === 'bash') return 'Running command';
  if (name === 'grep' || name === 'glob' || name === 'ls') return 'Searching files';
  if (name === 'start_background_task') return 'Starting background task';
  if (name === 'send_file') return 'Preparing file';
  if (name.includes('pdf') || name.includes('ocr')) return 'Scanning document';
  if (name.includes('transcript') || name.includes('group')) return 'Checking chat history';
  if (name.includes('memory')) return 'Checking memory';
  return 'Working on your request';
}

export function formatToolReactionEmoji(toolName: string): string {
  const name = toolName.trim().toLowerCase();
  if (name === 'web_search' || name === 'web_fetch') return '🔎';
  if (name === 'read' || name === 'grep' || name === 'glob' || name === 'ls') return '📄';
  if (name === 'bash' || name === 'write' || name === 'edit') return '🛠️';
  if (name === 'start_background_task') return '🚀';
  return '⚙️';
}

export interface StatusReactionController {
  markWorking(): void;
  markTool(toolName: string): void;
  finish(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void>;
  dispose(): void;
}

export function createWhatsappStatusReactionController(params: {
  readonly mode: StatusReactionMode;
  readonly chatId: string;
  readonly messageKey: WAMessage['key'];
  readonly sendReaction: (chatId: string, emoji: string, key: WAMessage['key']) => Promise<void>;
  readonly delayMs?: number;
}): StatusReactionController {
  const { mode, chatId, messageKey, sendReaction } = params;
  const delayMs = params.delayMs ?? DEFAULT_STATUS_REACTION_DELAY_MS;

  let finished = false;
  let sentAny = false;
  let lastEmoji = '';
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (emoji: string): void => {
    if (emoji === lastEmoji && sentAny) return;
    lastEmoji = emoji;
    queue = queue
      .then(async () => {
        await sendReaction(chatId, emoji, messageKey);
        sentAny = true;
      })
      .catch(() => undefined);
  };

  const clearTimer = (): void => {
    if (startTimer !== undefined) {
      clearTimeout(startTimer);
      startTimer = undefined;
    }
  };

  return {
    markWorking(): void {
      if (finished || mode === 'off' || !messageKey?.id) return;
      if (mode === 'ack') {
        enqueue('👀');
        return;
      }
      if (startTimer !== undefined || sentAny) return;
      startTimer = setTimeout(() => {
        startTimer = undefined;
        if (!finished && !sentAny) {
          enqueue('⏳');
        }
      }, delayMs);
      startTimer.unref?.();
    },

    markTool(toolName: string): void {
      if (finished || mode !== 'status' || !messageKey?.id) return;
      clearTimer();
      enqueue(formatToolReactionEmoji(toolName));
    },

    async finish(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void> {
      if (finished) return;
      finished = true;
      clearTimer();
      if (mode === 'off' || !messageKey?.id) return;

      if (mode === 'ack') {
        if (sentAny) {
          enqueue('');
        }
        await queue;
        return;
      }

      if (!sentAny) {
        // Fast turn finished before debounce elapsed — avoid reaction flicker.
        await queue;
        return;
      }

      const terminalEmoji =
        outcome === 'ok'
          ? '✅'
          : outcome === 'promoted'
            ? '🚀'
            : outcome === 'error'
              ? '⚠️'
              : '';
      enqueue(terminalEmoji);
      await queue;
    },

    dispose(): void {
      finished = true;
      clearTimer();
    },
  };
}

export interface ProgressDraftController {
  start(): void;
  update(label: string): void;
  finalizeWithText(finalText: string): Promise<boolean>;
  clearOrComplete(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void>;
  dispose(): void;
}

export function createWhatsappProgressDraftController(params: {
  readonly enabled: boolean;
  readonly chatId: string;
  readonly sendMessage: WASocket['sendMessage'];
  readonly quotedMessage?: WAMessage;
  readonly delayMs?: number;
  readonly minEditIntervalMs?: number;
  readonly onBotMessageId?: (id: string) => void;
}): ProgressDraftController {
  const { enabled, chatId, sendMessage, quotedMessage, onBotMessageId } = params;
  const delayMs = params.delayMs ?? DEFAULT_PROGRESS_DRAFT_DELAY_MS;
  const minEditIntervalMs = params.minEditIntervalMs ?? DEFAULT_PROGRESS_DRAFT_MIN_EDIT_MS;

  let disposed = false;
  let draftKey: WAMessage['key'] | undefined;
  let currentLabel = 'Working on your request';
  let lastRenderedText = '';
  let lastEditAt = 0;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let editTimer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const clearTimers = (): void => {
    if (startTimer !== undefined) {
      clearTimeout(startTimer);
      startTimer = undefined;
    }
    if (editTimer !== undefined) {
      clearTimeout(editTimer);
      editTimer = undefined;
    }
  };

  const renderDraftText = (label: string): string => `⏳ _${label}..._`;

  const flushSendOrEdit = (text: string, force = false): void => {
    if (!enabled || (disposed && !force)) return;
    if (text === lastRenderedText && !force) return;
    queue = queue
      .then(async () => {
        if (!draftKey) {
          if (disposed && !force) return;
          const sendText = text;
          let sent: WAMessage | undefined;
          if (quotedMessage) {
            try {
              sent = await sendMessage(chatId, { text: sendText }, { quoted: quotedMessage });
            } catch {
              sent = await sendMessage(chatId, { text: sendText });
            }
          } else {
            sent = await sendMessage(chatId, { text: sendText });
          }
          if (sent?.key?.id) {
            draftKey = sent.key;
            onBotMessageId?.(sent.key.id);
          }
          lastRenderedText = sendText;
          lastEditAt = Date.now();
          return;
        }
        await sendMessage(chatId, { text, edit: draftKey });
        lastRenderedText = text;
        lastEditAt = Date.now();
      })
      .catch(() => undefined);
  };

  const scheduleEdit = (): void => {
    if (!enabled || disposed || !draftKey) return;
    const elapsed = Date.now() - lastEditAt;
    if (elapsed >= minEditIntervalMs) {
      flushSendOrEdit(renderDraftText(currentLabel));
      return;
    }
    if (editTimer !== undefined) return;
    editTimer = setTimeout(() => {
      editTimer = undefined;
      if (!disposed && draftKey) {
        flushSendOrEdit(renderDraftText(currentLabel));
      }
    }, Math.max(50, minEditIntervalMs - elapsed));
    editTimer.unref?.();
  };

  return {
    start(): void {
      if (!enabled || disposed || startTimer !== undefined || draftKey) return;
      startTimer = setTimeout(() => {
        startTimer = undefined;
        if (!disposed && !draftKey) {
          flushSendOrEdit(renderDraftText(currentLabel));
        }
      }, delayMs);
      startTimer.unref?.();
    },

    update(label: string): void {
      if (!enabled || disposed) return;
      const clean = label.trim();
      if (!clean) return;
      currentLabel = clean;
      if (draftKey) {
        scheduleEdit();
      }
    },

    async finalizeWithText(finalText: string): Promise<boolean> {
      clearTimers();
      disposed = true;
      await queue;
      if (!draftKey) {
        return false;
      }
      try {
        await sendMessage(chatId, { text: finalText, edit: draftKey });
        lastRenderedText = finalText;
        return true;
      } catch {
        return false;
      }
    },

    async clearOrComplete(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void> {
      clearTimers();
      disposed = true;
      await queue;
      if (!draftKey) return;
      if (outcome === 'cancelled' || outcome === 'ok') {
        try {
          await sendMessage(chatId, { delete: draftKey });
          return;
        } catch {
          // Fall back to short status text if delete isn't supported.
        }
      }
      const fallbackText =
        outcome === 'promoted'
          ? '🚀 _Moved to background — I will keep you posted._'
          : outcome === 'error'
            ? '⚠️ _Hit an error — see details below._'
            : '✅ _Done._';
      try {
        await sendMessage(chatId, { text: fallbackText, edit: draftKey });
      } catch {
        // Best-effort draft cleanup.
      }
    },

    dispose(): void {
      disposed = true;
      clearTimers();
    },
  };
}
