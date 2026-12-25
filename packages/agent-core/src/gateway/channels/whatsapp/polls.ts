/**
 * WhatsApp Poll Creation Block Parser, Inbound Poll Extraction, and Vote
 * Decryption/Aggregation Store.
 */

import { createHash } from 'node:crypto';
import { decryptPollVote, type proto } from '@whiskeysockets/baileys';
import type { InboundPollSummary } from '../../types.js';

export interface ParsedOutboundPoll {
  readonly question: string;
  readonly options: readonly string[];
  readonly multiple: boolean;
}

export interface ParsedOutboundPollExtraction {
  readonly cleanText: string;
  readonly polls: readonly ParsedOutboundPoll[];
}

const POLL_BLOCK_REGEX = /\[\[POLL\]\]([\s\S]*?)\[\[\/POLL\]\]/gi;

/**
 * Parses `[[POLL]]...[[/POLL]]` directives emitted by the LLM and returns the
 * remaining conversational text alongside validated poll definitions (2–12 options).
 */
export function extractOutboundPollsFromText(input: string): ParsedOutboundPollExtraction {
  const polls: ParsedOutboundPoll[] = [];
  const cleanText = input
    .replace(POLL_BLOCK_REGEX, (fullMatch, body: string) => {
      const lines = body
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      let question = '';
      let multiple = false;
      const options: string[] = [];
      const seenOpts = new Set<string>();

      for (const line of lines) {
        const qMatch = line.match(/^question\s*:\s*(.+)$/i);
        if (qMatch) {
          question = qMatch[1]!.trim();
          continue;
        }
        const mMatch = line.match(/^(?:multiple|multi|allow\s*multiple)\s*:\s*(.+)$/i);
        if (mMatch) {
          multiple = /^(?:true|yes|1|on)$/i.test(mMatch[1]!.trim());
          continue;
        }
        const sMatch = line.match(/^selectable(?:\s*count)?\s*:\s*(\d+)$/i);
        if (sMatch) {
          multiple = Number(sMatch[1]) !== 1;
          continue;
        }
        const optMatch = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
        if (optMatch) {
          const opt = optMatch[1]!.trim();
          const norm = opt.toLowerCase();
          if (opt && !seenOpts.has(norm)) {
            seenOpts.add(norm);
            options.push(opt.slice(0, 100));
          }
          continue;
        }
        if (!question) {
          question = line;
        }
      }

      if (!question || options.length < 2) {
        return fullMatch;
      }

      polls.push({
        question: question.slice(0, 255),
        options: options.slice(0, 12),
        multiple,
      });
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanText, polls };
}

interface TrackedPollRecord {
  readonly pollId: string;
  readonly chatId: string;
  readonly creatorJid: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly hashToOption: Map<string, string>;
  readonly selectableCount: number;
  readonly messageSecret?: Uint8Array;
  readonly createdAt: number;
  readonly votesByVoter: Map<string, { readonly voterLabel: string; readonly selected: readonly string[] }>;
}

function hashOptionNameBase64(optionName: string): string {
  return createHash('sha256').update(Buffer.from(optionName, 'utf8')).digest('base64');
}

export interface DecryptedVoteRecord {
  readonly pollQuestion: string;
  readonly voterLabel: string;
  readonly selectedOptions: readonly string[];
}

export class WhatsappPollStore {
  private readonly pollsById = new Map<string, TrackedPollRecord>();
  private readonly pollIdsByChat = new Map<string, string[]>();
  private readonly maxPolls = 200;

  public recordPollCreation(params: {
    readonly pollId?: string | null;
    readonly chatId: string;
    readonly creatorJid: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly selectableCount?: number;
    readonly messageSecret?: Uint8Array | null;
    readonly now?: number;
  }): void {
    const id = params.pollId?.trim();
    const question = params.question.trim();
    if (!id || !question || params.options.length === 0) return;

    const hashToOption = new Map<string, string>();
    const cleanOptions: string[] = [];
    for (const opt of params.options) {
      const cleaned = opt.trim();
      if (!cleaned) continue;
      cleanOptions.push(cleaned);
      hashToOption.set(hashOptionNameBase64(cleaned), cleaned);
    }
    if (cleanOptions.length === 0) return;

    const existing = this.pollsById.get(id);
    const record: TrackedPollRecord = {
      pollId: id,
      chatId: params.chatId,
      creatorJid: params.creatorJid,
      question,
      options: cleanOptions,
      hashToOption,
      selectableCount: params.selectableCount ?? 0,
      messageSecret: params.messageSecret ?? existing?.messageSecret,
      createdAt: existing?.createdAt ?? (params.now ?? Date.now()),
      votesByVoter: existing?.votesByVoter ?? new Map(),
    };
    this.pollsById.set(id, record);

    const list = this.pollIdsByChat.get(params.chatId) ?? [];
    if (!list.includes(id)) {
      list.push(id);
      if (list.length > 20) list.shift();
      this.pollIdsByChat.set(params.chatId, list);
    }

    while (this.pollsById.size > this.maxPolls) {
      const oldestKey = this.pollsById.keys().next().value;
      if (!oldestKey) break;
      this.pollsById.delete(oldestKey);
    }
  }

  public recordPollVoteUpdate(params: {
    readonly pollUpdate: proto.Message.IPollUpdateMessage;
    readonly voterJid: string;
    readonly voterLabel: string;
    readonly voterJidCandidates?: readonly string[];
    readonly creatorJidCandidates?: readonly string[];
  }): DecryptedVoteRecord | null {
    const targetId = params.pollUpdate.pollCreationMessageKey?.id?.trim();
    if (!targetId) return null;
    const poll = this.pollsById.get(targetId);
    if (!poll || !poll.messageSecret) return null;

    const encPayload = params.pollUpdate.vote?.encPayload;
    const encIv = params.pollUpdate.vote?.encIv;
    if (!encPayload || !encIv) return null;

    const expandJidCandidates = (rawList: Array<string | null | undefined>): string[] => {
      const out = new Set<string>();
      for (const raw of rawList) {
        const cleaned = raw?.trim();
        if (!cleaned) continue;
        const stripped = cleaned.replace(/:\d+(?=@)/, '');
        out.add(stripped);
        out.add(cleaned);
      }
      return Array.from(out);
    };

    const creators = expandJidCandidates([
      params.pollUpdate.pollCreationMessageKey?.participant,
      poll.creatorJid,
      ...(params.creatorJidCandidates ?? []),
    ]);
    const voters = expandJidCandidates([
      params.voterJid,
      ...(params.voterJidCandidates ?? []),
    ]);

    let decrypted: proto.Message.PollVoteMessage | undefined;
    for (const pollCreatorJid of creators) {
      for (const voterJid of voters) {
        try {
          decrypted = decryptPollVote(
            { encPayload, encIv },
            {
              pollCreatorJid,
              pollMsgId: targetId,
              pollEncKey: poll.messageSecret,
              voterJid,
            },
          );
          break;
        } catch {
          // Try next PN/LID JID candidate pair.
        }
      }
      if (decrypted) break;
    }

    if (!decrypted) {
      return null;
    }

    const selected: string[] = [];
    for (const optBytes of decrypted.selectedOptions ?? []) {
      const hash = Buffer.from(optBytes).toString('base64');
      const label = poll.hashToOption.get(hash);
      if (label) selected.push(label);
    }
    const voterKey = params.voterJid.split('@')[0]?.split(':')[0] || params.voterJid;
    poll.votesByVoter.set(voterKey, {
      voterLabel: params.voterLabel,
      selected,
    });
    return {
      pollQuestion: poll.question,
      voterLabel: params.voterLabel,
      selectedOptions: selected,
    };
  }

  public listActivePolls(chatId: string): InboundPollSummary[] {
    const ids = this.pollIdsByChat.get(chatId) ?? [];
    const summaries: InboundPollSummary[] = [];
    for (let i = ids.length - 1; i >= 0; i--) {
      const poll = this.pollsById.get(ids[i]!);
      if (!poll) continue;
      const optionVotes = new Map<string, string[]>();
      for (const opt of poll.options) {
        optionVotes.set(opt, []);
      }
      let totalVotes = 0;
      for (const vote of poll.votesByVoter.values()) {
        if (vote.selected.length > 0) totalVotes++;
        for (const chosen of vote.selected) {
          const voters = optionVotes.get(chosen);
          if (voters) voters.push(vote.voterLabel);
        }
      }
      summaries.push({
        question: poll.question,
        totalVotes,
        options: poll.options.map((name) => {
          const voters = optionVotes.get(name) ?? [];
          return { name, votes: voters.length, voters };
        }),
      });
    }
    return summaries;
  }
}
