/**
 * Privacy-preserving user geolocation & per-user location persistence.
 *
 * Security & privacy invariants:
 * - Looks up ONLY a validated public client IP; NEVER calls a bare IP-less
 *   endpoint that would geolocate the server's hosting datacenter.
 * - Honors `X-Forwarded-For` / `X-Real-IP` ONLY when the TCP peer IP is a
 *   configured trusted proxy (or explicit trust-proxy mode is enabled).
 * - Never logs raw client IP addresses or persists them on disk.
 * - Stores location preferences strictly per-user, never server-wide, so one
 *   user's location or currency never leaks into another user's session or any
 *   shared group chat.
 *
 * 5-provider HTTPS keyless fallback chain (verified terms & schema):
 *  1. freeipapi.com  (https://free.freeipapi.com/api/v1/json/{ip})
 *     - HTTPS, keyless, commercial use allowed, 60 req/min (10 req / 10s).
 *  2. get.geojs.io   (https://get.geojs.io/v1/ip/geo/{ip}.json)
 *     - HTTPS, keyless, MIT/open-source, fair-use rate limit (currency derived from countryCode).
 *  3. api.ipapi.is   (https://api.ipapi.is/?q={ip})
 *     - HTTPS, keyless, commercial use allowed, 1,000 req/day (currency derived from countryCode).
 *  4. api.ipquery.io (https://api.ipquery.io/{ip}?format=json)
 *     - HTTPS, keyless, open free utility (currency derived from countryCode).
 *  5. api.ip.sb      (https://api.ip.sb/geoip/{ip})
 *     - HTTPS, keyless, 100 req/min free tier for personal/light projects (commercial plan required at scale).
 *
 * Substitutions vs prompt candidates (documented for transparency):
 * - Replaced `ipwho.is` (free tier non-commercial; `ipwho.org` commercial free tier requires an API key),
 *   `ipapi.co` (free tier non-commercial + requires signup key), and `ipinfo.io` (requires API token;
 *   free Lite lacks city/currency) with `api.ipapi.is`, `api.ipquery.io`, and `api.ip.sb`.
 */

import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { atomicWriteFile } from '../gateway/atomicWrite.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import {
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from './timezone.js';

export const USER_LOCATIONS_STORE_PATH = 'location/users.json';
export const DEFAULT_GEOIP_PER_PROVIDER_TIMEOUT_MS = 2_000;
export const DEFAULT_GEOIP_TOTAL_BUDGET_MS = 4_000;
export const DEFAULT_GEOIP_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_GEOIP_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_IP_CACHE_ENTRIES = 512;

export type UserLocationSource =
  | 'user_stated'
  | 'manual_setting'
  | 'ip_lookup';

export interface GeoLocationData {
  readonly country: string;
  readonly countryCode: string;
  readonly region: string;
  readonly city: string;
  readonly timezone: string;
  readonly currency: string;
  readonly source: string;
}

export interface StoredUserLocation {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly timezone?: string;
  readonly currency?: string;
  readonly source?: UserLocationSource;
  readonly ipLookupOptOut?: boolean;
  readonly updatedAt: number;
}

export interface EffectiveUserLocation {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly timezone?: string;
  readonly currency?: string;
  readonly source: UserLocationSource | 'none';
  readonly hasExactLocation: boolean;
  readonly ipLookupOptOut: boolean;
}

const SOURCE_PRIORITY: Readonly<Record<UserLocationSource, number>> = {
  ip_lookup: 1,
  manual_setting: 2,
  user_stated: 3,
};

/** Deterministic ISO-3166-1 alpha-2 -> ISO-4217 currency mapping. */
export const COUNTRY_TO_CURRENCY: Readonly<Record<string, string>> = {
  AE: 'AED',
  AR: 'ARS',
  AT: 'EUR',
  AU: 'AUD',
  BD: 'BDT',
  BE: 'EUR',
  BG: 'BGN',
  BH: 'BHD',
  BR: 'BRL',
  CA: 'CAD',
  CH: 'CHF',
  CL: 'CLP',
  CN: 'CNY',
  CO: 'COP',
  CY: 'EUR',
  CZ: 'CZK',
  DE: 'EUR',
  DK: 'DKK',
  EE: 'EUR',
  EG: 'EGP',
  ES: 'EUR',
  ET: 'ETB',
  FI: 'EUR',
  FR: 'EUR',
  GB: 'GBP',
  GH: 'GHS',
  GR: 'EUR',
  HK: 'HKD',
  HR: 'EUR',
  HU: 'HUF',
  ID: 'IDR',
  IE: 'EUR',
  IL: 'ILS',
  IN: 'INR',
  IT: 'EUR',
  JO: 'JOD',
  JP: 'JPY',
  KE: 'KES',
  KR: 'KRW',
  KW: 'KWD',
  LK: 'LKR',
  LT: 'EUR',
  LU: 'EUR',
  LV: 'EUR',
  MA: 'MAD',
  MT: 'EUR',
  MX: 'MXN',
  MY: 'MYR',
  NG: 'NGN',
  NL: 'EUR',
  NO: 'NOK',
  NZ: 'NZD',
  OM: 'OMR',
  PE: 'PEN',
  PH: 'PHP',
  PK: 'PKR',
  PL: 'PLN',
  PT: 'EUR',
  QA: 'QAR',
  RO: 'RON',
  RU: 'RUB',
  RW: 'RWF',
  SA: 'SAR',
  SE: 'SEK',
  SG: 'SGD',
  SI: 'EUR',
  SK: 'EUR',
  TH: 'THB',
  TN: 'TND',
  TR: 'TRY',
  TW: 'TWD',
  TZ: 'TZS',
  UA: 'UAH',
  UG: 'UGX',
  US: 'USD',
  VN: 'VND',
  ZA: 'ZAR',
  ZM: 'ZMW',
  ZW: 'USD',
};

export function resolveCurrencyForCountry(
  countryCode?: string,
  explicitCurrency?: string,
): string {
  const cleanExplicit = explicitCurrency?.trim().toUpperCase();
  if (cleanExplicit && /^[A-Z]{3}$/.test(cleanExplicit)) {
    return cleanExplicit;
  }
  const cleanCode = countryCode?.trim().toUpperCase();
  if (cleanCode && COUNTRY_TO_CURRENCY[cleanCode]) {
    return COUNTRY_TO_CURRENCY[cleanCode]!;
  }
  return '';
}

export function hasExactUserLocation(
  loc?: {
    readonly city?: string;
    readonly region?: string;
    readonly country?: string;
  } | null,
): boolean {
  return Boolean(
    loc?.city?.trim() &&
      loc?.region?.trim() &&
      loc?.country?.trim(),
  );
}

export function normalizeIpAddress(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value) return undefined;

  // Strip surrounding brackets in [::1]:port
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close !== -1) {
      value = value.slice(1, close);
    }
  } else {
    // Handle host:port for IPv4 (single colon)
    const firstColon = value.indexOf(':');
    const lastColon = value.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      value = value.slice(0, firstColon);
    }
  }

  // Strip IPv6 zone ID (e.g. fe80::1%lo0)
  const pct = value.indexOf('%');
  if (pct !== -1) {
    value = value.slice(0, pct);
  }

  // Unwrap IPv4-mapped IPv6 (::ffff:1.2.3.4)
  if (value.toLowerCase().startsWith('::ffff:')) {
    const maybeV4 = value.slice('::ffff:'.length);
    if (isIP(maybeV4) === 4) {
      return maybeV4;
    }
  }

  const version = isIP(value);
  return version === 4 || version === 6 ? value.toLowerCase() : undefined;
}

export function isPublicIp(rawIp: string): boolean {
  const ip = normalizeIpAddress(rawIp);
  if (!ip) return false;
  const version = isIP(ip);
  if (version === 4) {
    const octets = ip.split('.').map((n) => Number.parseInt(n, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = octets as [number, number, number, number];
    if (a === 0) return false; // 0.0.0.0/8 unspecified
    if (a === 10) return false; // 10.0.0.0/8 private
    if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
    if (a === 127) return false; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
    if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
    if (a >= 224) return false; // multicast & reserved/broadcast
    return true;
  }

  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return false;
    // Unique local addresses fc00::/7 (fc.. / fd..)
    if (lower.startsWith('fc') || lower.startsWith('fd')) return false;
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]/i.test(lower)) return false;
    // Multicast ff00::/8
    if (lower.startsWith('ff')) return false;
    return true;
  }

  return false;
}

export interface ClientIpExtractOptions {
  /** Trust X-Forwarded-For / X-Real-IP headers from any peer (use ONLY behind a locked-down reverse proxy). */
  readonly trustProxy?: boolean;
  /** Explicit list of trusted reverse proxy IPs (or 'loopback' to trust 127.0.0.1 / ::1). */
  readonly trustedProxies?: readonly string[];
}

function isLoopbackIp(ip: string): boolean {
  const norm = normalizeIpAddress(ip);
  if (!norm) return false;
  if (norm === '::1') return true;
  if (isIP(norm) === 4 && norm.startsWith('127.')) return true;
  return false;
}

function isPeerTrustedProxy(
  remoteAddr: string | undefined,
  options: ClientIpExtractOptions,
): boolean {
  const trustEnvRaw = process.env.AGENT_TRUST_PROXY?.trim().toLowerCase();
  const trustedEnvList = (process.env.AGENT_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (options.trustProxy === true || trustEnvRaw === 'true' || trustEnvRaw === '1') {
    return true;
  }

  if (!remoteAddr) return false;

  if (trustEnvRaw === 'loopback' && isLoopbackIp(remoteAddr)) {
    return true;
  }

  const allowlist = options.trustedProxies ?? trustedEnvList;
  for (const entry of allowlist) {
    if (entry.toLowerCase() === 'loopback' && isLoopbackIp(remoteAddr)) {
      return true;
    }
    const normEntry = normalizeIpAddress(entry);
    if (normEntry && normEntry === remoteAddr) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a public client IP from an incoming HTTP request without ever
 * trusting spoofed forwarding headers from unverified peers.
 */
export function extractClientIp(
  req: Pick<IncomingMessage, 'headers' | 'socket'>,
  options: ClientIpExtractOptions = {},
): string | undefined {
  const remoteAddr = normalizeIpAddress(req.socket?.remoteAddress);
  const proxyTrusted = isPeerTrustedProxy(remoteAddr, options);

  if (proxyTrusted) {
    const xffRaw = req.headers?.['x-forwarded-for'];
    const xffStr = Array.isArray(xffRaw) ? xffRaw.join(',') : xffRaw;
    if (typeof xffStr === 'string' && xffStr.trim().length > 0) {
      const parts = xffStr
        .split(',')
        .map((part) => normalizeIpAddress(part))
        .filter((ip): ip is string => Boolean(ip));

      // Walk left-to-right and pick the first public IP (originating client).
      for (const candidate of parts) {
        if (isPublicIp(candidate)) {
          return candidate;
        }
      }
    }

    const xRealRaw = req.headers?.['x-real-ip'];
    const xRealStr = Array.isArray(xRealRaw) ? xRealRaw[0] : xRealRaw;
    const realNorm = normalizeIpAddress(xRealStr);
    if (realNorm && isPublicIp(realNorm)) {
      return realNorm;
    }
  }

  if (remoteAddr && isPublicIp(remoteAddr)) {
    return remoteAddr;
  }

  return undefined;
}

export interface GeoIpProviderAdapter {
  readonly id: string;
  buildUrl(ip: string): string;
  parse(json: unknown): GeoLocationData | null;
}

function cleanStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function finalizeParsedGeo(raw: {
  country: string;
  countryCode: string;
  region: string;
  city: string;
  timezone: string;
  currency?: string;
  source: string;
}): GeoLocationData | null {
  const country = raw.country.trim();
  const countryCode = raw.countryCode.trim().toUpperCase();
  const region = raw.region.trim();
  const city = raw.city.trim();
  const timezone = normalizeIanaTimezone(raw.timezone);

  if (!country || !/^[A-Z]{2}$/.test(countryCode) || !region || !city || !timezone) {
    return null;
  }

  const currency = resolveCurrencyForCountry(countryCode, raw.currency);
  if (!currency) {
    return null;
  }

  return {
    country,
    countryCode,
    region,
    city,
    timezone,
    currency,
    source: raw.source,
  };
}

export const GEOIP_PROVIDERS: readonly GeoIpProviderAdapter[] = [
  {
    id: 'freeipapi',
    buildUrl: (ip) => `https://free.freeipapi.com/api/v1/json/${encodeURIComponent(ip)}`,
    parse: (json) => {
      if (!json || typeof json !== 'object') return null;
      const obj = json as Record<string, unknown>;
      const tzs = Array.isArray(obj.timeZones) ? obj.timeZones : [];
      const currs = Array.isArray(obj.currencies) ? obj.currencies : [];
      return finalizeParsedGeo({
        country: cleanStr(obj.countryName),
        countryCode: cleanStr(obj.countryCode),
        region: cleanStr(obj.regionName),
        city: cleanStr(obj.cityName),
        timezone: cleanStr(tzs[0] ?? obj.timeZone),
        currency: cleanStr(currs[0] ?? obj.currencyCode),
        source: 'freeipapi',
      });
    },
  },
  {
    id: 'geojs',
    buildUrl: (ip) => `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`,
    parse: (json) => {
      if (!json || typeof json !== 'object') return null;
      const obj = json as Record<string, unknown>;
      return finalizeParsedGeo({
        country: cleanStr(obj.country),
        countryCode: cleanStr(obj.country_code),
        region: cleanStr(obj.region),
        city: cleanStr(obj.city),
        timezone: cleanStr(obj.timezone),
        source: 'geojs',
      });
    },
  },
  {
    id: 'ipapi.is',
    buildUrl: (ip) => `https://api.ipapi.is/?q=${encodeURIComponent(ip)}`,
    parse: (json) => {
      if (!json || typeof json !== 'object') return null;
      const obj = json as Record<string, unknown>;
      const loc =
        obj.location && typeof obj.location === 'object'
          ? (obj.location as Record<string, unknown>)
          : obj;
      return finalizeParsedGeo({
        country: cleanStr(loc.country),
        countryCode: cleanStr(loc.country_code),
        region: cleanStr(loc.state ?? loc.region),
        city: cleanStr(loc.city),
        timezone: cleanStr(loc.timezone),
        currency: cleanStr(loc.currency_code),
        source: 'ipapi.is',
      });
    },
  },
  {
    id: 'ipquery.io',
    buildUrl: (ip) => `https://api.ipquery.io/${encodeURIComponent(ip)}?format=json`,
    parse: (json) => {
      if (!json || typeof json !== 'object') return null;
      const obj = json as Record<string, unknown>;
      const loc =
        obj.location && typeof obj.location === 'object'
          ? (obj.location as Record<string, unknown>)
          : obj;
      return finalizeParsedGeo({
        country: cleanStr(loc.country),
        countryCode: cleanStr(loc.country_code),
        region: cleanStr(loc.state ?? loc.region),
        city: cleanStr(loc.city),
        timezone: cleanStr(loc.timezone),
        source: 'ipquery.io',
      });
    },
  },
  {
    id: 'ip.sb',
    buildUrl: (ip) => `https://api.ip.sb/geoip/${encodeURIComponent(ip)}`,
    parse: (json) => {
      if (!json || typeof json !== 'object') return null;
      const obj = json as Record<string, unknown>;
      return finalizeParsedGeo({
        country: cleanStr(obj.country),
        countryCode: cleanStr(obj.country_code),
        region: cleanStr(obj.region),
        city: cleanStr(obj.city),
        timezone: cleanStr(obj.timezone),
        source: 'ip.sb',
      });
    },
  },
];

export interface GeoIpLookupOptions {
  readonly fetchImpl?: typeof fetch;
  readonly providers?: readonly GeoIpProviderAdapter[];
  readonly perProviderTimeoutMs?: number;
  readonly totalBudgetMs?: number;
  readonly cacheTtlMs?: number;
  readonly rateLimitCooldownMs?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface GeoIpLookupClient {
  lookup(ip: string, signal?: AbortSignal): Promise<GeoLocationData | undefined>;
}

function combineSignalWithTimeout(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`GeoIP timeout after ${timeoutMs}ms`));
  }, Math.max(10, timeoutMs));

  let onParentAbort: (() => void) | undefined;
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      controller.abort(parentSignal.reason);
    } else {
      onParentAbort = () => {
        clearTimeout(timer);
        controller.abort(parentSignal.reason);
      };
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (onParentAbort && parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export function createGeoIpLookupClient(options: GeoIpLookupOptions = {}): GeoIpLookupClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const providers = options.providers ?? GEOIP_PROVIDERS;
  const perProviderTimeoutMs = options.perProviderTimeoutMs ?? DEFAULT_GEOIP_PER_PROVIDER_TIMEOUT_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_GEOIP_TOTAL_BUDGET_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_GEOIP_CACHE_TTL_MS;
  const rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_GEOIP_RATE_LIMIT_COOLDOWN_MS;
  const now = options.now ?? Date.now;

  const ipCache = new Map<string, { readonly data: GeoLocationData; readonly expiresAt: number }>();
  const providerCooldownUntil = new Map<string, number>();

  return {
    async lookup(rawIp: string, callSignal?: AbortSignal): Promise<GeoLocationData | undefined> {
      const ip = normalizeIpAddress(rawIp);
      if (!ip || !isPublicIp(ip)) {
        return undefined;
      }

      const startMs = now();
      const cached = ipCache.get(ip);
      if (cached && startMs < cached.expiresAt) {
        return cached.data;
      }

      const deadlineMs = startMs + Math.max(20, totalBudgetMs);

      for (const provider of providers) {
        if (callSignal?.aborted || options.signal?.aborted) {
          return undefined;
        }
        const currentMs = now();
        const remainingBudget = deadlineMs - currentMs;
        if (remainingBudget <= 0) {
          break;
        }

        const cooldown = providerCooldownUntil.get(provider.id) ?? 0;
        if (currentMs < cooldown) {
          continue;
        }

        const timeoutMs = Math.min(perProviderTimeoutMs, remainingBudget);
        const parentSignal = callSignal ?? options.signal;
        const combined = combineSignalWithTimeout(parentSignal, timeoutMs);

        try {
          const res = await fetchImpl(provider.buildUrl(ip), {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: combined.signal,
          });

          if (res.status === 429) {
            const retryAfterSec = Number(res.headers.get('retry-after') ?? '');
            const cooldownMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(retryAfterSec * 1000, rateLimitCooldownMs * 3)
                : rateLimitCooldownMs;
            providerCooldownUntil.set(provider.id, now() + cooldownMs);
            continue;
          }

          if (!res.ok) {
            continue;
          }

          const body = (await res.json()) as unknown;
          const parsed = provider.parse(body);
          if (!parsed) {
            continue;
          }

          if (cacheTtlMs > 0) {
            if (ipCache.size >= MAX_IP_CACHE_ENTRIES) {
              const firstKey = ipCache.keys().next().value;
              if (firstKey !== undefined) ipCache.delete(firstKey);
            }
            ipCache.set(ip, { data: parsed, expiresAt: now() + cacheTtlMs });
          }

          return parsed;
        } catch {
          // Timeouts, network errors, and malformed JSON fail over to next provider.
          continue;
        } finally {
          combined.cleanup();
        }
      }

      return undefined;
    },
  };
}

interface PersistedUserLocationsPayload {
  readonly version: 1;
  readonly users: Record<string, StoredUserLocation>;
}

function sanitizeUserKey(rawKey: string): string {
  const cleaned = rawKey.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '_');
  return cleaned || 'default';
}

export class UserLocationStore {
  private loaded = false;
  private users: Record<string, StoredUserLocation> = {};
  private writeQueue: Promise<void> = Promise.resolve();

  public constructor(
    private readonly stateEnv: ExecutionEnvironment,
    private readonly geoClient: GeoIpLookupClient = createGeoIpLookupClient(),
    private readonly now: () => number = Date.now,
  ) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await this.stateEnv.readFile(USER_LOCATIONS_STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUserLocationsPayload>;
      if (parsed && parsed.version === 1 && parsed.users && typeof parsed.users === 'object') {
        const cleanUsers: Record<string, StoredUserLocation> = {};
        for (const [k, v] of Object.entries(parsed.users)) {
          if (!v || typeof v !== 'object') continue;
          const tz = normalizeIanaTimezone(typeof v.timezone === 'string' ? v.timezone : undefined);
          cleanUsers[sanitizeUserKey(k)] = {
            ...(typeof v.city === 'string' && v.city.trim() ? { city: v.city.trim() } : {}),
            ...(typeof v.region === 'string' && v.region.trim() ? { region: v.region.trim() } : {}),
            ...(typeof v.country === 'string' && v.country.trim() ? { country: v.country.trim() } : {}),
            ...(typeof v.countryCode === 'string' && v.countryCode.trim()
              ? { countryCode: v.countryCode.trim().toUpperCase() }
              : {}),
            ...(tz ? { timezone: tz } : {}),
            ...(typeof v.currency === 'string' && v.currency.trim()
              ? { currency: v.currency.trim().toUpperCase() }
              : {}),
            ...(v.source === 'user_stated' || v.source === 'manual_setting' || v.source === 'ip_lookup'
              ? { source: v.source }
              : {}),
            ...(v.ipLookupOptOut === true ? { ipLookupOptOut: true } : {}),
            updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : this.now(),
          };
        }
        this.users = cleanUsers;
      }
    } catch {
      this.users = {};
    }
  }

  private async persist(): Promise<void> {
    const payload: PersistedUserLocationsPayload = {
      version: 1,
      users: this.users,
    };
    this.writeQueue = this.writeQueue.then(async () => {
      await atomicWriteFile(
        this.stateEnv,
        USER_LOCATIONS_STORE_PATH,
        `${JSON.stringify(payload, null, 2)}\n`,
      );
    });
    await this.writeQueue;
  }

  public async getRecord(userKey: string): Promise<StoredUserLocation | undefined> {
    await this.ensureLoaded();
    return this.users[sanitizeUserKey(userKey)];
  }

  /**
   * Saves a location entry for `userKey`.
   * Respects priority (`user_stated > manual_setting > ip_lookup`) unless
   * `forceOverwrite` is true (used by explicit Settings Save).
   */
  public async saveLocation(
    userKey: string,
    input: {
      readonly city?: string;
      readonly region?: string;
      readonly country?: string;
      readonly countryCode?: string;
      readonly timezone?: string;
      readonly currency?: string;
      readonly source: UserLocationSource;
      readonly ipLookupOptOut?: boolean;
    },
    options: { readonly forceOverwrite?: boolean } = {},
  ): Promise<StoredUserLocation> {
    await this.ensureLoaded();
    const key = sanitizeUserKey(userKey);
    const existing = this.users[key];

    const shouldKeepExistingLocation =
      !options.forceOverwrite &&
      existing?.source !== undefined &&
      SOURCE_PRIORITY[existing.source] > SOURCE_PRIORITY[input.source];

    const city = shouldKeepExistingLocation ? existing?.city : input.city?.trim() || undefined;
    const region = shouldKeepExistingLocation ? existing?.region : input.region?.trim() || undefined;
    const country = shouldKeepExistingLocation ? existing?.country : input.country?.trim() || undefined;
    const countryCode = shouldKeepExistingLocation
      ? existing?.countryCode
      : input.countryCode?.trim().toUpperCase() || undefined;
    const normalizedTz = normalizeIanaTimezone(input.timezone);
    const timezone = shouldKeepExistingLocation
      ? existing?.timezone
      : normalizedTz ?? existing?.timezone;
    const resolvedCurrency = resolveCurrencyForCountry(countryCode, input.currency);
    const currency = shouldKeepExistingLocation
      ? existing?.currency
      : resolvedCurrency || undefined;
    const source = shouldKeepExistingLocation ? existing?.source : input.source;

    const ipLookupOptOut =
      input.ipLookupOptOut !== undefined
        ? input.ipLookupOptOut
        : existing?.ipLookupOptOut === true
          ? true
          : undefined;

    const record: StoredUserLocation = {
      ...(city ? { city } : {}),
      ...(region ? { region } : {}),
      ...(country ? { country } : {}),
      ...(countryCode ? { countryCode } : {}),
      ...(timezone ? { timezone } : {}),
      ...(currency ? { currency } : {}),
      ...(source ? { source } : {}),
      ...(ipLookupOptOut ? { ipLookupOptOut: true } : {}),
      updatedAt: this.now(),
    };

    this.users[key] = record;
    await this.persist();
    return record;
  }

  public async setOptOut(userKey: string, optOut: boolean): Promise<StoredUserLocation> {
    await this.ensureLoaded();
    const key = sanitizeUserKey(userKey);
    const existing = this.users[key];

    // If opting out and current location came solely from IP lookup, clear the IP-derived fields.
    const dropIpFields = optOut && existing?.source === 'ip_lookup';
    const next: StoredUserLocation = dropIpFields
      ? {
          ...(optOut ? { ipLookupOptOut: true } : {}),
          updatedAt: this.now(),
        }
      : {
          ...existing,
          ...(optOut ? { ipLookupOptOut: true } : { ipLookupOptOut: false }),
          updatedAt: this.now(),
        };

    if (!next.ipLookupOptOut) {
      const { ipLookupOptOut: _removed, ...rest } = next;
      this.users[key] = { ...rest, updatedAt: this.now() };
    } else {
      this.users[key] = next;
    }

    await this.persist();
    return this.users[key]!;
  }

  public async clearLocation(userKey: string): Promise<StoredUserLocation> {
    await this.ensureLoaded();
    const key = sanitizeUserKey(userKey);
    const existing = this.users[key];
    const preservedOptOut = existing?.ipLookupOptOut === true;
    const cleared: StoredUserLocation = {
      ...(preservedOptOut ? { ipLookupOptOut: true } : {}),
      updatedAt: this.now(),
    };
    this.users[key] = cleared;
    await this.persist();
    return cleared;
  }

  /**
   * Resolves effective per-user location:
   * - Priority: user_stated > manual_setting > ip_lookup.
   * - Only attempts IP lookup when `clientIp` is valid public, `!ipLookupOptOut`,
   *   and no higher-priority location (`user_stated` or `manual_setting`) is saved.
   * - NEVER falls back to phone country codes, server IP, or another user's record.
   */
  public async resolveForUser(params: {
    readonly userKey: string;
    readonly clientIp?: string;
    readonly signal?: AbortSignal;
  }): Promise<EffectiveUserLocation> {
    await this.ensureLoaded();
    const key = sanitizeUserKey(params.userKey);
    let record = this.users[key];

    const optOut = record?.ipLookupOptOut === true;
    const hasHigherPriority =
      record?.source === 'user_stated' || record?.source === 'manual_setting';

    if (!hasHigherPriority && !optOut && params.clientIp && isPublicIp(params.clientIp)) {
      const geo = await this.geoClient.lookup(params.clientIp, params.signal);
      if (geo) {
        record = await this.saveLocation(key, {
          country: geo.country,
          countryCode: geo.countryCode,
          region: geo.region,
          city: geo.city,
          timezone: geo.timezone,
          currency: geo.currency,
          source: 'ip_lookup',
        });
      }
    }

    if (optOut && record?.source === 'ip_lookup') {
      return {
        source: 'none',
        hasExactLocation: false,
        ipLookupOptOut: true,
      };
    }

    const effectiveCurrency = resolveCurrencyForCountry(record?.countryCode, record?.currency);
    const hasExact = hasExactUserLocation(record);
    const effectiveTz = normalizeIanaTimezone(record?.timezone);

    return {
      ...(record?.city ? { city: record.city } : {}),
      ...(record?.region ? { region: record.region } : {}),
      ...(record?.country ? { country: record.country } : {}),
      ...(record?.countryCode ? { countryCode: record.countryCode } : {}),
      ...(effectiveTz ? { timezone: effectiveTz } : {}),
      ...(effectiveCurrency ? { currency: effectiveCurrency } : {}),
      source: record?.source ?? 'none',
      hasExactLocation: hasExact,
      ipLookupOptOut: optOut,
    };
  }
}

export function resolveEffectiveTimezone(
  userTimezone?: string | null,
): string | undefined {
  if (userTimezone === null) return undefined;
  return normalizeIanaTimezone(userTimezone) ?? getConfiguredDefaultTimezone();
}
