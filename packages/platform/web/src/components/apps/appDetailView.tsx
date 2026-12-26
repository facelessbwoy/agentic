import { ArrowLeft } from 'lucide-react';
import type {
  AppConnectorSummary,
  ChannelPairingSummary,
  ChannelStatusSnapshot,
  PairingRequest,
} from '../../lib/types.ts';
import { ChannelTokenForm } from './channelTokenForm.tsx';
import { PairingApprovalList } from './pairingApprovalList.tsx';
import { WhatsappPairingCard } from './whatsappPairingCard.tsx';

type DetailProps =
  | {
      readonly kind: 'channel';
      readonly channel: ChannelStatusSnapshot;
      readonly policies: readonly ChannelPairingSummary[];
      readonly pending: readonly PairingRequest[];
      readonly onBack: () => void;
      readonly onRefresh: () => Promise<void>;
    }
  | {
      readonly kind: 'connector';
      readonly connector: AppConnectorSummary;
      readonly onBack: () => void;
      readonly onRefresh: () => Promise<void>;
    };

const CHANNEL_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  whatsapp: [
    '8-character Baileys phone number pairing (XXXX-XXXX) or live QR code',
    'Safe self-chat "Message Yourself", groups with phone/LID @mentions, and echo loop prevention',
    'Inbound media & view-once privacy; non-ephemeral uploads routed through unified /v1/files pipeline',
    'Quoted reply threading, sanitized document filenames, debounced status reactions & live editable progress drafts',
    'Explicit send_file delivery with path/symlink confinement (no automatic workspace dumps)',
  ],
  telegram: [
    'Long-polling Bot API (getUpdates) or secret-verified Webhook mode',
    '4,096-character paragraph splitting + photo/document attachment delivery',
    'DM pairing challenge workflow per sender ID',
  ],
  discord: [
    'Real-time Discord Gateway WebSocket listener (OP 10 heartbeat + MESSAGE_CREATE)',
    '2,000-character message chunking + multipart file uploads',
    'Skips all bot/self messages cleanly to prevent loops',
  ],
  webhook: [
    'Constant-time HMAC-SHA256 verification on X-Webhook-Signature',
    'SSRF-validated optional outbound callback delivery',
    'Synchronous reply JSON return on POST /v1/gateway/webhooks/webhook',
  ],
};

export function AppDetailView(props: DetailProps) {
  const title = props.kind === 'channel' ? props.channel.name : props.connector.name;
  const statusText =
    props.kind === 'channel'
      ? `${props.channel.status} · ${props.channel.detail ?? ''}`
      : props.connector.connected
        ? `Connected · ${props.connector.tools.length} registered tools`
        : 'Not connected';

  return (
    <div className="apps-detail">
      <div className="apps-detail-header">
        <button type="button" className="btn" onClick={props.onBack}>
          <ArrowLeft size={14} /> Back to directory
        </button>
        <div>
          <h2>{title}</h2>
          <p className="hint">{statusText}</p>
        </div>
      </div>

      {props.kind === 'channel' ? (
        <div className="apps-detail-stack">
          {props.channel.channelId === 'whatsapp' ? (
            <WhatsappPairingCard channel={props.channel} onRefresh={props.onRefresh} />
          ) : (
            <ChannelTokenForm
              kind="channel"
              channel={props.channel}
              onRefresh={props.onRefresh}
            />
          )}

          <PairingApprovalList
            channelFilter={props.channel.channelId}
            policies={props.policies}
            pending={props.pending}
            onRefresh={props.onRefresh}
          />

          <div className="apps-card-panel">
            <h3>Channel Capabilities</h3>
            <ul className="apps-cap-list">
              {(CHANNEL_CAPABILITIES[props.channel.channelId] ?? []).map((cap) => (
                <li key={cap}>{cap}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div className="apps-detail-stack">
          <ChannelTokenForm
            kind="connector"
            connector={props.connector}
            onRefresh={props.onRefresh}
          />

          <div className="apps-card-panel">
            <h3>Registered Agent Tools ({props.connector.tools.length})</h3>
            {props.connector.tools.length === 0 ? (
              <p className="hint">
                Connect this integration above to expose live tools directly inside `ToolRegistry`.
              </p>
            ) : (
              <ul className="apps-tool-list mono">
                {props.connector.tools.map((toolName) => (
                  <li key={toolName}>{toolName}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
