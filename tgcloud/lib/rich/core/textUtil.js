/**
 * Pure string, UTF-8 byte/code-point, URL safety, and Markdown backtick-fence helpers.
 *
 * Pure leaf module: zero external imports, zero Node `Buffer`.
 */

const SAFE_URL_SCHEME_RE = /^(?:https?:\/\/|mailto:|tel:|tg:)/i;

let cachedTextEncoder = null;

export function nonEmptyStr(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function finiteNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeLineEndings(str) {
  return String(str ?? '').replace(/\r\n|\r/g, '\n');
}

export function collapseSpaces(str) {
  return normalizeLineEndings(str).replace(/[ \t\n]+/g, ' ').trim();
}

export function cleanMultilineText(str) {
  return normalizeLineEndings(str)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function utf8ByteLengthFallback(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Computes UTF-8 byte length using `TextEncoder` when available, with a
 * surrogate-pair-aware fallback for restricted V8 isolates.
 *
 * @param {unknown} str
 * @returns {number}
 */
export function utf8ByteLength(str) {
  if (str === null || str === undefined) return 0;
  const s = String(str);
  if (s.length === 0) return 0;
  if (typeof TextEncoder === 'function') {
    if (!cachedTextEncoder) cachedTextEncoder = new TextEncoder();
    return cachedTextEncoder.encode(s).length;
  }
  return utf8ByteLengthFallback(s);
}

/**
 * Counts Unicode code points (matching Telegram's UTF-8 character limit semantics)
 * without allocating an intermediate array.
 *
 * @param {unknown} str
 * @returns {number}
 */
export function utf8CodePointLength(str) {
  if (str === null || str === undefined) return 0;
  const s = String(str);
  let count = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * Validates and trims a URL against safe clickable schemes (`http:`, `https:`, `mailto:`, `tel:`, `tg:`).
 * Rejects ASCII control characters and unsafe schemes such as `javascript:` or `data:`.
 *
 * @param {unknown} rawUrl
 * @returns {string|null}
 */
export function normalizeSafeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return SAFE_URL_SCHEME_RE.test(trimmed) ? trimmed : null;
}

/**
 * Returns the length of the longest contiguous backtick run in `str`.
 *
 * @param {string} str
 * @returns {number}
 */
export function longestBacktickRun(str) {
  let maxRun = 0;
  const matches = str.match(/`+/g);
  if (!matches) return 0;
  for (const m of matches) {
    if (m.length > maxRun) maxRun = m.length;
  }
  return maxRun;
}

/**
 * Returns a dynamic backtick fence guaranteed longer than any contiguous backtick
 * run inside `codeText` (minimum 3 backticks).
 *
 * @param {unknown} codeText
 * @returns {string}
 */
export function buildMarkdownFence(codeText) {
  const str = codeText === null || codeText === undefined ? '' : String(codeText);
  return '`'.repeat(Math.max(3, longestBacktickRun(str) + 1));
}

/**
 * Wraps inline code safely with a dynamic backtick delimiter and CommonMark padding.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function formatInlineCodeMarkdown(raw) {
  const str = raw === null || raw === undefined ? '' : String(raw);
  if (str.length === 0) return '';
  const delim = '`'.repeat(longestBacktickRun(str) + 1);
  const needsPad =
    str.startsWith('`') ||
    str.endsWith('`') ||
    (/^\s/.test(str) && /\s$/.test(str) && str.trim().length > 0);
  return needsPad ? `${delim} ${str} ${delim}` : `${delim}${str}${delim}`;
}

/**
 * Sanitizes a fenced code block language info string.
 *
 * @param {unknown} lang
 * @returns {string}
 */
export function sanitizeCodeLanguage(lang) {
  if (typeof lang !== 'string') return '';
  return lang.trim().replace(/[^A-Za-z0-9_+#.-]/g, '');
}

/**
 * Strips a single optional leading entity prefix (`#`, `$`, `/`, `@`) for
 * duplicate-suffix comparison without altering the original text.
 *
 * @param {string} raw
 * @param {string} prefix
 * @returns {string}
 */
export function stripLeadingPrefix(raw, prefix) {
  const trimmed = String(raw ?? '').trim();
  if (prefix && trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

/**
 * Checks whether a rendered entity label already represents its underlying value
 * after ignoring an optional leading marker (`#`, `$`, `/`, `@`) and optionally
 * folding case (for `@username` mentions).
 *
 * @param {string} label
 * @param {string} value
 * @param {string} [prefix='']
 * @param {boolean} [caseInsensitive=false]
 * @returns {boolean}
 */
export function entityLabelMatchesValue(label, value, prefix = '', caseInsensitive = false) {
  const normLabel = stripLeadingPrefix(label, prefix);
  const normValue = stripLeadingPrefix(value, prefix);
  if (!normLabel || !normValue) return false;
  return caseInsensitive
    ? normLabel.toLowerCase() === normValue.toLowerCase()
    : normLabel === normValue;
}
