import { useCallback, useEffect, useState } from 'react';
import {
  clearLocation,
  consolidateMemory,
  getLocation,
  updateLocation,
} from '../lib/api.ts';
import { DEFAULT_MAX_TURNS } from '../lib/storage.ts';
import type {
  Health,
  Model,
  Settings,
  UserLocationResponse,
  UserLocationSource,
} from '../lib/types.ts';
import { Dialog } from './Dialog.tsx';

interface Props {
  settings: Settings;
  models: Model[];
  health: Health | null;
  onSave: (s: Settings) => void;
  onClose: () => void;
}

const COMMON_TIMEZONES = [
  'Africa/Kampala',
  'Africa/Nairobi',
  'Africa/Kigali',
  'Africa/Dar_es_Salaam',
  'Africa/Lagos',
  'Africa/Johannesburg',
  'Africa/Cairo',
  'UTC',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

function formatSourceLabel(source: UserLocationSource): string {
  switch (source) {
    case 'user_stated':
      return 'Chat preference';
    case 'manual_setting':
      return 'Manual setting';
    case 'ip_lookup':
      return 'IP lookup';
    case 'none':
    default:
      return 'Not set';
  }
}

export function SettingsDialog({ settings, models, health, onSave, onClose }: Props) {
  const [draft, setDraft] = useState(settings);
  const [memory, setMemory] = useState('');

  const [locLoading, setLocLoading] = useState(true);
  const [locBusy, setLocBusy] = useState(false);
  const [locError, setLocError] = useState('');
  const [locNotice, setLocNotice] = useState('');
  const [locData, setLocData] = useState<UserLocationResponse | null>(null);

  const [city, setCity] = useState('');
  const [region, setRegion] = useState('');
  const [country, setCountry] = useState('');
  const [countryCode, setCountryCode] = useState('');
  const [timezone, setTimezone] = useState('');
  const [currency, setCurrency] = useState('');
  const [ipLookupOptOut, setIpLookupOptOut] = useState(false);

  const applyLocationResponse = (res: UserLocationResponse) => {
    setLocData(res);
    setCity(res.location.city);
    setRegion(res.location.region);
    setCountry(res.location.country);
    setCountryCode(res.location.countryCode);
    setTimezone(res.location.timezone || res.effectiveTimezone);
    setCurrency(res.location.currency);
    setIpLookupOptOut(res.ipLookupOptOut);
  };

  const loadLocation = useCallback(async () => {
    setLocLoading(true);
    setLocError('');
    try {
      const res = await getLocation();
      applyLocationResponse(res);
    } catch (err) {
      setLocError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLocation();
  }, [loadLocation]);

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setDraft({ ...draft, [key]: value });

  const consolidate = async () => {
    setMemory('Working…');
    try {
      const { dream } = await consolidateMemory(settings.model);
      const d = dream as { status?: string; summary?: string; error?: string };
      setMemory([d.status, d.summary ?? d.error].filter(Boolean).join(': '));
    } catch (err) {
      setMemory(err instanceof Error ? err.message : String(err));
    }
  };

  const saveLocationSettings = async () => {
    setLocBusy(true);
    setLocError('');
    setLocNotice('');
    try {
      const res = await updateLocation({
        city,
        region,
        country,
        countryCode,
        timezone,
        currency,
        ipLookupOptOut,
      });
      applyLocationResponse(res);
      setLocNotice('Location and timezone saved.');
    } catch (err) {
      setLocError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocBusy(false);
    }
  };

  const handleClearLocation = async () => {
    setLocBusy(true);
    setLocError('');
    setLocNotice('');
    try {
      const res = await clearLocation();
      applyLocationResponse(res);
      setLocNotice('Saved location cleared.');
    } catch (err) {
      setLocError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocBusy(false);
    }
  };

  const handleOptOutToggle = async (checked: boolean) => {
    setIpLookupOptOut(checked);
    setLocBusy(true);
    setLocError('');
    setLocNotice('');
    try {
      const res = await updateLocation({ ipLookupOptOut: checked });
      applyLocationResponse(res);
      setLocNotice(
        checked ? 'Automatic IP lookup disabled.' : 'Automatic IP lookup enabled.',
      );
    } catch (err) {
      setIpLookupOptOut(!checked);
      setLocError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocBusy(false);
    }
  };

  const resolvedSummary = locData
    ? locData.location.hasExactLocation
      ? `${locData.location.city}, ${locData.location.region}, ${locData.location.country}${locData.location.currency ? ` · ${locData.location.currency}` : ''} · ${locData.effectiveTimezone} · Source: ${formatSourceLabel(locData.location.source)}`
      : `Location not set · Effective timezone: ${locData.effectiveTimezone} · Source: ${formatSourceLabel(locData.location.source)}`
    : '';

  return (
    <Dialog title="Settings" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(draft);
          onClose();
        }}
      >
        <label>
          API key
          <input
            type="password"
            autoComplete="off"
            value={draft.apiKey}
            onChange={(e) => set('apiKey', e.target.value)}
          />
          <small>Only needed if the server sets AGENT_API_KEY. Stored in this browser.</small>
        </label>
        <label>
          Custom instructions
          <textarea
            rows={4}
            value={draft.instructions}
            onChange={(e) => set('instructions', e.target.value)}
          />
          <small>Sent with every message.</small>
        </label>
        <label>
          Turn limit per message
          <input
            type="number"
            min={1}
            max={1000}
            value={draft.maxTurns}
            onChange={(e) =>
              set('maxTurns', Math.max(1, Number(e.target.value) || DEFAULT_MAX_TURNS))
            }
          />
          <small>Default: {DEFAULT_MAX_TURNS} turns per message (matches blueprint ceiling).</small>
        </label>
        <label>
          Fallback model
          <select
            value={draft.fallbackModel}
            onChange={(e) => set('fallbackModel', e.target.value)}
          >
            <option value="">None</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
        </label>

        <section aria-labelledby="location-settings-heading">
          <h3 id="location-settings-heading">Location &amp; Timezone</h3>
          {locLoading ? (
            <p className="hint" role="status">
              Loading location preferences…
            </p>
          ) : locData ? (
            <p className="loc-summary" data-testid="location-resolved-summary">
              {resolvedSummary}
            </p>
          ) : null}

          <div className="loc-grid">
            <label>
              City
              <input
                type="text"
                value={city}
                placeholder="e.g. Kampala"
                disabled={locLoading || locBusy}
                onChange={(e) => setCity(e.target.value)}
              />
            </label>
            <label>
              Region / State
              <input
                type="text"
                value={region}
                placeholder="e.g. Central Region"
                disabled={locLoading || locBusy}
                onChange={(e) => setRegion(e.target.value)}
              />
            </label>
            <label>
              Country
              <input
                type="text"
                value={country}
                placeholder="e.g. Uganda"
                disabled={locLoading || locBusy}
                onChange={(e) => setCountry(e.target.value)}
              />
            </label>
            <label>
              Country code
              <input
                type="text"
                maxLength={2}
                value={countryCode}
                placeholder="e.g. UG"
                disabled={locLoading || locBusy}
                onChange={(e) => setCountryCode(e.target.value.toUpperCase())}
              />
            </label>
            <label>
              IANA Timezone
              <input
                type="text"
                list="common-iana-timezones"
                value={timezone}
                placeholder="e.g. Africa/Kampala"
                disabled={locLoading || locBusy}
                onChange={(e) => setTimezone(e.target.value)}
              />
              <datalist id="common-iana-timezones">
                {COMMON_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </label>
            <label>
              Local currency
              <input
                type="text"
                maxLength={3}
                value={currency}
                placeholder="e.g. UGX"
                disabled={locLoading || locBusy}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
            </label>
          </div>

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={ipLookupOptOut}
              disabled={locLoading || locBusy}
              onChange={(e) => void handleOptOutToggle(e.target.checked)}
            />
            <span>Disable automatic IP location lookup</span>
          </label>

          <p className="hint">
            {locData?.privacyNotice ??
              'When no manual location is saved, your public IP address may be sent to third-party geolocation providers (freeipapi.com, geojs.io, ipapi.is, ipquery.io, api.ip.sb) to infer approximate city, currency, and timezone.'}
          </p>

          <div className="loc-actions">
            <button
              type="button"
              className="btn"
              disabled={locLoading || locBusy}
              onClick={() => void saveLocationSettings()}
            >
              {locBusy ? 'Saving…' : 'Save location'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={locLoading || locBusy}
              onClick={() => void handleClearLocation()}
            >
              Clear location
            </button>
            {locError && !locData && (
              <button
                type="button"
                className="btn"
                disabled={locLoading || locBusy}
                onClick={() => void loadLocation()}
              >
                Retry
              </button>
            )}
          </div>

          {locError && (
            <p className="hint bad" role="alert">
              {locError}
            </p>
          )}
          {locNotice && !locError && (
            <p className="hint ok" role="status">
              {locNotice}
            </p>
          )}
        </section>

        <section>
          <h3>Server</h3>
          <p className="hint">
            {health
              ? `v${health.version} · ${health.providers.join(', ')} · ${health.modelsCount} models · up ${Math.round(health.uptimeMs / 60000)} min`
              : 'Not reachable. Start the API and reload.'}
          </p>
          <button type="button" className="btn" onClick={consolidate}>
            Consolidate memory now
          </button>
          {memory && (
            <p className="hint" role="status">
              {memory}
            </p>
          )}
        </section>

        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary">
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
