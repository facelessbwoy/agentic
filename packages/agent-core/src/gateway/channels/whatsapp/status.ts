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
import {
  createThinkingVerbRotator,
  DEFAULT_THINKING_ANIMATION_INTERVAL_MS,
  formatThinkingDraftText,
} from './thinkingAnimations.js';

export const DEFAULT_STATUS_REACTION_DELAY_MS = 800;
export const DEFAULT_PROGRESS_DRAFT_DELAY_MS = 4_000;
export const DEFAULT_PROGRESS_DRAFT_MIN_EDIT_MS = 2_000;

export function formatToolProgressLabel(
  toolName: string,
  input?: Readonly<Record<string, unknown>>,
): string {
  const explicitDesc =
    input && typeof input.description === 'string' ? input.description.trim() : '';
  const name = toolName.trim().toLowerCase();
  if (explicitDesc.length > 0 && (name === 'gettime' || name === 'get_time' || explicitDesc.length <= 80)) {
    return explicitDesc.slice(0, 80);
  }
  if (name === 'gettime' || name === 'get_time') return 'Checking the time';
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
  if (name === 'gettime' || name === 'get_time') return '🕒';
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
  markThinking(): void;
  update(label: string): void;
  finalizeWithText(finalText: string): Promise<boolean>;
  confirmFinalReplySent(): void;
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
  readonly thinkingIntervalMs?: number;
  readonly thinkingVerbs?: readonly string[];
  readonly random?: () => number;
  readonly onBotMessageId?: (id: string) => void;
}): ProgressDraftController {
  const { enabled, chatId, sendMessage, quotedMessage, onBotMessageId } = params;
  const delayMs = params.delayMs ?? DEFAULT_PROGRESS_DRAFT_DELAY_MS;
  const minEditIntervalMs = params.minEditIntervalMs ?? DEFAULT_PROGRESS_DRAFT_MIN_EDIT_MS;
  const thinkingIntervalMs = Math.max(
    50,
    params.thinkingIntervalMs ?? DEFAULT_THINKING_ANIMATION_INTERVAL_MS,
  );
  const thinkingRotator = createThinkingVerbRotator({
    verbs: params.thinkingVerbs,
    random: params.random,
  });

  // OpenClaw-style sealed lifecycle state & single in-flight coalescing so two
  // initial sends can never race out and produce duplicate bubbles for one turn.
  let stopped = false;
  let finalized = false;
  let finalReplyConfirmed = false;
  let mode: 'thinking' | 'tool' = 'thinking';
  let draftKey: WAMessage['key'] | undefined;
  let initialSendAttempted = false;
  let currentLabel = thinkingRotator.next();
  let lastRenderedText = '';
  let pendingDraftText: string | undefined;
  let lastEditAt = 0;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let editTimer: ReturnType<typeof setTimeout> | undefined;
  let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;

  const clearThinkingTimer = (): void => {
    if (thinkingTimer !== undefined) {
      clearTimeout(thinkingTimer);
      thinkingTimer = undefined;
    }
  };

  const clearTimers = (): void => {
    if (startTimer !== undefined) {
      clearTimeout(startTimer);
      startTimer = undefined;
    }
    if (editTimer !== undefined) {
      clearTimeout(editTimer);
      editTimer = undefined;
    }
    clearThinkingTimer();
  };

  const renderDraftText = (label: string): string => formatThinkingDraftText(label);

  const scheduleNextThinkingTick = (): void => {
    clearThinkingTimer();
    if (!enabled || stopped || finalized || mode !== 'thinking' || !draftKey) return;
    thinkingTimer = setTimeout(() => {
      thinkingTimer = undefined;
      if (stopped || finalized || mode !== 'thinking' || !draftKey) return;
      currentLabel = thinkingRotator.next();
      scheduleEdit();
      scheduleNextThinkingTick();
    }, thinkingIntervalMs);
    thinkingTimer.unref?.();
  };

  const runPump = (): void => {
    if (inFlight) return;
    inFlight = (async () => {
      try {
        while (pendingDraftText !== undefined) {
          const text = pendingDraftText;
          pendingDraftText = undefined;
          if (!enabled || stopped || finalized) return;
          if (text === lastRenderedText && draftKey) continue;

          if (!draftKey) {
            if (initialSendAttempted) return;
            initialSendAttempted = true;
            let sent: WAMessage | undefined;
            if (quotedMessage) {
              try {
                sent = await sendMessage(chatId, { text }, { quoted: quotedMessage });
              } catch {
                sent = await sendMessage(chatId, { text });
              }
            } else {
              sent = await sendMessage(chatId, { text });
            }
            if (sent?.key?.id) {
              draftKey = sent.key;
              onBotMessageId?.(sent.key.id);
            }
            lastRenderedText = text;
            lastEditAt = Date.now();
            // Start rotating thinking verbs once the single bubble exists and no tool ran yet.
            if (!stopped && !finalized && mode === 'thinking' && draftKey) {
              scheduleNextThinkingTick();
            }
            continue;
          }

          await sendMessage(chatId, { text, edit: draftKey });
          lastRenderedText = text;
          lastEditAt = Date.now();
        }
      } catch {
        // Best-effort draft update — never crash the turn.
      } finally {
        inFlight = undefined;
        if (pendingDraftText !== undefined && !stopped && !finalized) {
          runPump();
        }
      }
    })();
  };

  const flushSendOrEdit = (text: string): void => {
    if (!enabled || stopped || finalized) return;
    if (text === lastRenderedText && draftKey && pendingDraftText === undefined) return;
    pendingDraftText = text;
    runPump();
  };

  const scheduleEdit = (): void => {
    if (!enabled || stopped || finalized) return;
    if (!draftKey) {
      // Initial send is either waiting for delayMs or currently in-flight;
      // remember the latest text so the very next edit picks it up without a second send.
      if (inFlight) {
        pendingDraftText = renderDraftText(currentLabel);
      }
      return;
    }
    const elapsed = Date.now() - lastEditAt;
    if (elapsed >= minEditIntervalMs) {
      flushSendOrEdit(renderDraftText(currentLabel));
      return;
    }
    if (editTimer !== undefined) return;
    editTimer = setTimeout(() => {
      editTimer = undefined;
      if (!stopped && !finalized && draftKey) {
        flushSendOrEdit(renderDraftText(currentLabel));
      }
    }, Math.max(50, minEditIntervalMs - elapsed));
    editTimer.unref?.();
  };

  const waitForInFlight = async (): Promise<void> => {
    while (inFlight) {
      await inFlight.catch(() => undefined);
    }
  };

  return {
    start(): void {
      if (!enabled || stopped || finalized || startTimer !== undefined || draftKey || initialSendAttempted) return;
      startTimer = setTimeout(() => {
        startTimer = undefined;
        if (!stopped && !finalized && !draftKey && !initialSendAttempted) {
          flushSendOrEdit(renderDraftText(currentLabel));
        }
      }, delayMs);
      startTimer.unref?.();
    },

    markThinking(): void {
      if (!enabled || stopped || finalized) return;
      if (mode === 'thinking') return;
      mode = 'thinking';
      currentLabel = thinkingRotator.next();
      if (draftKey) {
        scheduleEdit();
        scheduleNextThinkingTick();
      }
    },

    update(label: string): void {
      if (!enabled || stopped || finalized) return;
      const clean = label.trim();
      if (!clean) return;
      mode = 'tool';
      clearThinkingTimer();
      currentLabel = clean;
      scheduleEdit();
    },

    async finalizeWithText(finalText: string): Promise<boolean> {
      clearTimers();
      stopped = true;
      pendingDraftText = undefined;
      await waitForInFlight();
      if (!draftKey || finalized) {
        return false;
      }
      try {
        await sendMessage(chatId, { text: finalText, edit: draftKey });
        lastRenderedText = finalText;
        finalized = true;
        finalReplyConfirmed = true;
        return true;
      } catch {
        return false;
      }
    },

    confirmFinalReplySent(): void {
      finalReplyConfirmed = true;
    },

    async clearOrComplete(outcome: 'ok' | 'error' | 'promoted' | 'cancelled'): Promise<void> {
      clearTimers();
      stopped = true;
      pendingDraftText = undefined;
      await waitForInFlight();
      if (!draftKey || finalized) return;
      const canDeleteOrphanDraft =
        outcome === 'cancelled' ||
        ((outcome === 'ok' || outcome === 'promoted') && finalReplyConfirmed);
      if (canDeleteOrphanDraft) {
        try {
          await sendMessage(chatId, { delete: draftKey });
          finalized = true;
          return;
        } catch {
          // Fall back to short status text if delete isn't supported.
        }
      }
      // Critical invariant: NEVER delete an unconfirmed draft on `ok` — keep an
      // explicit fallback status in place so the user is never left with a deleted bubble.
      const fallbackText =
        outcome === 'error'
          ? '⚠️ _Something went wrong — please try again shortly._'
          : !finalReplyConfirmed && outcome === 'ok'
            ? '⚠️ _Reply delivery could not be confirmed — please ask again if you did not receive an answer._'
            : '✅ _Done._';
      try {
        await sendMessage(chatId, { text: fallbackText, edit: draftKey });
        finalized = true;
      } catch {
        // Best-effort draft cleanup.
      }
    },

    dispose(): void {
      stopped = true;
      pendingDraftText = undefined;
      clearTimers();
    },
  };
}
