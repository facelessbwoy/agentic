/**
 * Timezone and local date/time formatting helpers using standard IANA timezones
 * via `Intl.DateTimeFormat` (daylight-saving aware, zero external dependencies).
 */

export const DEFAULT_USER_TIMEZONE = 'Africa/Kampala';

export function isValidIanaTimezone(tz: string): boolean {
  const cleaned = tz.trim();
  if (!cleaned) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: cleaned });
    return true;
  } catch {
    return false;
  }
}

export function normalizeIanaTimezone(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  const cleaned = tz.trim();
  if (!cleaned) return undefined;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: cleaned });
    const resolved = dtf.resolvedOptions().timeZone;
    return resolved && isValidIanaTimezone(resolved) ? resolved : cleaned;
  } catch {
    return undefined;
  }
}

/**
 * Returns the server's configured default user timezone (`AGENT_DEFAULT_TIMEZONE`
 * env override if valid, otherwise `Africa/Kampala`).
 */
export function getConfiguredDefaultTimezone(): string {
  const envTz = normalizeIanaTimezone(process.env.AGENT_DEFAULT_TIMEZONE);
  if (envTz) return envTz;
  return DEFAULT_USER_TIMEZONE;
}

export interface FormattedLocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** `YYYY-MM-DD` in the target timezone. */
  readonly isoDate: string;
  /** `DD/MM/YY` in the target timezone. */
  readonly ddmmyy: string;
  readonly weekday: string;
  readonly monthName: string;
  readonly hour24: number;
  readonly minute: number;
  readonly second: number;
  /** `HH:mm:ss` (24h) in the target timezone. */
  readonly time24: string;
  /** `h:mm AM/PM` in the target timezone. */
  readonly time12: string;
  /** e.g. `+03:00`, `-04:00`, `Z`. */
  readonly utcOffset: string;
  /** Full ISO 8601 timestamp with numeric UTC offset, e.g. `2026-12-26T14:35:00+03:00`. */
  readonly iso8601WithOffset: string;
}

function getNumericPart(
  parts: Intl.DateTimeFormatPart[],
  type: Intl.DateTimeFormatPartTypes,
): string {
  return parts.find((p) => p.type === type)?.value ?? '';
}

export function formatUtcOffsetMinutes(offsetMinutes: number): string {
  if (offsetMinutes === 0) return '+00:00';
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.round(offsetMinutes));
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function formatTimestampInTimezone(
  timestampMs: number,
  timeZone: string,
): FormattedLocalDateParts {
  const date = new Date(timestampMs);

  const dtf = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'long',
  });
  const parts = dtf.formatToParts(date);
  const yearStr = getNumericPart(parts, 'year').padStart(4, '0');
  const monthStr = getNumericPart(parts, 'month').padStart(2, '0');
  const dayStr = getNumericPart(parts, 'day').padStart(2, '0');
  const hourStrRaw = getNumericPart(parts, 'hour').padStart(2, '0');
  const hourStr = hourStrRaw === '24' ? '00' : hourStrRaw;
  const minuteStr = getNumericPart(parts, 'minute').padStart(2, '0');
  const secondStr = getNumericPart(parts, 'second').padStart(2, '0');
  const weekday = getNumericPart(parts, 'weekday');

  const monthName = new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'long',
  }).format(date);

  const time12 = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  // Compute exact UTC offset at this instant in the target IANA zone (DST-accurate).
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  const hour24 = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minuteStr, 10);
  const second = Number.parseInt(secondStr, 10);

  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour24, minute, second);
  const truncatedInstantMs = Math.floor(timestampMs / 1000) * 1000;
  const offsetMinutes = Math.round((wallAsUtcMs - truncatedInstantMs) / 60_000);
  const utcOffset = formatUtcOffsetMinutes(offsetMinutes);

  const isoDate = `${yearStr}-${monthStr}-${dayStr}`;
  const ddmmyy = `${dayStr}/${monthStr}/${yearStr.slice(-2)}`;
  const time24 = `${hourStr}:${minuteStr}:${secondStr}`;
  const iso8601WithOffset = `${isoDate}T${time24}${utcOffset}`;

  return {
    year,
    month,
    day,
    isoDate,
    ddmmyy,
    weekday,
    monthName,
    hour24,
    minute,
    second,
    time24,
    time12,
    utcOffset,
    iso8601WithOffset,
  };
}
