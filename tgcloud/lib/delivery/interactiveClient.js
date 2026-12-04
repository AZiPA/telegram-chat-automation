import { api } from 'sdk';
import {
  buildReplyMarkupParams,
  isHtmlParseError,
  safeCall,
  stripHtmlForPlainFallback,
} from './client.js';

const MESSAGE_NOT_MODIFIED_RE = /message is not modified/i;

/**
 * Returns true when `err` is a benign Bot API 400 "message is not modified" error.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMessageNotModifiedError(err) {
  if (!err) return false;
  return (
    err.code === 400 &&
    typeof err.description === 'string' &&
    MESSAGE_NOT_MODIFIED_RE.test(err.description)
  );
}

/**
 * Answers an incoming Telegram callback query to clear the client loading indicator.
 *
 * @param {string} callbackQueryId
 * @param {{ text?: string, showAlert?: boolean, url?: string, cacheTime?: number, label?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function answerCallbackQuery(callbackQueryId, options = {}) {
  if (!callbackQueryId) return false;

  const params = { callback_query_id: callbackQueryId };
  if (typeof options.text === 'string' && options.text.length > 0) {
    params.text = options.text;
  }
  if (options.showAlert === true) {
    params.show_alert = true;
  }
  if (typeof options.url === 'string' && options.url.length > 0) {
    params.url = options.url;
  }
  if (typeof options.cacheTime === 'number' && Number.isFinite(options.cacheTime)) {
    params.cache_time = options.cacheTime;
  }

  const res = await safeCall(
    () => api.answerCallbackQuery(params),
    options.label ?? 'answerCallbackQuery'
  );
  return Boolean(res);
}

async function runEditTextCall(chatId, messageId, text, parseMode, replyMarkup, label) {
  const params = {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...buildReplyMarkupParams(replyMarkup),
  };
  if (parseMode) {
    params.parse_mode = parseMode;
  }

  const edited = await safeCall(() => api.editMessageText(params), label, {
    rethrowBadRequest: true,
  });
  return edited
    ? { ok: true, modified: true, message: edited }
    : { ok: false, modified: false, message: null };
}

/**
 * Edits an existing bot message's text (defaulting to HTML) and optional inline keyboard.
 * Silently succeeds with `{ ok: true, modified: false }` on Bot API 400 "message is not modified",
 * and falls back to plain text on HTML parse errors.
 *
 * @param {number|string} chatId
 * @param {number} messageId
 * @param {string} text
 * @param {{ parseMode?: string|null, replyMarkup?: object, label?: string }} [options]
 * @returns {Promise<{ ok: boolean, modified: boolean, message: object|null }>}
 */
export async function editMessageText(chatId, messageId, text, options = {}) {
  if (chatId == null || typeof messageId !== 'number' || !text) {
    return { ok: false, modified: false, message: null };
  }

  const parseMode = options.parseMode === undefined ? 'HTML' : options.parseMode;
  const label = options.label ?? 'editMessageText';

  try {
    return await runEditTextCall(
      chatId,
      messageId,
      text,
      parseMode,
      options.replyMarkup,
      label
    );
  } catch (err) {
    if (isMessageNotModifiedError(err)) {
      return { ok: true, modified: false, message: null };
    }

    if (parseMode === 'HTML' && isHtmlParseError(err)) {
      const plainText = stripHtmlForPlainFallback(text);
      if (!plainText) return { ok: false, modified: false, message: null };
      try {
        return await runEditTextCall(
          chatId,
          messageId,
          plainText,
          null,
          options.replyMarkup,
          `${label}PlainFallback`
        );
      } catch (fallbackErr) {
        if (isMessageNotModifiedError(fallbackErr)) {
          return { ok: true, modified: false, message: null };
        }
        console.warn(`[${label}] Plain fallback edit failed:`, fallbackErr?.description ?? fallbackErr?.message);
        return { ok: false, modified: false, message: null };
      }
    }

    console.warn(`[${label}] Edit failed:`, {
      code: err?.code,
      description: err?.description,
      message: err?.message ?? String(err),
    });
    return { ok: false, modified: false, message: null };
  }
}

/**
 * Edits only the inline keyboard markup of an existing bot message.
 * Silently succeeds with `{ ok: true, modified: false }` on Bot API 400 "message is not modified".
 *
 * @param {number|string} chatId
 * @param {number} messageId
 * @param {object} [replyMarkup]
 * @param {{ label?: string }} [options]
 * @returns {Promise<{ ok: boolean, modified: boolean, message: object|null }>}
 */
export async function editMessageReplyMarkup(chatId, messageId, replyMarkup, options = {}) {
  if (chatId == null || typeof messageId !== 'number') {
    return { ok: false, modified: false, message: null };
  }

  const label = options.label ?? 'editMessageReplyMarkup';
  try {
    const edited = await safeCall(
      () =>
        api.editMessageReplyMarkup({
          chat_id: chatId,
          message_id: messageId,
          reply_markup: replyMarkup ?? { inline_keyboard: [] },
        }),
      label,
      { rethrowBadRequest: true }
    );
    return edited
      ? { ok: true, modified: true, message: edited }
      : { ok: false, modified: false, message: null };
  } catch (err) {
    if (isMessageNotModifiedError(err)) {
      return { ok: true, modified: false, message: null };
    }
    console.warn(`[${label}] Markup edit failed:`, {
      code: err?.code,
      description: err?.description,
      message: err?.message ?? String(err),
    });
    return { ok: false, modified: false, message: null };
  }
}
