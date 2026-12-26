import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import { formatTimestampInTimezone, normalizeIanaTimezone } from '../../../utils/timezone.js';
import { GET_TIME_TOOL_NAME, GET_TIME_TOOL_PROMPT } from './prompt.js';
import { getTimeToolSchema, type GetTimeToolInput } from './schema.js';

export const DEFAULT_GEOCODE_TIMEOUT_MS = 2_500;
const DEFAULT_GEOCODE_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_GEOCODE_CACHE_ENTRIES = 500;

export interface GeocodedPlaceCandidate {
  readonly name: string;
  readonly admin1?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly timezone: string;
  readonly population?: number;
  readonly featureCode?: string;
}

export interface GetTimeCandidateResult {
  readonly resolvedPlace: string;
  readonly ianaTimezone: string;
  readonly iso8601WithOffset: string;
  readonly time: string;
  readonly utcOffset: string;
}

export interface GetTimeToolOutput {
  readonly resolvedPlace?: string;
  readonly ianaTimezone?: string;
  readonly iso8601WithOffset?: string;
  readonly date?: string;
  readonly isoDate?: string;
  readonly weekday?: string;
  readonly time?: string;
  readonly utcOffset?: string;
  readonly ambiguous?: boolean;
  readonly candidates?: readonly GetTimeCandidateResult[];
  readonly source: 'iana' | 'open-meteo' | 'multi-timezone-country';
}

export interface CreateGetTimeToolOptions {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly geocode?: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<readonly GeocodedPlaceCandidate[]>;
}

const VAGUE_PLACEHOLDERS = new Set([
  'here',
  'there',
  'local',
  'locally',
  'my location',
  'my city',
  'current location',
  'user location',
  'unknown',
  'now',
  'today',
  'home',
  'where i am',
]);

interface MultiTimezoneZoneOption {
  readonly place: string;
  readonly timezone: string;
}

interface MultiTimezoneCountryInfo {
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly zones: readonly MultiTimezoneZoneOption[];
}

const MULTI_TIMEZONE_COUNTRIES: readonly MultiTimezoneCountryInfo[] = [
  {
    canonicalName: 'United States',
    aliases: ['us', 'usa', 'u.s.', 'u.s.a.', 'united states', 'united states of america', 'america'],
    zones: [
      { place: 'New York, NY (Eastern)', timezone: 'America/New_York' },
      { place: 'Chicago, IL (Central)', timezone: 'America/Chicago' },
      { place: 'Denver, CO (Mountain)', timezone: 'America/Denver' },
      { place: 'Los Angeles, CA (Pacific)', timezone: 'America/Los_Angeles' },
      { place: 'Anchorage, AK (Alaska)', timezone: 'America/Anchorage' },
      { place: 'Honolulu, HI (Hawaii)', timezone: 'Pacific/Honolulu' },
    ],
  },
  {
    canonicalName: 'Canada',
    aliases: ['ca', 'canada'],
    zones: [
      { place: 'St. John\'s, NL (Newfoundland)', timezone: 'America/St_Johns' },
      { place: 'Halifax, NS (Atlantic)', timezone: 'America/Halifax' },
      { place: 'Toronto, ON (Eastern)', timezone: 'America/Toronto' },
      { place: 'Winnipeg, MB (Central)', timezone: 'America/Winnipeg' },
      { place: 'Edmonton, AB (Mountain)', timezone: 'America/Edmonton' },
      { place: 'Vancouver, BC (Pacific)', timezone: 'America/Vancouver' },
    ],
  },
  {
    canonicalName: 'Australia',
    aliases: ['au', 'aus', 'australia'],
    zones: [
      { place: 'Sydney, NSW (Eastern)', timezone: 'Australia/Sydney' },
      { place: 'Adelaide, SA (Central)', timezone: 'Australia/Adelaide' },
      { place: 'Perth, WA (Western)', timezone: 'Australia/Perth' },
    ],
  },
  {
    canonicalName: 'Brazil',
    aliases: ['br', 'brazil', 'brasil'],
    zones: [
      { place: 'Sao Paulo (Brasilia Time)', timezone: 'America/Sao_Paulo' },
      { place: 'Manaus (Amazon Time)', timezone: 'America/Manaus' },
      { place: 'Rio Branco (Acre Time)', timezone: 'America/Rio_Branco' },
    ],
  },
  {
    canonicalName: 'Russia',
    aliases: ['ru', 'russia', 'russian federation'],
    zones: [
      { place: 'Kaliningrad (UTC+02)', timezone: 'Europe/Kaliningrad' },
      { place: 'Moscow (UTC+03)', timezone: 'Europe/Moscow' },
      { place: 'Yekaterinburg (UTC+05)', timezone: 'Asia/Yekaterinburg' },
      { place: 'Novosibirsk (UTC+07)', timezone: 'Asia/Novosibirsk' },
      { place: 'Vladivostok (UTC+10)', timezone: 'Asia/Vladivostok' },
    ],
  },
  {
    canonicalName: 'Mexico',
    aliases: ['mx', 'mexico'],
    zones: [
      { place: 'Mexico City (Central)', timezone: 'America/Mexico_City' },
      { place: 'Cancun (Eastern)', timezone: 'America/Cancun' },
      { place: 'Tijuana (Pacific)', timezone: 'America/Tijuana' },
    ],
  },
  {
    canonicalName: 'Indonesia',
    aliases: ['id', 'indonesia'],
    zones: [
      { place: 'Jakarta (WIB, Western)', timezone: 'Asia/Jakarta' },
      { place: 'Makassar (WITA, Central)', timezone: 'Asia/Makassar' },
      { place: 'Jayapura (WIT, Eastern)', timezone: 'Asia/Jayapura' },
    ],
  },
];

const COUNTRY_QUALIFIER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  uk: ['united kingdom', 'gb', 'uk', 'england', 'scotland', 'wales'],
  gb: ['united kingdom', 'gb', 'uk'],
  'united kingdom': ['united kingdom', 'gb', 'uk'],
  us: ['united states', 'us', 'usa'],
  usa: ['united states', 'us', 'usa'],
  'united states': ['united states', 'us', 'usa'],
  uae: ['united arab emirates', 'ae', 'uae'],
  drc: ['democratic republic of the congo', 'cd', 'congo'],
};

function isExplicitIanaZoneInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === 'UTC' || upper === 'GMT' || upper === 'ETC/UTC' || upper === 'ETC/GMT') {
    return upper === 'GMT' ? 'GMT' : 'UTC';
  }
  if (!trimmed.includes('/')) {
    return undefined;
  }
  return normalizeIanaTimezone(trimmed);
}

function matchMultiTimezoneCountry(raw: string): MultiTimezoneCountryInfo | undefined {
  const norm = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return MULTI_TIMEZONE_COUNTRIES.find((c) => c.aliases.includes(norm));
}

function matchCountryCodeMultiTimezone(countryCode?: string): MultiTimezoneCountryInfo | undefined {
  if (!countryCode) return undefined;
  const cc = countryCode.trim().toLowerCase();
  return MULTI_TIMEZONE_COUNTRIES.find((c) => c.aliases[0] === cc);
}

function qualifierMatches(candidate: GeocodedPlaceCandidate, rawQualifier: string): boolean {
  const q = rawQualifier.trim().toLowerCase();
  if (!q) return true;
  const aliases = COUNTRY_QUALIFIER_ALIASES[q] ?? [q];
  const haystacks = [
    candidate.country?.toLowerCase() ?? '',
    candidate.countryCode?.toLowerCase() ?? '',
    candidate.admin1?.toLowerCase() ?? '',
  ];
  return aliases.some((alias) =>
    haystacks.some((h) => h === alias || (alias.length > 2 && h.includes(alias))),
  );
}

function formatCandidatePlace(c: GeocodedPlaceCandidate): string {
  const parts: string[] = [c.name];
  if (c.admin1 && c.admin1.toLowerCase() !== c.name.toLowerCase()) {
    parts.push(c.admin1);
  }
  if (c.country && c.country.toLowerCase() !== c.name.toLowerCase()) {
    parts.push(c.country);
  }
  return parts.join(', ');
}

function selectSignificantDistinctTimezoneCandidates(
  candidates: readonly GeocodedPlaceCandidate[],
): GeocodedPlaceCandidate[] {
  const withValidTz = candidates.filter((c) => Boolean(normalizeIanaTimezone(c.timezone)));
  if (withValidTz.length <= 1) return withValidTz;

  const sorted = [...withValidTz].sort((a, b) => (b.population ?? 0) - (a.population ?? 0));
  const topPop = sorted[0]?.population ?? 0;

  // Deduplicate by IANA timezone keeping highest-population representative per zone.
  const byZone = new Map<string, GeocodedPlaceCandidate>();
  for (const c of sorted) {
    const tz = normalizeIanaTimezone(c.timezone)!;
    if (!byZone.has(tz)) {
      byZone.set(tz, { ...c, timezone: tz });
    }
  }
  const uniqueZoneCandidates = Array.from(byZone.values());
  if (uniqueZoneCandidates.length <= 1) {
    return uniqueZoneCandidates;
  }

  // If the top city is overwhelmingly larger than smaller towns (e.g. Tokyo / Kampala / London),
  // resolve cleanly instead of asking the user to disambiguate tiny towns.
  const significant = uniqueZoneCandidates.filter((c, idx) => {
    if (idx === 0) return true;
    if (topPop === 0) return true;
    const pop = c.population ?? 0;
    return pop >= Math.max(20_000, topPop * 0.2);
  });

  return significant;
}

async function fetchOpenMeteoCandidates(
  searchName: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<GeocodedPlaceCandidate[]> {
  const apiKey = process.env.OPEN_METEO_API_KEY?.trim();
  const baseUrl = apiKey
    ? 'https://customer-api.open-meteo.com/v1/search'
    : 'https://geocoding-api.open-meteo.com/v1/search';

  const url = new URL(baseUrl);
  url.searchParams.set('name', searchName);
  url.searchParams.set('count', '10');
  url.searchParams.set('language', 'en');
  url.searchParams.set('format', 'json');
  if (apiKey) {
    url.searchParams.set('apikey', apiKey);
  }

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (!res.ok) {
    throw new Error(`Geocoding service responded with HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    results?: Array<{
      name?: string;
      admin1?: string;
      country?: string;
      country_code?: string;
      timezone?: string;
      population?: number;
      feature_code?: string;
    }>;
  };

  if (!Array.isArray(data.results)) {
    return [];
  }

  const out: GeocodedPlaceCandidate[] = [];
  for (const row of data.results) {
    if (typeof row.name !== 'string' || typeof row.timezone !== 'string') continue;
    const validTz = normalizeIanaTimezone(row.timezone);
    if (!validTz) continue;
    out.push({
      name: row.name,
      admin1: typeof row.admin1 === 'string' ? row.admin1 : undefined,
      country: typeof row.country === 'string' ? row.country : undefined,
      countryCode: typeof row.country_code === 'string' ? row.country_code : undefined,
      timezone: validTz,
      population: typeof row.population === 'number' ? row.population : undefined,
      featureCode: typeof row.feature_code === 'string' ? row.feature_code : undefined,
    });
  }
  return out;
}

function combineAbortSignals(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void; readonly didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Geocoding request timed out after ${timeoutMs}ms.`));
  }, timeoutMs);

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
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (onParentAbort && parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function buildResolvedResult(
  resolvedPlace: string,
  ianaTimezone: string,
  nowMs: number,
  source: GetTimeToolOutput['source'],
): ToolExecutionResult<GetTimeToolOutput> {
  const formatted = formatTimestampInTimezone(nowMs, ianaTimezone);
  const humanDate = `${formatted.weekday}, ${String(formatted.day).padStart(2, '0')} ${formatted.monthName} ${formatted.year}`;
  const humanTime = `${formatted.time12} (${formatted.time24})`;
  const utcOffsetLabel = `UTC${formatted.utcOffset}`;

  const output: GetTimeToolOutput = {
    resolvedPlace,
    ianaTimezone,
    iso8601WithOffset: formatted.iso8601WithOffset,
    date: humanDate,
    isoDate: formatted.isoDate,
    weekday: formatted.weekday,
    time: humanTime,
    utcOffset: utcOffsetLabel,
    source,
  };

  const text = [
    `Place: ${resolvedPlace}`,
    `Timezone: ${ianaTimezone} (${utcOffsetLabel})`,
    `Time: ${humanTime}`,
    `Date: ${humanDate} (${formatted.isoDate})`,
    `Weekday: ${formatted.weekday}`,
    `ISO 8601: ${formatted.iso8601WithOffset}`,
  ].join('\n');

  return {
    content: text,
    data: output,
    metadata: {
      source,
      ianaTimezone,
      resolvedPlace,
    },
  };
}

function buildAmbiguousResult(
  location: string,
  zones: readonly { readonly place: string; readonly timezone: string }[],
  nowMs: number,
  source: GetTimeToolOutput['source'],
): ToolExecutionResult<GetTimeToolOutput> {
  const candidates: GetTimeCandidateResult[] = zones.slice(0, 6).map((z) => {
    const f = formatTimestampInTimezone(nowMs, z.timezone);
    return {
      resolvedPlace: z.place,
      ianaTimezone: z.timezone,
      iso8601WithOffset: f.iso8601WithOffset,
      time: `${f.time12} (${f.weekday}, ${f.isoDate})`,
      utcOffset: `UTC${f.utcOffset}`,
    };
  });

  const lines = [
    `Multiple timezones match "${location}". Ask the user which city/region they mean or choose from conversation context (never guess blindly):`,
    ...candidates.map(
      (c, i) =>
        `${i + 1}. ${c.resolvedPlace} — ${c.ianaTimezone} (${c.utcOffset}): ${c.time}`,
    ),
  ];

  return {
    content: lines.join('\n'),
    data: {
      ambiguous: true,
      candidates,
      source,
    },
    metadata: {
      ambiguous: true,
      candidateCount: candidates.length,
      source,
    },
  };
}

export function createGetTimeTool(
  options: CreateGetTimeToolOptions = {},
): AgentTool<GetTimeToolInput, GetTimeToolOutput> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEOCODE_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_GEOCODE_CACHE_TTL_MS;

  const cache = new Map<
    string,
    { readonly candidates: readonly GeocodedPlaceCandidate[]; readonly expiresAt: number }
  >();

  return {
    name: GET_TIME_TOOL_NAME,
    description: GET_TIME_TOOL_PROMPT,
    inputSchema: getTimeToolSchema,
    isReadOnly: true,
    isConcurrencySafe: () => true,

    async execute(input, context): Promise<ToolExecutionResult<GetTimeToolOutput>> {
      const location = input.location.trim();
      const description = input.description.trim();

      if (!location || !description) {
        return {
          content: 'Error: Both non-empty "location" and "description" are required.',
          isError: true,
        };
      }

      const normalizedLoc = location.toLowerCase().replace(/\s+/g, ' ');
      if (VAGUE_PLACEHOLDERS.has(normalizedLoc)) {
        return {
          content: `Invalid location "${location}". Provide a specific city, region, country, or IANA timezone (e.g. "Kampala, Uganda" or "Africa/Kampala"). If unknown, ask the user which city they are in.`,
          isError: true,
        };
      }

      context.onProgress?.(description);

      const getNow = options.now ?? context.now ?? Date.now;
      const nowMs = getNow();

      // 1. Direct IANA timezone fast path (zero network call).
      const directIana = isExplicitIanaZoneInput(location);
      if (directIana) {
        return buildResolvedResult(directIana, directIana, nowMs, 'iana');
      }

      // 2. Explicit whole-country query for a multi-timezone country -> return candidate zones.
      const multiCountry = matchMultiTimezoneCountry(location);
      if (multiCountry) {
        return buildAmbiguousResult(
          multiCountry.canonicalName,
          multiCountry.zones,
          nowMs,
          'multi-timezone-country',
        );
      }

      // 3. Place-name lookup with cache + bounded timeout.
      const cached = cache.get(normalizedLoc);
      let candidates: readonly GeocodedPlaceCandidate[] | undefined;

      if (cached && nowMs < cached.expiresAt) {
        candidates = cached.candidates;
      } else {
        const parts = location
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        const searchName = parts[0] ?? location;
        const qualifiers = parts.slice(1);

        const combined = combineAbortSignals(context.signal, timeoutMs);
        try {
          const lookupFn = options.geocode
            ? options.geocode
            : (q: string, sig?: AbortSignal) => fetchOpenMeteoCandidates(q, fetchImpl, sig);

          let rawCandidates = await lookupFn(searchName, combined.signal);
          if (rawCandidates.length === 0 && searchName !== location) {
            rawCandidates = await lookupFn(location, combined.signal);
          }

          if (qualifiers.length > 0 && rawCandidates.length > 0) {
            const filtered = rawCandidates.filter((c) =>
              qualifiers.every((q) => qualifierMatches(c, q)),
            );
            candidates = filtered;
          } else {
            candidates = rawCandidates;
          }

          if (candidates.length > 0 && cacheTtlMs > 0) {
            if (cache.size >= MAX_GEOCODE_CACHE_ENTRIES) {
              const firstKey = cache.keys().next().value;
              if (firstKey !== undefined) cache.delete(firstKey);
            }
            cache.set(normalizedLoc, {
              candidates,
              expiresAt: nowMs + cacheTtlMs,
            });
          }
        } catch (err) {
          const reason = combined.didTimeout()
            ? `lookup timed out after ${timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);
          return {
            content: `Error: Unable to resolve timezone for "${location}" (${reason}). Do not guess or fall back to UTC.`,
            isError: true,
          };
        } finally {
          combined.cleanup();
        }
      }

      if (!candidates || candidates.length === 0) {
        return {
          content: `Error: Could not find a timezone for "${location}". Ask the user for a valid city/country name or IANA timezone (do not guess).`,
          isError: true,
        };
      }

      const first = candidates[0]!;
      // If Open-Meteo resolved the query to an entire multi-timezone country record
      if (first.featureCode === 'PCLI') {
        const countryInfo = matchCountryCodeMultiTimezone(first.countryCode);
        if (countryInfo) {
          return buildAmbiguousResult(
            countryInfo.canonicalName,
            countryInfo.zones,
            nowMs,
            'multi-timezone-country',
          );
        }
      }

      const distinctSignificant = selectSignificantDistinctTimezoneCandidates(candidates);
      if (distinctSignificant.length > 1) {
        return buildAmbiguousResult(
          location,
          distinctSignificant.map((c) => ({
            place: formatCandidatePlace(c),
            timezone: c.timezone,
          })),
          nowMs,
          'open-meteo',
        );
      }

      const chosen = distinctSignificant[0] ?? first;
      return buildResolvedResult(
        formatCandidatePlace(chosen),
        chosen.timezone,
        nowMs,
        'open-meteo',
      );
    },
  };
}

export const getTimeTool = createGetTimeTool();

export {
  GET_TIME_TOOL_NAME,
  GET_TIME_TOOL_PROMPT,
  getTimeToolSchema,
};
export type { GetTimeToolInput };
