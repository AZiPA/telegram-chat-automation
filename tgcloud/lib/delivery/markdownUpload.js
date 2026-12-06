import { api, InputFile } from 'sdk';
import {
  buildNotificationParams,
  buildReplyMarkupParams,
  buildReplyParams,
  buildThreadParams,
  safeCall,
} from './client.js';

export const MARKDOWN_CALLBACK_PREFIX = 'md:';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PLAIN_CAPTION_LENGTH = 200;
const MAX_FILENAME_LENGTH = 80;
const DEFAULT_FILENAME = 'report.md';
const MARKDOWN_MIME_TYPE = 'text/markdown; charset=utf-8';
const EMPTY_DOC_FALLBACK = '(empty)\n';

let cachedTextEncoder = null;

function encodeUtf8Fallback(str) {
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
        i += 1;
      } else {
        // Lone high surrogate -> U+FFFD
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate -> U+FFFD
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

/**
 * Pure-JS UTF-8 string encoder returning `Uint8Array` (never relies on Node `Buffer`).
 * Uses `TextEncoder` when available, with an RFC 3629 surrogate-safe fallback mapping
 * lone surrogates to U+FFFD (`EF BF BD`).
 *
 * @param {unknown} str
 * @returns {Uint8Array}
 */
export function encodeUtf8(str) {
  if (str === null || str === undefined) return new Uint8Array(0);
  const s = String(str);
  if (s.length === 0) return new Uint8Array(0);

  if (typeof TextEncoder === 'function') {
    if (!cachedTextEncoder) cachedTextEncoder = new TextEncoder();
    return cachedTextEncoder.encode(s);
  }
  return encodeUtf8Fallback(s);
}

function truncatePlainCaption(caption, maxLen = MAX_PLAIN_CAPTION_LENGTH) {
  if (typeof caption !== 'string') return '';
  const cleaned = caption.replace(/\r\n|\r/g, '\n').trim();
  if (cleaned.length <= maxLen) return cleaned;
  let end = Math.max(1, maxLen - 1);
  if (end > 0 && cleaned.charCodeAt(end - 1) >= 0xd800 && cleaned.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${cleaned.slice(0, end)}…`;
}

function sanitizeMarkdownFilename(filename) {
  const raw = typeof filename === 'string' ? filename.trim() : '';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return DEFAULT_FILENAME;
  const withExt = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`;
  if (withExt.length <= MAX_FILENAME_LENGTH) return withExt;
  return `${withExt.slice(0, MAX_FILENAME_LENGTH - 3)}.md`;
}

/** Builds a single `📄 .md` inline keyboard button descriptor. */
export function buildMarkdownButton(callbackData) {
  return { text: '📄 .md', callback_data: callbackData };
}

/** Builds an `InlineKeyboardMarkup` containing one `📄 .md` button. */
export function buildMarkdownButtonMarkup(callbackData) {
  if (typeof callbackData !== 'string' || !callbackData.startsWith(MARKDOWN_CALLBACK_PREFIX)) {
    return undefined;
  }
  return { inline_keyboard: [[buildMarkdownButton(callbackData)]] };
}

/**
 * Encodes Markdown text strictly in memory as UTF-8 `Uint8Array` and uploads it
 * via `api.sendDocument` using `InputFile` (with a short plain caption <= 200 chars).
 *
 * @param {number|string} chatId
 * @param {string} markdownContent
 * @param {string} filename
 * @param {{
 *   caption?: string,
 *   messageThreadId?: number,
 *   replyToMessageId?: number,
 *   disableNotification?: boolean,
 *   replyMarkup?: object,
 *   rethrowTopicError?: boolean,
 *   rethrowBadRequest?: boolean,
 *   label?: string,
 * }} [options={}]
 * @returns {Promise<{ ok: boolean, message: object|null, byteLength: number }>}
 */
export async function sendMarkdownDocument(chatId, markdownContent, filename, options = {}) {
  const rawText =
    typeof markdownContent === 'string' && markdownContent.length > 0
      ? markdownContent
      : EMPTY_DOC_FALLBACK;
  const bytes = encodeUtf8(rawText);

  if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    console.warn('[sendMarkdownDocument] Document byte length out of Telegram bounds', {
      byteLength: bytes.byteLength,
    });
    return { ok: false, message: null, byteLength: bytes.byteLength };
  }

  const safeFilename = sanitizeMarkdownFilename(filename);
  const safeCaption = truncatePlainCaption(options.caption);
  const inputFile = new InputFile(bytes, safeFilename, { type: MARKDOWN_MIME_TYPE });
  const label = options.label ?? 'sendMarkdownDocument';

  const sent = await safeCall(
    () =>
      api.sendDocument({
        chat_id: chatId,
        document: inputFile,
        ...(safeCaption ? { caption: safeCaption } : {}),
        ...buildThreadParams(options.messageThreadId),
        ...buildNotificationParams(options.disableNotification),
        ...buildReplyParams(options.replyToMessageId),
        ...buildReplyMarkupParams(options.replyMarkup),
      }),
    label,
    {
      rethrowTopicError: Boolean(options.rethrowTopicError),
      rethrowBadRequest: Boolean(options.rethrowBadRequest),
    }
  );

  return { ok: Boolean(sent), message: sent ?? null, byteLength: bytes.byteLength };
}
