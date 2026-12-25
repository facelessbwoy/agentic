/**
 * Content-first magic-byte signature detection and strict UTF-8 validation.
 *
 * Never trusts file extensions or client-supplied Content-Type headers alone:
 * callers sniff the actual byte header (and trailer where applicable, e.g. DMG)
 * before classifying or extracting any uploaded file or ZIP archive entry.
 */

import type { ImageMediaType } from '../../types/messages.js';

export type DisallowedReason = 'executable' | 'audio' | 'video' | 'archive' | 'binary';

export type MagicDetection =
  | { readonly kind: 'image'; readonly mimeType: ImageMediaType; readonly label: string }
  | { readonly kind: 'pdf'; readonly mimeType: 'application/pdf'; readonly label: 'PDF' }
  | { readonly kind: 'zip'; readonly mimeType: 'application/zip'; readonly label: 'ZIP' }
  | { readonly kind: 'disallowed'; readonly reason: DisallowedReason; readonly label: string }
  | { readonly kind: 'unknown' };

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const VALID_JPEG_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
  0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf,
  0xdb, 0xdd,
  0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7,
  0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xee, 0xef,
  0xfe,
]);

function startsWithBytes(buf: Uint8Array, sig: readonly number[], offset = 0): boolean {
  if (buf.byteLength < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function readAscii(buf: Uint8Array, start: number, end: number): string {
  if (buf.byteLength < end) return '';
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(buf[i]!);
  }
  return out;
}

function isMpegAudioSync(buf: Uint8Array): boolean {
  if (buf.byteLength < 2) return false;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  // MPEG-1/2/2.5 Layer I/II/III or ADTS AAC sync word (11 high bits set, valid version/layer)
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03;
  // MPEG version 01 is reserved. Layer 00 is ADTS AAC (also audio).
  if (version === 1) return false;
  // Require at least 4 bytes for MPEG audio frame validation (valid bitrate/sample rate indices)
  if (buf.byteLength < 4) return false;
  const b2 = buf[2]!;
  if (layer !== 0) {
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    return bitrateIdx !== 0 && bitrateIdx !== 0x0f && sampleRateIdx !== 0x03;
  }
  // ADTS AAC frame header
  const profileSampleIdx = (b2 >> 2) & 0x0f;
  return profileSampleIdx !== 0x0f;
}

/**
 * Inspects exact binary magic bytes (plus TAR offset 257 and DMG trailer)
 * to classify content independently of filename or declared MIME type.
 */
export function detectMagicSignature(buf: Uint8Array): MagicDetection {
  const len = buf.byteLength;
  if (len === 0) return { kind: 'unknown' };

  // --- Executables & native/bytecode binaries (check BEFORE anything else) ---
  if (startsWithBytes(buf, [0x4d, 0x5a])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Windows PE/DOS executable (MZ)' };
  }
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Linux/Unix ELF executable' };
  }
  if (
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWithBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWithBytes(buf, [0xcf, 0xfa, 0xed, 0xfe])
  ) {
    return { kind: 'disallowed', reason: 'executable', label: 'macOS Mach-O binary' };
  }
  if (startsWithBytes(buf, [0xca, 0xfe, 0xba, 0xbe])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Mach-O fat binary / Java class' };
  }
  if (startsWithBytes(buf, [0x00, 0x61, 0x73, 0x6d])) {
    return { kind: 'disallowed', reason: 'executable', label: 'WebAssembly binary (.wasm)' };
  }
  if (startsWithBytes(buf, [0x64, 0x65, 0x78, 0x0a])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Android Dalvik executable (.dex)' };
  }
  if (startsWithBytes(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return {
      kind: 'disallowed',
      reason: 'executable',
      label: 'OLE/CFBF compound binary (e.g. .msi / legacy binary)',
    };
  }
  if (startsWithBytes(buf, [0x78, 0x61, 0x72, 0x21])) {
    return { kind: 'disallowed', reason: 'executable', label: 'macOS XAR/PKG installer' };
  }
  if (startsWithBytes(buf, [0x4d, 0x53, 0x43, 0x46])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Microsoft Cabinet archive (.cab)' };
  }
  if (
    startsWithBytes(buf, [0x46, 0x57, 0x53]) || // FWS
    startsWithBytes(buf, [0x43, 0x57, 0x53]) || // CWS
    startsWithBytes(buf, [0x5a, 0x57, 0x53]) // ZWS
  ) {
    return { kind: 'disallowed', reason: 'executable', label: 'Adobe Flash binary (.swf)' };
  }
  if (startsWithBytes(buf, [0x21, 0x3c, 0x61, 0x72, 0x63, 0x68, 0x3e, 0x0a])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Unix archive / Debian package (.deb/.a)' };
  }
  if (startsWithBytes(buf, [0xed, 0xab, 0xee, 0xdb])) {
    return { kind: 'disallowed', reason: 'executable', label: 'RPM package (.rpm)' };
  }
  if (startsWithBytes(buf, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) {
    return { kind: 'disallowed', reason: 'executable', label: 'Windows shortcut (.lnk)' };
  }
  if (readAscii(buf, 0, 16) === 'SQLite format 3\0') {
    return { kind: 'disallowed', reason: 'binary', label: 'SQLite database binary' };
  }
  if (len >= 512 && readAscii(buf, len - 512, len - 508) === 'koly') {
    return { kind: 'disallowed', reason: 'executable', label: 'macOS disk image (.dmg)' };
  }

  // --- Supported Images (exact signatures) ---
  if (startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    // When enough bytes exist, require the PNG IHDR chunk header immediately after the signature.
    if (len >= 16) {
      const ihdrLen =
        ((buf[8]! << 24) | (buf[9]! << 16) | (buf[10]! << 8) | buf[11]!) >>> 0;
      const chunkType = readAscii(buf, 12, 16);
      if (ihdrLen !== 13 || chunkType !== 'IHDR') {
        return { kind: 'disallowed', reason: 'binary', label: 'malformed PNG header' };
      }
    }
    return { kind: 'image', mimeType: 'image/png', label: 'PNG' };
  }
  if (len >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && VALID_JPEG_MARKERS.has(buf[3]!)) {
    return { kind: 'image', mimeType: 'image/jpeg', label: 'JPEG' };
  }
  const head6 = readAscii(buf, 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { kind: 'image', mimeType: 'image/gif', label: 'GIF' };
  }
  if (readAscii(buf, 0, 4) === 'RIFF') {
    const formType = readAscii(buf, 8, 12);
    if (formType === 'WEBP') {
      return { kind: 'image', mimeType: 'image/webp', label: 'WEBP' };
    }
    if (formType === 'WAVE') {
      return { kind: 'disallowed', reason: 'audio', label: 'WAV audio (RIFF/WAVE)' };
    }
    if (formType === 'AVI ') {
      return { kind: 'disallowed', reason: 'video', label: 'AVI video (RIFF/AVI)' };
    }
  }

  // --- Supported PDF (must start at offset 0 with valid version header) ---
  if (startsWithBytes(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    if (len >= 8) {
      const major = buf[5]!;
      const dot = buf[6]!;
      const minor = buf[7]!;
      if ((major !== 0x31 && major !== 0x32) || dot !== 0x2e || minor < 0x30 || minor > 0x39) {
        return { kind: 'disallowed', reason: 'binary', label: 'malformed PDF version header' };
      }
    }
    return { kind: 'pdf', mimeType: 'application/pdf', label: 'PDF' };
  }

  // --- Supported ZIP (local file header or empty EOCD only) ---
  if (
    startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(buf, [0x50, 0x4b, 0x05, 0x06])
  ) {
    return { kind: 'zip', mimeType: 'application/zip', label: 'ZIP' };
  }

  // --- Disallowed Audio ---
  if (startsWithBytes(buf, [0x49, 0x44, 0x33])) {
    return { kind: 'disallowed', reason: 'audio', label: 'MP3 audio (ID3v2)' };
  }
  if (isMpegAudioSync(buf)) {
    return { kind: 'disallowed', reason: 'audio', label: 'MPEG/AAC audio stream' };
  }
  if (readAscii(buf, 0, 4) === 'OggS') {
    return { kind: 'disallowed', reason: 'audio', label: 'Ogg media container' };
  }
  if (readAscii(buf, 0, 4) === 'fLaC') {
    return { kind: 'disallowed', reason: 'audio', label: 'FLAC audio' };
  }
  if (readAscii(buf, 0, 4) === 'FORM' && (readAscii(buf, 8, 12) === 'AIFF' || readAscii(buf, 8, 12) === 'AIFC')) {
    return { kind: 'disallowed', reason: 'audio', label: 'AIFF audio' };
  }
  if (readAscii(buf, 0, 4) === 'MThd') {
    return { kind: 'disallowed', reason: 'audio', label: 'MIDI audio' };
  }
  if (readAscii(buf, 0, 5) === '#!AMR') {
    return { kind: 'disallowed', reason: 'audio', label: 'AMR audio' };
  }
  if (startsWithBytes(buf, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) {
    return { kind: 'disallowed', reason: 'video', label: 'ASF/WMV/WMA media container' };
  }

  // --- Disallowed Video / Media Containers ---
  if (len >= 12 && readAscii(buf, 4, 8) === 'ftyp') {
    const brand = readAscii(buf, 8, 12);
    const isAudioBrand =
      brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ' || brand === 'mp4a';
    return {
      kind: 'disallowed',
      reason: isAudioBrand ? 'audio' : 'video',
      label: `${isAudioBrand ? 'M4A audio' : 'MP4/MOV video'} container (ftyp:${brand.trim()})`,
    };
  }
  if (startsWithBytes(buf, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: 'disallowed', reason: 'video', label: 'WebM/Matroska media container' };
  }
  if (startsWithBytes(buf, [0x46, 0x4c, 0x56, 0x01])) {
    return { kind: 'disallowed', reason: 'video', label: 'FLV video' };
  }
  if (
    startsWithBytes(buf, [0x00, 0x00, 0x01, 0xba]) ||
    startsWithBytes(buf, [0x00, 0x00, 0x01, 0xb3])
  ) {
    return { kind: 'disallowed', reason: 'video', label: 'MPEG video stream' };
  }

  // --- Disallowed Other Archives ---
  if (startsWithBytes(buf, [0x1f, 0x8b])) {
    return { kind: 'disallowed', reason: 'archive', label: 'GZIP archive (.gz)' };
  }
  if (startsWithBytes(buf, [0x42, 0x5a, 0x68])) {
    return { kind: 'disallowed', reason: 'archive', label: 'BZIP2 archive (.bz2)' };
  }
  if (startsWithBytes(buf, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) {
    return { kind: 'disallowed', reason: 'archive', label: 'XZ archive (.xz)' };
  }
  if (startsWithBytes(buf, [0x28, 0xb5, 0x2f, 0xfd])) {
    return { kind: 'disallowed', reason: 'archive', label: 'Zstandard archive (.zst)' };
  }
  if (startsWithBytes(buf, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return { kind: 'disallowed', reason: 'archive', label: '7-Zip archive (.7z)' };
  }
  if (startsWithBytes(buf, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return { kind: 'disallowed', reason: 'archive', label: 'RAR archive (.rar)' };
  }
  if (len >= 262 && readAscii(buf, 257, 262) === 'ustar') {
    return { kind: 'disallowed', reason: 'archive', label: 'TAR archive (.tar)' };
  }

  return { kind: 'unknown' };
}

/**
 * Verifies a buffer contains clean UTF-8 text (no null bytes, valid UTF-8
 * sequences, and no excessive binary control characters).
 */
export function isValidUtf8Text(buf: Uint8Array): boolean {
  if (buf.byteLength === 0) return true;
  const sampleLen = Math.min(buf.byteLength, 16_384);
  let controlCount = 0;

  for (let i = 0; i < buf.byteLength; i++) {
    const b = buf[i]!;
    if (b === 0x00) {
      return false;
    }
    if (i < sampleLen && b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      controlCount++;
    }
  }

  if (controlCount / sampleLen > 0.1) {
    return false;
  }

  try {
    UTF8_DECODER.decode(buf);
    return true;
  } catch {
    return false;
  }
}
