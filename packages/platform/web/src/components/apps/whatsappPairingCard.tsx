import { type FormEvent, useEffect, useState } from 'react';
import { Check, Copy, Loader2, Phone, PowerOff, QrCode, RefreshCw } from 'lucide-react';
import { disconnectGatewayChannel, connectGatewayChannel, listModels, pairWhatsapp } from '../../lib/api.ts';
import type { ChannelStatusSnapshot, DmPolicy, Model, StatusReactionMode } from '../../lib/types.ts';

interface Props {
  readonly channel: ChannelStatusSnapshot;
  readonly onRefresh: () => Promise<void>;
}

export function WhatsappPairingCard({ channel, onRefresh }: Props) {
  const [linkMode, setLinkMode] = useState<'code' | 'qr'>('code');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [agentName, setAgentName] = useState<string>(channel.botUsername || 'Skye');
  const [modelTarget, setModelTarget] = useState<string>(channel.modelTarget ?? '');
  const [availableModels, setAvailableModels] = useState<Model[]>([]);
  const [statusReactions, setStatusReactions] = useState<StatusReactionMode>(
    channel.statusReactions ?? 'status',
  );
  const [progressDrafts, setProgressDrafts] = useState<boolean>(channel.progressDrafts ?? true);
  const [nameSaved, setNameSaved] = useState(false);
  const [dmPolicy, setDmPolicy] = useState<DmPolicy>(channel.dmPolicy);
  const [pairingCode, setPairingCode] = useState<string>(channel.pairingCode ?? '');
  const [qrDataUrl, setQrDataUrl] = useState<string>(channel.qrDataUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void listModels()
      .then((models) => {
        if (active) setAvailableModels(models);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setDmPolicy(channel.dmPolicy);
    if (channel.botUsername) {
      setAgentName(channel.botUsername);
    }
    setModelTarget(channel.modelTarget ?? '');
    if (channel.statusReactions) {
      setStatusReactions(channel.statusReactions);
    }
    if (typeof channel.progressDrafts === 'boolean') {
      setProgressDrafts(channel.progressDrafts);
    }
    if (channel.pairingCode) {
      setPairingCode(channel.pairingCode);
    } else if (channel.status === 'connected' || channel.status === 'disconnected' || channel.status === 'error') {
      setPairingCode('');
    }
    if (channel.qrDataUrl) {
      setQrDataUrl(channel.qrDataUrl);
    } else if (channel.status === 'connected' || channel.status === 'disconnected' || channel.status === 'error') {
      setQrDataUrl('');
    }
  }, [
    channel.botUsername,
    channel.dmPolicy,
    channel.modelTarget,
    channel.pairingCode,
    channel.progressDrafts,
    channel.qrDataUrl,
    channel.status,
    channel.statusReactions,
  ]);

  // Poll status smoothly while awaiting phone-side pairing / QR scan / 515 handshake completion.
  useEffect(() => {
    if (channel.status !== 'pairing' && !pairingCode && !qrDataUrl) return;
    if (channel.status === 'connected') return;
    const timer = setInterval(() => {
      void onRefresh();
    }, 2_000);
    return () => clearInterval(timer);
  }, [channel.status, pairingCode, qrDataUrl, onRefresh]);

  const handlePhonePairing = async (e: FormEvent) => {
    e.preventDefault();
    if (!modelTarget.trim()) {
      setError('Choose a model before enabling WhatsApp communications.');
      return;
    }
    if (!phoneNumber.trim()) {
      setError('Enter your WhatsApp phone number with country code and no leading 0 (e.g. +256760997092).');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await pairWhatsapp({
        mode: 'code',
        phoneNumber: phoneNumber.trim(),
        dmPolicy,
        agentName: agentName.trim() || 'Skye',
        modelTarget: modelTarget.trim(),
      });
      setPairingCode(res.pairingCode ?? '');
      setQrDataUrl(res.qrDataUrl ?? '');
      await onRefresh();
    } catch (err) {
      setPairingCode('');
      setQrDataUrl('');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartQr = async () => {
    if (!modelTarget.trim()) {
      setError('Choose a model before enabling WhatsApp communications.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await pairWhatsapp({
        mode: 'qr',
        dmPolicy,
        agentName: agentName.trim() || 'Skye',
        modelTarget: modelTarget.trim(),
      });
      setPairingCode('');
      setQrDataUrl(res.qrDataUrl ?? '');
      await onRefresh();
    } catch (err) {
      setQrDataUrl('');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAgentName = async (e: FormEvent) => {
    e.preventDefault();
    if (!modelTarget.trim()) {
      setError('Choose a model before saving — WhatsApp requires an explicit model to reply.');
      return;
    }
    setBusy(true);
    setError('');
    setNameSaved(false);
    try {
      await connectGatewayChannel('whatsapp', {
        agentName: agentName.trim() || 'Skye',
        statusReactions,
        progressDrafts,
        modelTarget: modelTarget.trim(),
      });
      setNameSaved(true);
      await onRefresh();
      setTimeout(() => setNameSaved(false), 2_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (clearCredentials = false) => {
    setBusy(true);
    setError('');
    try {
      await disconnectGatewayChannel('whatsapp', clearCredentials);
      setPairingCode('');
      setQrDataUrl('');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCode = async () => {
    if (!pairingCode) return;
    await navigator.clipboard?.writeText(pairingCode).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1_600);
  };

  const displayError = error || (channel.status === 'error' ? channel.lastError ?? '' : '');

  return (
    <div className="apps-card-panel">
      <div className="apps-panel-head">
        <div>
          <h3>WhatsApp Linked Device Pairing</h3>
          <p className="hint">
            Pair via 8-character phone number code or scan a live OpenClaw-style QR code — no terminal required.
          </p>
        </div>
        {channel.status === 'connected' ? (
          <div className="apps-pairing-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void handleDisconnect(false)}>
              <PowerOff size={14} /> Disconnect
            </button>
            <button type="button" className="btn danger" disabled={busy} onClick={() => void handleDisconnect(true)}>
              Unlink Device
            </button>
          </div>
        ) : null}
      </div>

      {channel.status === 'connected' ? (
        <div className="apps-connected-summary">
          <div>
            <strong>Connected</strong>
            <span className="hint">
              {channel.phoneNumber ? `Linked number: ${channel.phoneNumber}` : 'Linked via WhatsApp Web'}
            </span>
          </div>
          <p className="hint">
            Message the agent directly from your WhatsApp &ldquo;Message Yourself&rdquo; chat, or allow incoming messages and groups below.
          </p>
          <form className="apps-subsection" onSubmit={(e) => void handleSaveAgentName(e)}>
            <label className="apps-field">
              <span>Agent WhatsApp Name / @Handle</span>
              <input
                type="text"
                placeholder="Skye"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                disabled={busy}
                maxLength={40}
              />
              <span className="hint">
                Disclaimer: This name must match the WhatsApp contact or profile display name other members see and use when <code>@mentioning</code> the agent so <code>@mentions</code> and group identity work smoothly.
              </span>
            </label>
            <div className="apps-field-grid">
              <label className="apps-field">
                <span>Status Reactions</span>
                <select
                  value={statusReactions}
                  onChange={(e) => setStatusReactions(e.target.value as StatusReactionMode)}
                  disabled={busy}
                >
                  <option value="status">Status emojis (debounced)</option>
                  <option value="ack">Ack only (👀)</option>
                  <option value="off">Off</option>
                </select>
                <span className="hint">
                  Reacts on the triggering message after a short delay (preserves group participant keys).
                </span>
              </label>
              <label className="apps-field">
                <span>Live Progress Drafts</span>
                <select
                  value={progressDrafts ? 'on' : 'off'}
                  onChange={(e) => setProgressDrafts(e.target.value === 'on')}
                  disabled={busy}
                >
                  <option value="on">Enabled (edit one message on slow turns)</option>
                  <option value="off">Disabled</option>
                </select>
                <span className="hint">
                  Sends and updates a single editable status message when a turn runs past 4 seconds.
                </span>
              </label>
            </div>
            {!channel.modelTarget ? (
              <div className="banner bad" role="alert">
                <span>
                  Replies are paused until you choose a model below and click <strong>Save Settings</strong>.
                </span>
              </div>
            ) : null}
            <label className="apps-field">
              <span>Model to Use (Required — No Fallback)</span>
              <select
                value={modelTarget}
                onChange={(e) => setModelTarget(e.target.value)}
                disabled={busy}
                required
              >
                <option value="" disabled>Select a model (required)...</option>
                {modelTarget && !availableModels.some((m) => m.id === modelTarget) ? (
                  <option value={modelTarget}>{modelTarget}</option>
                ) : null}
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                    {m.vision ? ' (vision)' : ''}
                  </option>
                ))}
              </select>
              <span className="hint">
                Required to enable WhatsApp replies. Calls this exact model straight with zero fallback and zero retries — returning the exact provider error if it fails.
              </span>
            </label>
            <div className="apps-form-actions">
              <button type="submit" className="btn" disabled={busy}>
                {nameSaved ? <Check size={14} /> : null}
                <span>{nameSaved ? 'Saved' : 'Save Settings'}</span>
              </button>
            </div>
          </form>
        </div>
      ) : (
        <>
          <div className="apps-source-tabs" role="tablist" aria-label="WhatsApp pairing method">
            <button
              type="button"
              role="tab"
              aria-selected={linkMode === 'code'}
              className={linkMode === 'code' ? 'apps-subtab active' : 'apps-subtab'}
              onClick={() => {
                setLinkMode('code');
                setError('');
              }}
            >
              Phone Pairing Code
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={linkMode === 'qr'}
              className={linkMode === 'qr' ? 'apps-subtab active' : 'apps-subtab'}
              onClick={() => {
                setLinkMode('qr');
                setError('');
              }}
            >
              Scan QR Code
            </button>
          </div>

          {linkMode === 'code' ? (
            <form className="apps-form" onSubmit={(e) => void handlePhonePairing(e)}>
              <div className="apps-field-grid">
                <label className="apps-field">
                  <span>Phone number (international format)</span>
                  <input
                    type="tel"
                    placeholder="+256760997092"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    disabled={busy}
                  />
                  <span className="hint">
                    Include country code without a trunk 0 (e.g. +256760997092, not +256076...).
                  </span>
                </label>
                <label className="apps-field">
                  <span>DM access policy</span>
                  <select
                    value={dmPolicy}
                    onChange={(e) => setDmPolicy(e.target.value as DmPolicy)}
                    disabled={busy}
                  >
                    <option value="pairing">Pairing approval required (recommended)</option>
                    <option value="allowlist">Explicit allowlist only</option>
                    <option value="open">Open to anyone</option>
                  </select>
                </label>
              </div>
              <label className="apps-field">
                <span>Agent WhatsApp Name / @Handle</span>
                <input
                  type="text"
                  placeholder="Skye"
                  value={agentName}
                  onChange={(e) => setAgentName(e.target.value)}
                  disabled={busy}
                  maxLength={40}
                />
                <span className="hint">
                  Disclaimer: This name must match the WhatsApp contact or profile display name other members see and use when <code>@mentioning</code> the agent so <code>@mentions</code> work smoothly.
                </span>
              </label>
              <label className="apps-field">
                <span>Model to Use (Required — No Fallback)</span>
                <select
                  value={modelTarget}
                  onChange={(e) => setModelTarget(e.target.value)}
                  disabled={busy}
                  required
                >
                  <option value="" disabled>Select a model (required)...</option>
                  {modelTarget && !availableModels.some((m) => m.id === modelTarget) ? (
                    <option value={modelTarget}>{modelTarget}</option>
                  ) : null}
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                      {m.vision ? ' (vision)' : ''}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  Required to enable WhatsApp replies. Calls this exact model straight with zero fallback and zero retries — returning the exact provider error if it fails.
                </span>
              </label>

              <div className="apps-form-actions">
                <button type="submit" className="btn primary" disabled={busy}>
                  {busy ? <Loader2 size={14} className="spin" /> : <Phone size={14} />}
                  <span>{pairingCode ? 'Regenerate Pairing Code' : 'Generate Pairing Code'}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="apps-form">
              <div className="apps-field-grid">
                <label className="apps-field">
                  <span>DM access policy</span>
                  <select
                    value={dmPolicy}
                    onChange={(e) => setDmPolicy(e.target.value as DmPolicy)}
                    disabled={busy}
                  >
                    <option value="pairing">Pairing approval required (recommended)</option>
                    <option value="allowlist">Explicit allowlist only</option>
                    <option value="open">Open to anyone</option>
                  </select>
                </label>
                <label className="apps-field">
                  <span>Agent WhatsApp Name / @Handle</span>
                  <input
                    type="text"
                    placeholder="Skye"
                    value={agentName}
                    onChange={(e) => setAgentName(e.target.value)}
                    disabled={busy}
                    maxLength={40}
                  />
                </label>
              </div>
              <span className="hint">
                Disclaimer: The agent name must match the WhatsApp contact or profile display name others see and use when <code>@mentioning</code> the agent so <code>@mentions</code> work smoothly.
              </span>
              <label className="apps-field">
                <span>Model to Use (Required — No Fallback)</span>
                <select
                  value={modelTarget}
                  onChange={(e) => setModelTarget(e.target.value)}
                  disabled={busy}
                  required
                >
                  <option value="" disabled>Select a model (required)...</option>
                  {modelTarget && !availableModels.some((m) => m.id === modelTarget) ? (
                    <option value={modelTarget}>{modelTarget}</option>
                  ) : null}
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                      {m.vision ? ' (vision)' : ''}
                    </option>
                  ))}
                </select>
                <span className="hint">
                  Required to enable WhatsApp replies. Calls this exact model straight with zero fallback and zero retries — returning the exact provider error if it fails.
                </span>
              </label>
              <div className="apps-form-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() => void handleStartQr()}
                >
                  {busy ? <Loader2 size={14} className="spin" /> : qrDataUrl ? <RefreshCw size={14} /> : <QrCode size={14} />}
                  <span>{qrDataUrl ? 'Refresh QR Code' : 'Generate QR Code'}</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {displayError ? (
        <div className="banner bad" role="alert">
          <span>{displayError}</span>
          {linkMode === 'code' ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setLinkMode('qr');
                void handleStartQr();
              }}
            >
              <QrCode size={14} /> Use QR Code Instead
            </button>
          ) : null}
        </div>
      ) : null}

      {(pairingCode || qrDataUrl) && channel.status !== 'connected' ? (
        <div className="apps-pairing-code-box" role="status" aria-live="polite">
          {pairingCode ? (
            <div className="apps-pairing-code-row">
              <span className="apps-pairing-code mono">{pairingCode}</span>
              <button type="button" className="btn" onClick={() => void handleCopyCode()}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          ) : null}

          {qrDataUrl ? (
            <div className="apps-qr-box">
              <img
                src={qrDataUrl}
                alt="WhatsApp Linked Devices QR code"
                className="apps-qr-img"
                width={216}
                height={216}
              />
            </div>
          ) : null}

          <ol className="apps-steps-list">
            <li>Open <strong>WhatsApp</strong> on your phone and go to <strong>Settings &rarr; Linked Devices</strong>.</li>
            {pairingCode ? (
              <li>Tap <strong>Link a Device &rarr; Link with phone number instead</strong> and enter <strong>{pairingCode}</strong>.</li>
            ) : (
              <li>Tap <strong>Link a Device</strong> and point your phone camera at the QR code above.</li>
            )}
            <li>{channel.detail || 'Status updates here automatically once linked.'}</li>
          </ol>
        </div>
      ) : channel.status === 'pairing' ? (
        <div className="apps-connected-summary" role="status" aria-live="polite">
          <div>
            <Loader2 size={14} className="spin" />
            <strong>{channel.detail || 'Completing WhatsApp handshake...'}</strong>
          </div>
        </div>
      ) : null}
    </div>
  );
}
