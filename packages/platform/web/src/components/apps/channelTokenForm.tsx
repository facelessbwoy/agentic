import { type FormEvent, useEffect, useState } from 'react';
import { Eye, EyeOff, Loader2, PlugZap, PowerOff } from 'lucide-react';
import {
  connectConnector,
  connectGatewayChannel,
  disconnectGatewayChannel,
  removeConnector,
} from '../../lib/api.ts';
import type {
  AppConnectorSummary,
  ChannelStatusSnapshot,
  DmPolicy,
} from '../../lib/types.ts';

interface ChannelProps {
  readonly kind: 'channel';
  readonly channel: ChannelStatusSnapshot;
  readonly onRefresh: () => Promise<void>;
}

interface ConnectorProps {
  readonly kind: 'connector';
  readonly connector: AppConnectorSummary;
  readonly onRefresh: () => Promise<void>;
}

type Props = ChannelProps | ConnectorProps;

export function ChannelTokenForm(props: Props) {
  const isChannel = props.kind === 'channel';
  const id = isChannel ? props.channel.channelId : props.connector.id;

  const [token, setToken] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [headerName, setHeaderName] = useState('Authorization');
  const [telegramMode, setTelegramMode] = useState<'polling' | 'webhook'>('polling');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [dmPolicy, setDmPolicy] = useState<DmPolicy>(
    isChannel ? props.channel.dmPolicy : 'pairing',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setError('');
    setNotice('');
    setToken('');
    setWebhookSecret('');
    if (isChannel) {
      setDmPolicy(props.channel.dmPolicy);
      setUrl(props.channel.maskedConfig?.callbackUrl ?? '');
    } else {
      setName(props.connector.name);
      setUrl(props.connector.maskedConfig?.url ?? '');
      setHeaderName(props.connector.maskedConfig?.headerName ?? 'Authorization');
    }
  }, [id, isChannel]);

  const isConnected = isChannel
    ? props.channel.status === 'connected'
    : props.connector.connected;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (isChannel) {
        if (id === 'telegram') {
          await connectGatewayChannel('telegram', {
            botToken: token.trim(),
            mode: telegramMode,
            webhookSecret: webhookSecret.trim() || undefined,
            dmPolicy,
          });
        } else if (id === 'discord') {
          await connectGatewayChannel('discord', {
            botToken: token.trim(),
            dmPolicy,
          });
        } else if (id === 'webhook') {
          await connectGatewayChannel('webhook', {
            secret: token.trim(),
            callbackUrl: callbackUrl.trim() || undefined,
            dmPolicy,
          });
        }
        setNotice(`${props.channel.name} connected and active.`);
      } else {
        const res = await connectConnector({
          id: props.connector.id,
          type: props.connector.type,
          name: name.trim() || props.connector.name,
          url: url.trim() || undefined,
          token: token.trim() || undefined,
          headerName: headerName.trim() || undefined,
        });
        setNotice(
          `${res.connector.name} connected (${res.connector.tools.length} tool${res.connector.tools.length === 1 ? '' : 's'} registered).`,
        );
      }
      setToken('');
      await props.onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (isChannel) {
        await disconnectGatewayChannel(id, true);
      } else {
        await removeConnector(props.connector.id);
      }
      await props.onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const maskedEntries = isChannel
    ? Object.entries(props.channel.maskedConfig ?? {})
    : Object.entries(props.connector.maskedConfig ?? {});

  return (
    <div className="apps-card-panel">
      <div className="apps-panel-head">
        <div>
          <h3>{isConnected ? 'Connection & Credentials' : 'Connect Configuration'}</h3>
          <p className="hint">
            Credentials are stored safely inside workspace runtime state and masked on read.
          </p>
        </div>
        {isConnected ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void handleDisconnect()}>
            <PowerOff size={14} /> Disconnect
          </button>
        ) : null}
      </div>

      {maskedEntries.length > 0 ? (
        <dl className="apps-kv-list">
          {maskedEntries.map(([k, v]) => (
            <div key={k} className="apps-kv-row">
              <dt>{k}</dt>
              <dd className="mono">{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <form className="apps-form" onSubmit={(e) => void handleSubmit(e)}>
        {isChannel && id === 'telegram' ? (
          <>
            <label className="apps-field">
              <span>BotFather Bot Token</span>
              <div className="apps-secret-input">
                <input
                  type={showSecret ? 'text' : 'password'}
                  required={!isConnected}
                  placeholder="123456789:AAH..."
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Toggle secret visibility"
                  onClick={() => setShowSecret((v) => !v)}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>
            <div className="apps-field-grid">
              <label className="apps-field">
                <span>Delivery Mode</span>
                <select
                  value={telegramMode}
                  onChange={(e) => setTelegramMode(e.target.value as 'polling' | 'webhook')}
                >
                  <option value="polling">Long Polling (no public URL needed)</option>
                  <option value="webhook">Webhook (/v1/gateway/webhooks/telegram)</option>
                </select>
              </label>
              <label className="apps-field">
                <span>DM Access Policy</span>
                <select
                  value={dmPolicy}
                  onChange={(e) => setDmPolicy(e.target.value as DmPolicy)}
                >
                  <option value="pairing">Pairing approval</option>
                  <option value="allowlist">Allowlist only</option>
                  <option value="open">Open to anyone</option>
                </select>
              </label>
            </div>
            {telegramMode === 'webhook' ? (
              <label className="apps-field">
                <span>Optional Webhook Secret Token (X-Telegram-Bot-Api-Secret-Token)</span>
                <input
                  type="text"
                  placeholder="my-telegram-webhook-secret"
                  value={webhookSecret}
                  onChange={(e) => setWebhookSecret(e.target.value)}
                />
              </label>
            ) : null}
          </>
        ) : null}

        {isChannel && id === 'discord' ? (
          <>
            <label className="apps-field">
              <span>Discord Bot Token (enable Message Content Intent)</span>
              <div className="apps-secret-input">
                <input
                  type={showSecret ? 'text' : 'password'}
                  required
                  placeholder="MTIx..."
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Toggle secret visibility"
                  onClick={() => setShowSecret((v) => !v)}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>
            <label className="apps-field">
              <span>DM Access Policy</span>
              <select value={dmPolicy} onChange={(e) => setDmPolicy(e.target.value as DmPolicy)}>
                <option value="pairing">Pairing approval</option>
                <option value="allowlist">Allowlist only</option>
                <option value="open">Open to anyone</option>
              </select>
            </label>
          </>
        ) : null}

        {isChannel && id === 'webhook' ? (
          <>
            <label className="apps-field">
              <span>HMAC-SHA256 Signing Secret (min 8 chars)</span>
              <div className="apps-secret-input">
                <input
                  type={showSecret ? 'text' : 'password'}
                  required
                  placeholder="whsec_..."
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Toggle secret visibility"
                  onClick={() => setShowSecret((v) => !v)}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>
            <div className="apps-field-grid">
              <label className="apps-field">
                <span>Optional Outbound Callback URL</span>
                <input
                  type="url"
                  placeholder="https://example.com/agent-reply"
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                />
              </label>
              <label className="apps-field">
                <span>DM Access Policy</span>
                <select value={dmPolicy} onChange={(e) => setDmPolicy(e.target.value as DmPolicy)}>
                  <option value="open">Open (verified by HMAC)</option>
                  <option value="pairing">Pairing approval</option>
                  <option value="allowlist">Allowlist only</option>
                </select>
              </label>
            </div>
            <p className="hint">
              Inbound POST endpoint: <code className="mono">/v1/gateway/webhooks/webhook</code> with header <code className="mono">X-Webhook-Signature: sha256=&lt;hex&gt;</code>.
            </p>
          </>
        ) : null}

        {!isChannel && (props.connector.type === 'openapi' || props.connector.type === 'mcp') ? (
          <>
            <div className="apps-field-grid">
              <label className="apps-field">
                <span>Connector Name</span>
                <input
                  type="text"
                  placeholder={props.connector.type === 'openapi' ? 'Stripe API' : 'Linear MCP'}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="apps-field">
                <span>
                  {props.connector.type === 'openapi'
                    ? 'OpenAPI 3.x Spec JSON URL'
                    : 'Remote MCP Server URL'}
                </span>
                <input
                  type="url"
                  required
                  placeholder={
                    props.connector.type === 'openapi'
                      ? 'https://api.example.com/openapi.json'
                      : 'https://mcp.example.com/rpc'
                  }
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>
            </div>
            <div className="apps-field-grid">
              <label className="apps-field">
                <span>Optional Bearer / API Key</span>
                <div className="apps-secret-input">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    placeholder="sk_live_..."
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Toggle secret visibility"
                    onClick={() => setShowSecret((v) => !v)}
                  >
                    {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>
              {props.connector.type === 'openapi' ? (
                <label className="apps-field">
                  <span>Auth Header Name</span>
                  <input
                    type="text"
                    placeholder="Authorization"
                    value={headerName}
                    onChange={(e) => setHeaderName(e.target.value)}
                  />
                </label>
              ) : null}
            </div>
          </>
        ) : null}

        {!isChannel && (props.connector.type === 'github' || props.connector.type === 'notion') ? (
          <label className="apps-field">
            <span>
              {props.connector.type === 'github'
                ? 'GitHub Personal Access Token (PAT)'
                : 'Notion Internal Integration Secret'}
            </span>
            <div className="apps-secret-input">
              <input
                type={showSecret ? 'text' : 'password'}
                required
                placeholder={props.connector.type === 'github' ? 'ghp_... or github_pat_...' : 'ntn_...'}
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
              <button
                type="button"
                className="icon-btn"
                aria-label="Toggle secret visibility"
                onClick={() => setShowSecret((v) => !v)}
              >
                {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </label>
        ) : null}

        <div className="apps-form-actions">
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? <Loader2 size={14} className="spin" /> : <PlugZap size={14} />}
            <span>{isConnected ? 'Update & Reconnect' : 'Connect'}</span>
          </button>
        </div>
      </form>

      {error ? (
        <div className="banner bad" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {notice ? (
        <div className="banner" role="status">
          <span className="ok">{notice}</span>
        </div>
      ) : null}
    </div>
  );
}
