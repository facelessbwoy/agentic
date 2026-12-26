/**
 * Claude Code–style image inspection, EXIF auto-orientation, resizing, and
 * iterative compression pipeline for multimodal LLM vision inputs.
 *
 * Limits mirror `src/constants/apiLimits.ts` & `src/utils/imageValidation.ts`:
 * - Max dimensions: 2000 × 2000 px (`IMAGE_MAX_WIDTH` / `IMAGE_MAX_HEIGHT`)
 * - Max API base64 size: 5 MB string length (`API_IMAGE_MAX_BASE64_SIZE`)
 * - Target raw bytes: ~3.75 MB (`IMAGE_TARGET_RAW_BYTES`)
 * - Max raw input accepted for processing: 20 MB (`MAX_INPUT_IMAGE_BYTES`)
 */

import { detectMagicSignature } from '../api/service/fileMagic.js';
import { API_IMAGE_MAX_BASE64_SIZE } from '../prompts/attachments.js';
import type { ImageMediaType } from '../types/messages.js';

export const IMAGE_MAX_WIDTH = 2_000;
export const IMAGE_MAX_HEIGHT = 2_000;
export const IMAGE_TARGET_RAW_BYTES = 3_750_000;
export const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;

export const IMAGE_EXT_BY_MIME: Readonly<Record<ImageMediaType, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const JPEG_QUALITY_STEPS = [85, 75, 60, 45, 35] as const;
const WEBP_QUALITY_STEPS = [85, 75, 60, 45, 35] as const;
const FALLBACK_DIMENSIONS = [1_600, 1_280, 1_024, 768] as const;

type SharpFactory = typeof import('sharp').default;

let cachedSharp: SharpFactory | null | undefined;

async function loadSharp(): Promise<SharpFactory | null> {
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    const mod = await import('sharp');
    const candidate =
      typeof mod.default === 'function' ? mod.default : (mod as unknown as SharpFactory);
    cachedSharp = typeof candidate === 'function' ? candidate : null;
    return cachedSharp;
  } catch {
    cachedSharp = null;
    return null;
  }
}

export interface ImageProcessingOptions {
  readonly hintMimeType?: ImageMediaType;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly maxBase64Bytes?: number;
  /** Allow converting PNG/GIF to WebP/JPEG when still over budget after resizing. Defaults to true. */
  readonly allowFormatConversion?: boolean;
}

export interface ProcessedImageSuccess {
  readonly ok: true;
  readonly data: Buffer;
  readonly base64: string;
  readonly mimeType: ImageMediaType;
  readonly originalMimeType: ImageMediaType;
  readonly width?: number;
  readonly height?: number;
  readonly originalWidth?: number;
  readonly originalHeight?: number;
  readonly originalBytes: number;
  readonly processedBytes: number;
  readonly base64Bytes: number;
  readonly resized: boolean;
  readonly compressed: boolean;
  readonly formatChanged: boolean;
  readonly animated: boolean;
}

export interface ProcessedImageFailure {
  readonly ok: false;
  readonly code:
    | 'empty_image'
    | 'input_too_large'
    | 'invalid_image_magic'
    | 'decode_failed'
    | 'exceeds_api_limit';
  readonly message: string;
}

export type ImageProcessingResult = ProcessedImageSuccess | ProcessedImageFailure;

function base64LengthForBytes(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatKBOrMB(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return formatMB(bytes);
}

/**
 * Produces a concise summary string for tool outputs and `<system-reminder>` blocks.
 */
export function formatImageProcessingSummary(result: ProcessedImageSuccess): string {
  const parts: string[] = [result.mimeType];
  if (result.width && result.height) {
    const dimText =
      result.resized && result.originalWidth && result.originalHeight
        ? `${result.width}x${result.height} (resized from ${result.originalWidth}x${result.originalHeight})`
        : `${result.width}x${result.height}`;
    parts.push(dimText);
  }
  const sizeText = result.compressed
    ? `${formatKBOrMB(result.processedBytes)} (compressed from ${formatKBOrMB(result.originalBytes)})`
    : formatKBOrMB(result.processedBytes);
  parts.push(sizeText);
  if (result.formatChanged) {
    parts.push(`converted from ${result.originalMimeType}`);
  }
  if (result.animated) {
    parts.push('animated');
  }
  return parts.join(', ');
}

/**
 * Validates magic bytes, auto-orients EXIF, resizes oversized images to fit
 * within `2000×2000`, and iteratively compresses until base64 length fits
 * under the 5 MB API ceiling so multimodal models receive images reliably.
 */
export async function processImageForModel(
  input: Buffer,
  options: ImageProcessingOptions = {},
): Promise<ImageProcessingResult> {
  if (!input || input.byteLength === 0) {
    return {
      ok: false,
      code: 'empty_image',
      message: 'Image buffer is empty.',
    };
  }

  if (input.byteLength > MAX_INPUT_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'input_too_large',
      message: `Image size (${formatMB(input.byteLength)}) exceeds the ${formatMB(MAX_INPUT_IMAGE_BYTES)} processing limit.`,
    };
  }

  const detected = detectMagicSignature(input);
  if (detected.kind !== 'image') {
    return {
      ok: false,
      code: 'invalid_image_magic',
      message: 'File contents do not match valid PNG, JPEG, WebP, or GIF image magic bytes.',
    };
  }

  const originalMimeType = detected.mimeType;
  const maxWidth = options.maxWidth ?? IMAGE_MAX_WIDTH;
  const maxHeight = options.maxHeight ?? IMAGE_MAX_HEIGHT;
  const maxBase64Bytes = options.maxBase64Bytes ?? API_IMAGE_MAX_BASE64_SIZE;
  const allowFormatConversion = options.allowFormatConversion !== false;

  const sharp = await loadSharp();
  if (!sharp) {
    const b64Len = base64LengthForBytes(input.byteLength);
    if (b64Len > maxBase64Bytes) {
      return {
        ok: false,
        code: 'exceeds_api_limit',
        message: `Image base64 size (${formatMB(b64Len)}) exceeds API limit (${formatMB(maxBase64Bytes)}) and sharp is unavailable to resize it.`,
      };
    }
    const base64 = input.toString('base64');
    return {
      ok: true,
      data: input,
      base64,
      mimeType: originalMimeType,
      originalMimeType,
      originalBytes: input.byteLength,
      processedBytes: input.byteLength,
      base64Bytes: base64.length,
      resized: false,
      compressed: false,
      formatChanged: false,
      animated: false,
    };
  }

  let metadata: import('sharp').Metadata;
  try {
    metadata = await sharp(input, { animated: originalMimeType === 'image/gif' }).metadata();
  } catch (err) {
    const b64Len = base64LengthForBytes(input.byteLength);
    if (b64Len <= maxBase64Bytes) {
      const base64 = input.toString('base64');
      return {
        ok: true,
        data: input,
        base64,
        mimeType: originalMimeType,
        originalMimeType,
        originalBytes: input.byteLength,
        processedBytes: input.byteLength,
        base64Bytes: base64.length,
        resized: false,
        compressed: false,
        formatChanged: false,
        animated: false,
      };
    }
    return {
      ok: false,
      code: 'decode_failed',
      message: `Failed to decode image: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rawWidth = metadata.width ?? 0;
  const rawHeight = metadata.height ?? 0;
  // Account for EXIF orientation tags 5-8 which swap width & height after auto-rotate.
  const swapsAxes =
    metadata.orientation === 5 ||
    metadata.orientation === 6 ||
    metadata.orientation === 7 ||
    metadata.orientation === 8;
  const originalWidth = swapsAxes ? rawHeight : rawWidth;
  const originalHeight = swapsAxes ? rawWidth : rawHeight;
  const animated = (metadata.pages ?? 1) > 1;
  const needsOrientationFix = (metadata.orientation ?? 1) > 1;
  const fitsDimensions =
    originalWidth > 0 &&
    originalHeight > 0 &&
    originalWidth <= maxWidth &&
    originalHeight <= maxHeight;
  const fitsSize = base64LengthForBytes(input.byteLength) <= maxBase64Bytes;

  // Fast path: keep original untouched when already within limits (preserves animated GIFs & lossless PNGs).
  if (fitsDimensions && fitsSize && !needsOrientationFix) {
    const base64 = input.toString('base64');
    return {
      ok: true,
      data: input,
      base64,
      mimeType: originalMimeType,
      originalMimeType,
      width: originalWidth || undefined,
      height: originalHeight || undefined,
      originalWidth: originalWidth || undefined,
      originalHeight: originalHeight || undefined,
      originalBytes: input.byteLength,
      processedBytes: input.byteLength,
      base64Bytes: base64.length,
      resized: false,
      compressed: false,
      formatChanged: false,
      animated,
    };
  }

  const makeResult = (
    buf: Buffer,
    mimeType: ImageMediaType,
    width: number | undefined,
    height: number | undefined,
  ): ProcessedImageSuccess => {
    const base64 = buf.toString('base64');
    const resized =
      Boolean(width && height && originalWidth && originalHeight) &&
      (width! < originalWidth || height! < originalHeight);
    return {
      ok: true,
      data: buf,
      base64,
      mimeType,
      originalMimeType,
      width,
      height,
      originalWidth: originalWidth || undefined,
      originalHeight: originalHeight || undefined,
      originalBytes: input.byteLength,
      processedBytes: buf.byteLength,
      base64Bytes: base64.length,
      resized,
      compressed: buf.byteLength < input.byteLength,
      formatChanged: mimeType !== originalMimeType,
      animated: animated && mimeType === 'image/gif',
    };
  };

  const tryEncode = async (
    targetEdge: number,
    mimeType: ImageMediaType,
    quality?: number,
    palette = false,
  ): Promise<{ data: Buffer; width: number; height: number } | null> => {
    try {
      const boundW = Math.min(maxWidth, targetEdge);
      const boundH = Math.min(maxHeight, targetEdge);
      let pipeline = sharp(input, { animated: mimeType === 'image/gif' && animated })
        .rotate()
        .resize({
          width: boundW,
          height: boundH,
          fit: 'inside',
          withoutEnlargement: true,
        });

      if (mimeType === 'image/png') {
        pipeline = pipeline.png(
          palette
            ? { compressionLevel: 9, palette: true, quality: quality ?? 80 }
            : { compressionLevel: 9 },
        );
      } else if (mimeType === 'image/jpeg') {
        pipeline = pipeline
          .flatten({ background: { r: 255, g: 255, b: 255 } })
          .jpeg({ quality: quality ?? 82, mozjpeg: true });
      } else if (mimeType === 'image/webp') {
        pipeline = pipeline.webp({ quality: quality ?? 80 });
      } else if (mimeType === 'image/gif') {
        pipeline = pipeline.gif();
      }

      const out = await pipeline.toBuffer({ resolveWithObject: true });
      return {
        data: out.data,
        width: out.info.width,
        height: out.info.height,
      };
    } catch {
      return null;
    }
  };

  const initialEdge = Math.max(maxWidth, maxHeight);

  // Step 1: Try native format within target dimensions first.
  if (originalMimeType === 'image/png') {
    if (!allowFormatConversion || input.byteLength <= IMAGE_TARGET_RAW_BYTES) {
      const lossless = await tryEncode(initialEdge, 'image/png');
      if (lossless && base64LengthForBytes(lossless.data.byteLength) <= maxBase64Bytes) {
        return makeResult(lossless.data, 'image/png', lossless.width, lossless.height);
      }
      const quantized = await tryEncode(initialEdge, 'image/png', 80, true);
      if (quantized && base64LengthForBytes(quantized.data.byteLength) <= maxBase64Bytes) {
        return makeResult(quantized.data, 'image/png', quantized.width, quantized.height);
      }
    }
  } else if (originalMimeType === 'image/jpeg') {
    for (const q of JPEG_QUALITY_STEPS) {
      const encoded = await tryEncode(initialEdge, 'image/jpeg', q);
      if (encoded && base64LengthForBytes(encoded.data.byteLength) <= maxBase64Bytes) {
        return makeResult(encoded.data, 'image/jpeg', encoded.width, encoded.height);
      }
    }
  } else if (originalMimeType === 'image/webp') {
    for (const q of WEBP_QUALITY_STEPS) {
      const encoded = await tryEncode(initialEdge, 'image/webp', q);
      if (encoded && base64LengthForBytes(encoded.data.byteLength) <= maxBase64Bytes) {
        return makeResult(encoded.data, 'image/webp', encoded.width, encoded.height);
      }
    }
  } else if (originalMimeType === 'image/gif') {
    const gifAttempt = await tryEncode(initialEdge, 'image/gif');
    if (gifAttempt && base64LengthForBytes(gifAttempt.data.byteLength) <= maxBase64Bytes) {
      return makeResult(gifAttempt.data, 'image/gif', gifAttempt.width, gifAttempt.height);
    }
  }

  // Step 2: Convert to WebP or JPEG at full max dimensions if allowed.
  if (allowFormatConversion) {
    for (const q of [80, 65, 50, 35]) {
      const webpAttempt = await tryEncode(initialEdge, 'image/webp', q);
      if (webpAttempt && base64LengthForBytes(webpAttempt.data.byteLength) <= maxBase64Bytes) {
        return makeResult(webpAttempt.data, 'image/webp', webpAttempt.width, webpAttempt.height);
      }
    }
    for (const q of [82, 70, 55, 42, 30]) {
      const jpegAttempt = await tryEncode(initialEdge, 'image/jpeg', q);
      if (jpegAttempt && base64LengthForBytes(jpegAttempt.data.byteLength) <= maxBase64Bytes) {
        return makeResult(jpegAttempt.data, 'image/jpeg', jpegAttempt.width, jpegAttempt.height);
      }
    }
  }

  // Step 3: Step down dimensions progressively until under API base64 ceiling.
  for (const edge of FALLBACK_DIMENSIONS) {
    if (edge >= initialEdge) continue;
    if (allowFormatConversion) {
      for (const q of [75, 55, 38]) {
        const jpegAttempt = await tryEncode(edge, 'image/jpeg', q);
        if (jpegAttempt && base64LengthForBytes(jpegAttempt.data.byteLength) <= maxBase64Bytes) {
          return makeResult(jpegAttempt.data, 'image/jpeg', jpegAttempt.width, jpegAttempt.height);
        }
      }
      const webpAttempt = await tryEncode(edge, 'image/webp', 55);
      if (webpAttempt && base64LengthForBytes(webpAttempt.data.byteLength) <= maxBase64Bytes) {
        return makeResult(webpAttempt.data, 'image/webp', webpAttempt.width, webpAttempt.height);
      }
    } else if (originalMimeType === 'image/png') {
      const pngAttempt = await tryEncode(edge, 'image/png', 70, true);
      if (pngAttempt && base64LengthForBytes(pngAttempt.data.byteLength) <= maxBase64Bytes) {
        return makeResult(pngAttempt.data, 'image/png', pngAttempt.width, pngAttempt.height);
      }
    } else {
      const targetMime: ImageMediaType =
        originalMimeType === 'image/webp' ? 'image/webp' : 'image/jpeg';
      const encoded = await tryEncode(edge, targetMime, 50);
      if (encoded && base64LengthForBytes(encoded.data.byteLength) <= maxBase64Bytes) {
        return makeResult(encoded.data, targetMime, encoded.width, encoded.height);
      }
    }
  }

  return {
    ok: false,
    code: 'exceeds_api_limit',
    message: `Could not compress image (${formatMB(input.byteLength)}) below the ${formatMB(maxBase64Bytes)} base64 API limit.`,
  };
}
