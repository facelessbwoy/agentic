/**
 * Privacy-preserving per-user location & timezone endpoints:
 * - `GET    /v1/location`
 * - `PUT    /v1/location`
 * - `DELETE /v1/location`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PromptUserLocation } from '../../../prompts/defaults.js';
import {
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from '../../../utils/timezone.js';
import {
  extractClientIp,
  hasExactUserLocation,
  resolveCurrencyForCountry,
  type EffectiveUserLocation,
  type UserLocationSource,
} from '../../../utils/userLocation.js';
import { ApiHttpError, readJsonBody, sendJson } from '../middleware.js';
import type { AgentApiServiceContext } from '../types.js';

export const LOCATION_PRIVACY_NOTICE =
  'When no manual location is saved, your public IP address may be sent to third-party geolocation providers (freeipapi.com, geojs.io, ipapi.is, ipquery.io, api.ip.sb) to infer approximate city, currency, and timezone. Your raw IP address is never logged or saved on disk, and you can edit, clear, or disable automatic IP lookup anytime.';

interface UpdateLocationBody {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly timezone?: string;
  readonly currency?: string;
  readonly ipLookupOptOut?: boolean;
  readonly source?: UserLocationSource;
}

export function resolveHttpUserKey(
  req: IncomingMessage,
  bodyUser?: string,
): string {
  const headerRaw = req.headers['x-user-id'];
  const headerVal = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
  if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
    return `user:${headerVal.trim().slice(0, 120)}`;
  }
  if (typeof bodyUser === 'string' && bodyUser.trim().length > 0) {
    return `user:${bodyUser.trim().slice(0, 120)}`;
  }
  return 'web:owner';
}

export async function resolveTurnLocationForHttp(params: {
  readonly req: IncomingMessage;
  readonly ctx: AgentApiServiceContext;
  readonly bodyUser?: string;
  readonly isGroup?: boolean;
}): Promise<{
  readonly userTimezone?: string;
  readonly userLocation?: PromptUserLocation;
}> {
  if (params.isGroup) {
    return {};
  }
  const userKey = resolveHttpUserKey(params.req, params.bodyUser);
  const clientIp = extractClientIp(params.req);
  const effective = await params.ctx.engine.locationStore
    ?.resolveForUser({ userKey, clientIp })
    .catch(() => undefined);
  if (!effective) {
    return {};
  }
  const userLocation: PromptUserLocation | undefined = effective.hasExactLocation
    ? {
        city: effective.city,
        region: effective.region,
        country: effective.country,
        countryCode: effective.countryCode,
        currency: effective.currency,
        timezone: effective.timezone,
      }
    : undefined;
  return {
    userTimezone: effective.timezone,
    userLocation,
  };
}

function formatLocationResponse(effective: EffectiveUserLocation) {
  return {
    location: {
      city: effective.city ?? '',
      region: effective.region ?? '',
      country: effective.country ?? '',
      countryCode: effective.countryCode ?? '',
      timezone: effective.timezone ?? '',
      currency: effective.currency ?? '',
      source: effective.source,
      hasExactLocation: effective.hasExactLocation,
    },
    effectiveTimezone: effective.timezone ?? getConfiguredDefaultTimezone(),
    ipLookupOptOut: effective.ipLookupOptOut,
    privacyNotice: LOCATION_PRIVACY_NOTICE,
  };
}

function cleanOptionalField(value: unknown, fieldName: string, maxLen = 120): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ApiHttpError(400, `"${fieldName}" must be a string.`, {
      param: fieldName,
    });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new ApiHttpError(400, `"${fieldName}" must be at most ${maxLen} characters.`, {
      param: fieldName,
    });
  }
  return trimmed;
}

export async function handleGetLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const userKey = resolveHttpUserKey(req);
  const clientIp = extractClientIp(req);
  const effective = await ctx.engine.locationStore.resolveForUser({
    userKey,
    clientIp,
  });

  sendJson(res, 200, formatLocationResponse(effective), corsHeaders);
}

export async function handleUpdateLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readJsonBody<UpdateLocationBody>(req, ctx.maxBodyBytes);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiHttpError(400, 'Request body must be a JSON object.');
  }

  const userKey = resolveHttpUserKey(req);
  const city = cleanOptionalField(body.city, 'city');
  const region = cleanOptionalField(body.region, 'region');
  const country = cleanOptionalField(body.country, 'country');
  const countryCodeRaw = cleanOptionalField(body.countryCode, 'countryCode', 8);
  const timezoneRaw = cleanOptionalField(body.timezone, 'timezone', 80);
  const currencyRaw = cleanOptionalField(body.currency, 'currency', 8);

  if (body.ipLookupOptOut !== undefined && typeof body.ipLookupOptOut !== 'boolean') {
    throw new ApiHttpError(400, '"ipLookupOptOut" must be a boolean.', {
      param: 'ipLookupOptOut',
    });
  }

  let countryCode: string | undefined;
  if (countryCodeRaw !== undefined && countryCodeRaw.length > 0) {
    if (!/^[A-Za-z]{2}$/.test(countryCodeRaw)) {
      throw new ApiHttpError(400, '"countryCode" must be a 2-letter ISO code (e.g. "UG", "US").', {
        param: 'countryCode',
      });
    }
    countryCode = countryCodeRaw.toUpperCase();
  }

  let timezone: string | undefined;
  if (timezoneRaw !== undefined && timezoneRaw.length > 0) {
    const normalized = normalizeIanaTimezone(timezoneRaw);
    if (!normalized) {
      throw new ApiHttpError(400, `Invalid IANA timezone "${timezoneRaw}".`, {
        param: 'timezone',
        code: 'invalid_timezone',
      });
    }
    timezone = normalized;
  }

  let currency: string | undefined;
  if (currencyRaw !== undefined && currencyRaw.length > 0) {
    if (!/^[A-Za-z]{3}$/.test(currencyRaw)) {
      throw new ApiHttpError(400, '"currency" must be a 3-letter ISO code (e.g. "UGX", "USD").', {
        param: 'currency',
      });
    }
    currency = currencyRaw.toUpperCase();
  }

  const hasLocationFields =
    city !== undefined ||
    region !== undefined ||
    country !== undefined ||
    countryCodeRaw !== undefined ||
    timezoneRaw !== undefined ||
    currencyRaw !== undefined;

  if (hasLocationFields) {
    const source: UserLocationSource =
      body.source === 'user_stated' ? 'user_stated' : 'manual_setting';
    const hasAnyValue = Boolean(
      city || region || country || countryCode || timezone || currency,
    );
    if (!hasAnyValue) {
      await ctx.engine.locationStore.clearLocation(userKey);
      if (body.ipLookupOptOut !== undefined) {
        await ctx.engine.locationStore.setOptOut(userKey, body.ipLookupOptOut);
      }
    } else {
      await ctx.engine.locationStore.saveLocation(
        userKey,
        {
          city: city || undefined,
          region: region || undefined,
          country: country || undefined,
          countryCode,
          timezone,
          currency: resolveCurrencyForCountry(countryCode, currency) || undefined,
          source,
          ipLookupOptOut: body.ipLookupOptOut,
        },
        { forceOverwrite: true },
      );
    }
  } else if (body.ipLookupOptOut !== undefined) {
    await ctx.engine.locationStore.setOptOut(userKey, body.ipLookupOptOut);
  }

  const clientIp =
    !hasLocationFields && body.ipLookupOptOut === false
      ? extractClientIp(req)
      : undefined;
  const updated = await ctx.engine.locationStore.resolveForUser({
    userKey,
    clientIp,
  });

  sendJson(res, 200, formatLocationResponse(updated), corsHeaders);
}

export async function handleDeleteLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentApiServiceContext,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const userKey = resolveHttpUserKey(req);
  const cleared = await ctx.engine.locationStore.clearLocation(userKey);
  const effective: EffectiveUserLocation = {
    source: 'none',
    hasExactLocation: hasExactUserLocation(cleared),
    ipLookupOptOut: cleared.ipLookupOptOut === true,
  };

  sendJson(res, 200, formatLocationResponse(effective), corsHeaders);
}
