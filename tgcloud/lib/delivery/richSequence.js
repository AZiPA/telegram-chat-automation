import { sendTextSafely } from './client.js';
import { sendRichMessage } from './richClient.js';

function buildPerPartClassicFallback(chatId, part) {
  const fallbackText =
    typeof part?.plainFallbackText === 'string' && part.plainFallbackText.length > 0
      ? part.plainFallbackText
      : part?.plainChunkText;
  if (typeof fallbackText !== 'string' || fallbackText.length === 0) {
    return null;
  }

  return async (classicOpts) => {
    const res = await sendTextSafely(chatId, fallbackText, {
      messageThreadId: classicOpts.messageThreadId,
      disableNotification: Boolean(classicOpts.disableNotification),
      replyToMessageId: classicOpts.replyToMessageId,
      replyMarkup: classicOpts.replyMarkup,
      rethrowTopicError: Boolean(classicOpts.rethrowTopicError),
    });
    return res.ok ? res.message : null;
  };
}

/**
 * Delivers 1+ Rich report parts sequentially with:
 * - Part 2+ reply chaining to Part 1's `message_id`
 * - Full classic fallback (or custom `onRichRejected` hook) on 1-part reports
 * - Per-part fallback on multi-part reports, allowing short-circuit ONLY at `partIndex === 0`
 *   (before any part is sent) so Part 1 is never duplicated
 * - Immediate stop on partial failure (never re-sending earlier parts)
 * - Clean `disableNotification` and `rethrowTopicError` propagation on every part & fallback
 *
 * @param {number|string} chatId
 * @param {Array<{ richHtml: string, richEscapedHtml: string, plainChunkText?: string, plainFallbackText?: string }>} payloads
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, message: object|null, deliveredAsMarkdown: boolean }>}
 */
export async function sendRichReportSequence(chatId, payloads, options = {}) {
  if (!Array.isArray(payloads) || payloads.length === 0) {
    return { ok: false, message: null, deliveredAsMarkdown: false };
  }

  const label = options.label ?? 'richReport';
  const baseOpts = {
    messageThreadId: options.messageThreadId,
    disableNotification: Boolean(options.disableNotification),
    rethrowTopicError: Boolean(options.rethrowTopicError),
  };
  const onRichRejected =
    typeof options.onRichRejected === 'function' ? options.onRichRejected : null;

  if (payloads.length === 1) {
    const part = payloads[0];
    let deliveredAsMarkdown = false;
    const classicFallback = onRichRejected
      ? async (classicOpts) => {
          const outcome = await onRichRejected({
            partIndex: 0,
            totalParts: 1,
            part,
            classicOpts,
            hasSentAny: false,
          });
          if (outcome && typeof outcome === 'object' && 'message' in outcome) {
            deliveredAsMarkdown = Boolean(outcome.deliveredAsMarkdown);
            return outcome.message ?? null;
          }
          return outcome ?? null;
        }
      : typeof options.singlePartClassicFallback === 'function'
        ? options.singlePartClassicFallback
        : buildPerPartClassicFallback(chatId, part);

    const sent = await sendRichMessage(
      chatId,
      {
        richHtml: part.richHtml,
        richEscapedHtml: part.richEscapedHtml,
        classicFallback,
      },
      {
        ...baseOpts,
        replyToMessageId: options.replyToMessageId,
        replyMarkup: options.replyMarkup,
        label,
      }
    );
    return { ok: Boolean(sent), message: sent ?? null, deliveredAsMarkdown: Boolean(sent) && deliveredAsMarkdown };
  }

  let firstSent = null;
  let lastSent = null;

  for (let i = 0; i < payloads.length; i += 1) {
    const part = payloads[i];
    const replyToMessageId =
      i === 0 ? options.replyToMessageId : firstSent?.message_id;
    const isLastPart = i === payloads.length - 1;
    const hasSentAny = firstSent !== null;
    let shortCircuited = false;
    let partDeliveredAsMarkdown = false;

    const partFallback = onRichRejected
      ? async (classicOpts) => {
          const outcome = await onRichRejected({
            partIndex: i,
            totalParts: payloads.length,
            part,
            classicOpts,
            hasSentAny,
          });
          if (outcome && typeof outcome === 'object' && 'message' in outcome) {
            // Short-circuiting to a full-report .md file is strictly allowed only at i === 0
            // before any part has been sent so Part 1 is never duplicated.
            if (i === 0 && !hasSentAny && outcome.abortRemaining === true) {
              shortCircuited = true;
              partDeliveredAsMarkdown = Boolean(outcome.deliveredAsMarkdown);
            }
            return outcome.message ?? null;
          }
          return outcome ?? null;
        }
      : buildPerPartClassicFallback(chatId, part);

    const sent = await sendRichMessage(
      chatId,
      {
        richHtml: part.richHtml,
        richEscapedHtml: part.richEscapedHtml,
        classicFallback: partFallback,
      },
      {
        ...baseOpts,
        replyToMessageId,
        replyMarkup: isLastPart ? options.replyMarkup : undefined,
        label: `${label}:part${i + 1}`,
      }
    );

    if (!sent) {
      return { ok: false, message: lastSent, deliveredAsMarkdown: false };
    }

    if (shortCircuited) {
      return { ok: true, message: sent, deliveredAsMarkdown: partDeliveredAsMarkdown };
    }

    if (i === 0) firstSent = sent;
    lastSent = sent;
  }

  return { ok: true, message: lastSent, deliveredAsMarkdown: false };
}
