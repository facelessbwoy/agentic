import { useState } from 'react';
import { Check, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { updatePairingAction } from '../../lib/api.ts';
import type {
  ChannelId,
  ChannelPairingSummary,
  DmPolicy,
  GroupActivation,
  GroupPolicy,
  PairingRequest,
} from '../../lib/types.ts';

interface Props {
  readonly channelFilter?: ChannelId;
  readonly policies: readonly ChannelPairingSummary[];
  readonly pending: readonly PairingRequest[];
  readonly onRefresh: () => Promise<void>;
}

export function PairingApprovalList({ channelFilter, policies, pending, onRefresh }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [manualSender, setManualSender] = useState('');
  const [manualGroupSender, setManualGroupSender] = useState('');
  const [manualGroup, setManualGroup] = useState('');
  const [error, setError] = useState('');

  const filteredPending = channelFilter
    ? pending.filter((p) => p.channelId === channelFilter)
    : pending;
  const filteredPolicies = channelFilter
    ? policies.filter((p) => p.channelId === channelFilter)
    : policies;

  const handleAction = async (
    key: string,
    body: Parameters<typeof updatePairingAction>[0],
  ) => {
    setBusyId(key);
    setError('');
    try {
      await updatePairingAction(body);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="apps-card-panel">
      <div className="apps-panel-head">
        <div>
          <h3>Sender Access &amp; Pairing Approvals</h3>
          <p className="hint">
            Control which external senders can invoke the agent across messaging channels.
          </p>
        </div>
        <ShieldCheck size={16} className="muted" />
      </div>

      {error ? (
        <div className="banner bad" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      <div className="apps-subsection">
        <h4>Pending Pairing Requests ({filteredPending.length})</h4>
        {filteredPending.length === 0 ? (
          <p className="hint">
            No pending pairing requests. When an unknown sender messages a channel set to &ldquo;pairing&rdquo;, their 6-character approval code appears here.
          </p>
        ) : (
          <ul className="apps-pairing-list">
            {filteredPending.map((req) => (
              <li key={req.id} className="apps-pairing-item">
                <div className="apps-pairing-meta">
                  <strong>{req.senderName || req.senderId}</strong>
                  <span className="hint">
                    {req.channelId} &middot; Sender: <code className="mono">{req.senderId}</code>
                  </span>
                </div>
                <span className="apps-pairing-chip mono">{req.code}</span>
                <div className="apps-pairing-actions">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busyId === req.id}
                    onClick={() =>
                      void handleAction(req.id, {
                        channelId: req.channelId,
                        code: req.code,
                        action: 'approve',
                      })
                    }
                  >
                    <Check size={13} /> Approve
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busyId === req.id}
                    onClick={() =>
                      void handleAction(req.id, {
                        channelId: req.channelId,
                        code: req.code,
                        action: 'reject',
                      })
                    }
                  >
                    <X size={13} /> Reject
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {filteredPolicies.map((pol) => {
        const displayChannel =
          pol.channelId === 'whatsapp'
            ? 'WhatsApp'
            : `${pol.channelId.charAt(0).toUpperCase()}${pol.channelId.slice(1)}`;
        return (
        <div key={pol.channelId} className="apps-subsection">
          <div className="apps-policy-row">
            <h4>{displayChannel} 1-to-1 DM Policy &amp; Allowlist</h4>
            <select
              aria-label={`DM policy for ${pol.channelId}`}
              value={pol.dmPolicy}
              disabled={busyId === `policy:${pol.channelId}`}
              onChange={(e) =>
                void handleAction(`policy:${pol.channelId}`, {
                  channelId: pol.channelId,
                  action: 'policy',
                  dmPolicy: e.target.value as DmPolicy,
                })
              }
            >
              <option value="pairing">Pairing</option>
              <option value="allowlist">Allowlist</option>
              <option value="open">Open</option>
            </select>
          </div>
          <p className="hint">
            Applies only to 1-to-1 direct messages; DM pairing does not grant group access.
          </p>

          {channelFilter ? (
            <div className="apps-allow-add">
              <input
                type="text"
                placeholder="Add DM sender ID or phone (e.g. 14155550199)"
                value={manualSender}
                onChange={(e) => setManualSender(e.target.value)}
              />
              <button
                type="button"
                className="btn"
                disabled={!manualSender.trim() || busyId === `add:${pol.channelId}`}
                onClick={async () => {
                  const target = manualSender.trim();
                  setManualSender('');
                  await handleAction(`add:${pol.channelId}`, {
                    channelId: pol.channelId,
                    senderId: target,
                    action: 'allow',
                  });
                }}
              >
                <Plus size={13} /> Add
              </button>
            </div>
          ) : null}

          {pol.allowFrom.length > 0 ? (
            <ul className="apps-allow-list">
              {pol.allowFrom.map((sender) => (
                <li key={sender} className="apps-allow-item">
                  <span className="mono">{sender}</span>
                  <button
                    type="button"
                    className="icon-btn small"
                    aria-label={`Remove ${sender} from allowlist`}
                    onClick={() =>
                      void handleAction(`rm:${pol.channelId}:${sender}`, {
                        channelId: pol.channelId,
                        senderId: sender,
                        action: 'remove_allow',
                      })
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="hint">No approved sender IDs recorded yet.</p>
          )}

          {pol.channelId === 'whatsapp' ||
          pol.allowedGroups.length > 0 ||
          pol.observedGroups.length > 0 ||
          pol.groupAllowFrom.length > 0 ? (
            <div className="apps-subsection">
              <div className="apps-policy-row">
                <h4>{displayChannel} Group Chat Policy</h4>
                <select
                  aria-label={`Group policy for ${pol.channelId}`}
                  value={pol.groupPolicy}
                  disabled={busyId === `gpolicy:${pol.channelId}`}
                  onChange={(e) =>
                    void handleAction(`gpolicy:${pol.channelId}`, {
                      channelId: pol.channelId,
                      action: 'group_policy',
                      groupPolicy: e.target.value as GroupPolicy,
                    })
                  }
                >
                  <option value="allowlist">Allowlist (approved groups + group senders)</option>
                  <option value="disabled">Disabled in groups</option>
                  <option value="open">Open in any group (any member)</option>
                </select>
              </div>
              <div className="apps-policy-row">
                <h4>Default Group Activation</h4>
                <select
                  aria-label={`Default group activation for ${pol.channelId}`}
                  value={pol.groupActivation}
                  disabled={busyId === `gact:${pol.channelId}`}
                  onChange={(e) =>
                    void handleAction(`gact:${pol.channelId}`, {
                      channelId: pol.channelId,
                      action: 'group_activation',
                      groupActivation: e.target.value as GroupActivation,
                    })
                  }
                >
                  <option value="mention">When @mentioned or replied to</option>
                  <option value="always">Respond to all group messages</option>
                </select>
              </div>
              <p className="hint">
                Group sessions stay isolated from 1-to-1 DMs and other groups. You can also send /activation mention or /activation always in a group.
              </p>

              <h4>Approved Group Senders ({pol.groupAllowFrom.length})</h4>
              <p className="hint">
                Separate from DM pairing. Group members must be listed here (or group policy set to Open) before the agent responds in allowlisted groups.
              </p>
              {channelFilter ? (
                <div className="apps-allow-add">
                  <input
                    type="text"
                    placeholder="Add group sender phone or LID (e.g. 256760997092)"
                    value={manualGroupSender}
                    onChange={(e) => setManualGroupSender(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={!manualGroupSender.trim() || busyId === `addgsender:${pol.channelId}`}
                    onClick={async () => {
                      const target = manualGroupSender.trim();
                      setManualGroupSender('');
                      await handleAction(`addgsender:${pol.channelId}`, {
                        channelId: pol.channelId,
                        senderId: target,
                        action: 'group_allow',
                      });
                    }}
                  >
                    <Plus size={13} /> Add Group Sender
                  </button>
                </div>
              ) : null}

              {pol.groupAllowFrom.length > 0 ? (
                <ul className="apps-allow-list">
                  {pol.groupAllowFrom.map((sender) => (
                    <li key={sender} className="apps-allow-item">
                      <span className="mono">{sender}</span>
                      <button
                        type="button"
                        className="icon-btn small"
                        aria-label={`Remove ${sender} from group allowlist`}
                        onClick={() =>
                          void handleAction(`rmgsender:${pol.channelId}:${sender}`, {
                            channelId: pol.channelId,
                            senderId: sender,
                            action: 'remove_group_allow',
                          })
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">No approved group sender IDs yet.</p>
              )}

              <h4>Allowed Groups ({pol.allowedGroups.length})</h4>
              {channelFilter ? (
                <div className="apps-allow-add">
                  <input
                    type="text"
                    placeholder="Add group JID or observed name (e.g. 120363...@g.us)"
                    value={manualGroup}
                    onChange={(e) => setManualGroup(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={!manualGroup.trim() || busyId === `addgrp:${pol.channelId}`}
                    onClick={async () => {
                      const target = manualGroup.trim();
                      setManualGroup('');
                      await handleAction(`addgrp:${pol.channelId}`, {
                        channelId: pol.channelId,
                        chatId: target,
                        action: 'allow_group',
                      });
                    }}
                  >
                    <Plus size={13} /> Add Group
                  </button>
                </div>
              ) : null}

              {pol.allowedGroups.length > 0 ? (
                <ul className="apps-allow-list">
                  {pol.allowedGroups.map((grp) => (
                    <li key={grp.chatId} className="apps-allow-item">
                      <div className="apps-pairing-meta">
                        <strong>{grp.name || grp.chatId}</strong>
                        <span className="hint mono">{grp.chatId}</span>
                      </div>
                      <div className="apps-pairing-actions">
                        <select
                          aria-label={`Activation mode for ${grp.name || grp.chatId}`}
                          value={grp.activation ?? 'default'}
                          disabled={busyId === `grpact:${pol.channelId}:${grp.chatId}`}
                          onChange={(e) =>
                            void handleAction(`grpact:${pol.channelId}:${grp.chatId}`, {
                              channelId: pol.channelId,
                              chatId: grp.chatId,
                              action: 'group_activation',
                              groupActivation: e.target.value as GroupActivation | 'default',
                            })
                          }
                        >
                          <option value="default">Default ({pol.groupActivation})</option>
                          <option value="mention">Mention</option>
                          <option value="always">Always</option>
                        </select>
                        <button
                          type="button"
                          className="icon-btn small"
                          aria-label={`Remove ${grp.name || grp.chatId} from allowed groups`}
                          onClick={() =>
                            void handleAction(`rmgrp:${pol.channelId}:${grp.chatId}`, {
                              channelId: pol.channelId,
                              chatId: grp.chatId,
                              action: 'remove_group',
                            })
                          }
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">No allowlisted groups yet.</p>
              )}

              {pol.observedGroups.length > 0 ? (
                <>
                  <h4>Observed Groups ({pol.observedGroups.length})</h4>
                  <ul className="apps-pairing-list">
                    {pol.observedGroups.map((grp) => (
                      <li key={grp.chatId} className="apps-pairing-item">
                        <div className="apps-pairing-meta">
                          <strong>{grp.name || 'Unnamed WhatsApp Group'}</strong>
                          <span className="hint">
                            <code className="mono">{grp.chatId}</code>
                            {grp.lastSenderName || grp.lastSenderId
                              ? ` · Last message: ${grp.lastSenderName || grp.lastSenderId}`
                              : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn primary"
                          disabled={busyId === `obs:${pol.channelId}:${grp.chatId}`}
                          onClick={() =>
                            void handleAction(`obs:${pol.channelId}:${grp.chatId}`, {
                              channelId: pol.channelId,
                              chatId: grp.chatId,
                              groupName: grp.name,
                              action: 'allow_group',
                            })
                          }
                        >
                          <Check size={13} /> Allow Group
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        );
      })}
    </div>
  );
}
