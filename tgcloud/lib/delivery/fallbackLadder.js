import { MAX_TEXT_LENGTH } from '../config.js';
import { isDeletedTopicError, isRichContentError, sendTextSafely } from './client.js';
import { patchInlineKeyboardByPrefix } from './interactiveClient.js';
import { MARKDOWN_CALLBACK_PREFIX, sendMarkdownDocument } from './markdownUpload.js';
import { sendRichReportSequence } from './richSequence.js';

/**
 * Strips any `md:*` export button from `replyMarkup` while preserving sibling buttons
 * such as `mc:*`. Returns `undefined` when no buttons remain.
 *
 * @param {object|null|undefined} replyMarkup
 * @returns {{ inline_keyboard: Array<Array<object>> }|undefined}
 */
export function stripMarkdownButton(replyMarkup) {
  if (!replyMarkup) return undefined;
  const patched = patchInlineKeyboardByPrefix(replyMarkup, MARKDOWN_CALLBACK_PREFIX, null);
  return patched.inline_keyboard.length > 0 ? patched : undefined;
}

async function attemptMarkdownUpload(
  chatId,
  buildPayload,
  sendOpts,
  rethrowBadRequest,
  label,
  keepMdButton = false
) {
  const payload = await buildPayload();
  if (!payload || typeof payload.content !== 'string') {
    return { status: 'aborted', message: null };
  }

  try {
    const res = await sendMarkdownDocument(chatId, payload.content, payload.filename, {
      caption: payload.caption,
      messageThreadId: sendOpts.messageThreadId,
      replyToMessageId: sendOpts.replyToMessageId,
      disableNotification: Boolean(sendOpts.disableNotification),
      replyMarkup: keepMdButton ? sendOpts.replyMarkup : stripMarkdownButton(sendOpts.replyMarkup),
      rethrowTopicError: Boolean(sendOpts.rethrowTopicError),
      rethrowBadRequest,
      label,
    });
    return res.ok
      ? { status: 'sent', message: res.message }
      : { status: 'aborted', message: null };
  } catch (err) {
    if (isDeletedTopicError(err)) throw err;
    if (isRichContentError(err)) {
      console.warn(`[${label}] .md upload rejected with 400:`, err?.description ?? err?.message);
      return { status: 'bad_request', message: null };
    }
    throw err;
  }
}

async function attemptClassicSend(classicSendFn, sendOpts, rethrowBadRequest, label) {
  try {
    const res = await classicSendFn({ ...sendOpts, rethrowBadRequest });
    if (res && typeof res === 'object' && 'ok' in res) {
      return res.ok
        ? { status: 'sent', message: res.message ?? null }
        : { status: 'aborted', message: null };
    }
    return res ? { status: 'sent', message: res } : { status: 'aborted', message: null };
  } catch (err) {
    if (isDeletedTopicError(err)) throw err;
    if (isRichContentError(err)) {
      console.warn(`[${label}] Classic fallback rejected with 400:`, err?.description ?? err?.message);
      return { status: 'bad_request', message: null };
    }
    throw err;
  }
}

function getPartPlainText(part) {
  if (typeof part?.plainFallbackText === 'string' && part.plainFallbackText.length > 0) {
    return part.plainFallbackText;
  }
  return typeof part?.plainChunkText === 'string' ? part.plainChunkText : '';
}

function buildPartFilename(baseFilename, partIndex) {
  const base = typeof baseFilename === 'string' && baseFilename.length > 0 ? baseFilename : 'report.md';
  return base.toLowerCase().endsWith('.md')
    ? `${base.slice(0, -3)}-part${partIndex + 1}.md`
    : `${base}-part${partIndex + 1}.md`;
}

/**
 * Executes the canonical Smart `.md` Fallback Ladder for 1+ Rich report payloads:
 * - Never cascades on `429` / `5xx` / `401` / `403` / network / non-content `400` errors.
 * - Always rethrows `isDeletedTopicError` so `sendWithPeerTopic` can self-heal.
 * - Short single-part (`<= 4096`): Rich S1 -> Rich S2 -> Classic -> `.md` ONLY if Classic gets `400`.
 * - Medium single-part (`> 4096`): Rich S1 -> Rich S2 -> `.md` -> Classic split ONLY if `.md` gets `400`.
 * - Multi-part (`>= 2`): short-circuits to 1 complete `.md` ONLY when `partIndex === 0` (zero parts
 *   sent yet); when `partIndex > 0` falls back strictly for that failing part so Part 1 is never duplicated.
 * - Strips redundant `md:*` buttons on `.md` uploads while preserving sibling `mc:*` buttons.
 *
 * @param {number|string} chatId
 * @param {Array<object>} payloads
 * @param {{
 *   label?: string,
 *   messageThreadId?: number,
 *   disableNotification?: boolean,
 *   replyToMessageId?: number,
 *   replyMarkup?: object,
 *   rethrowTopicError?: boolean,
 *   markdownFallback?: boolean,
 *   isShortText?: boolean,
 *   singlePartClassicSend?: (opts: object) => Promise<object|null>,
 *   buildMarkdownPayload?: () => (Promise<{ content: string, filename: string, caption?: string }>|{ content: string, filename: string, caption?: string }),
 *   partFallbackFilename?: string,
 * }} [options={}]
 * @returns {Promise<{ ok: boolean, message: object|null, deliveredAsMarkdown: boolean }>}
 */
export async function deliverRichWithMarkdownFallback(chatId, payloads, options = {}) {
  const label = options.label ?? 'richReport';
  const mdEnabled = options.markdownFallback === true;
  const buildMd =
    mdEnabled && typeof options.buildMarkdownPayload === 'function'
      ? options.buildMarkdownPayload
      : null;

  const sendPartPlain = (part) => async (opts) => {
    const text = getPartPlainText(part);
    if (!text) return { ok: false, message: null };
    return await sendTextSafely(chatId, text, {
      messageThreadId: opts.messageThreadId,
      disableNotification: Boolean(opts.disableNotification),
      replyToMessageId: opts.replyToMessageId,
      replyMarkup: opts.replyMarkup,
      rethrowTopicError: Boolean(opts.rethrowTopicError),
      rethrowBadRequest: Boolean(opts.rethrowBadRequest),
    });
  };

  const onRichRejected = async ({ partIndex, totalParts, part, classicOpts, hasSentAny }) => {
    // 1-part report: Short vs Medium ladder
    if (totalParts === 1) {
      const classicFn =
        typeof options.singlePartClassicSend === 'function'
          ? options.singlePartClassicSend
          : sendPartPlain(part);
      const isShort =
        typeof options.isShortText === 'boolean'
          ? options.isShortText
          : getPartPlainText(part).length <= MAX_TEXT_LENGTH;

      if (!buildMd) {
        const res = await attemptClassicSend(classicFn, classicOpts, false, `${label}:classic`);
        return { message: res.message, deliveredAsMarkdown: false };
      }

      if (isShort) {
        const classicRes = await attemptClassicSend(classicFn, classicOpts, true, `${label}:classicShort`);
        if (classicRes.status === 'sent') {
          return { message: classicRes.message, deliveredAsMarkdown: false };
        }
        if (classicRes.status !== 'bad_request') {
          return { message: null, deliveredAsMarkdown: false };
        }
        const mdRes = await attemptMarkdownUpload(chatId, buildMd, classicOpts, false, `${label}:mdShortFallback`);
        return {
          message: mdRes.message,
          deliveredAsMarkdown: mdRes.status === 'sent',
        };
      }

      // Medium (> 4096): prefer .md before classic multi-message split
      const mdRes = await attemptMarkdownUpload(chatId, buildMd, classicOpts, true, `${label}:mdMediumFallback`);
      if (mdRes.status === 'sent') {
        return { message: mdRes.message, deliveredAsMarkdown: true };
      }
      if (mdRes.status !== 'bad_request') {
        return { message: null, deliveredAsMarkdown: false };
      }
      const classicRes = await attemptClassicSend(classicFn, classicOpts, false, `${label}:classicSplitFallback`);
      return { message: classicRes.message, deliveredAsMarkdown: false };
    }

    // Multi-part report, partIndex === 0 (nothing sent yet): short-circuit to 1 complete .md
    if (partIndex === 0 && !hasSentAny && buildMd) {
      const fullOpts = { ...classicOpts, replyMarkup: options.replyMarkup };
      const mdRes = await attemptMarkdownUpload(chatId, buildMd, fullOpts, true, `${label}:mdFullFallback`);
      if (mdRes.status === 'sent') {
        return { message: mdRes.message, abortRemaining: true, deliveredAsMarkdown: true };
      }
      if (mdRes.status !== 'bad_request') {
        return { message: null, deliveredAsMarkdown: false };
      }
      const classicRes = await attemptClassicSend(sendPartPlain(part), classicOpts, false, `${label}:part1Classic`);
      return { message: classicRes.message, deliveredAsMarkdown: false };
    }

    // Multi-part report, partIndex > 0 (Part 1 already sent — NEVER duplicate Part 1)
    const partText = getPartPlainText(part);
    const buildPartMd = mdEnabled && partText
      ? () => ({
          content: `${partText}\n`,
          filename: buildPartFilename(options.partFallbackFilename, partIndex),
          caption: `📄 Part ${partIndex + 1}/${totalParts} (Markdown fallback)`,
        })
      : null;

    if (buildPartMd && partText.length > MAX_TEXT_LENGTH) {
      const mdRes = await attemptMarkdownUpload(
        chatId,
        buildPartMd,
        classicOpts,
        true,
        `${label}:part${partIndex + 1}Md`,
        true
      );
      if (mdRes.status === 'sent') return { message: mdRes.message, deliveredAsMarkdown: false };
      if (mdRes.status !== 'bad_request') return { message: null, deliveredAsMarkdown: false };
    } else if (buildPartMd) {
      const classicRes = await attemptClassicSend(
        sendPartPlain(part),
        classicOpts,
        true,
        `${label}:part${partIndex + 1}Classic`
      );
      if (classicRes.status === 'sent') return { message: classicRes.message, deliveredAsMarkdown: false };
      if (classicRes.status !== 'bad_request') return { message: null, deliveredAsMarkdown: false };
      const mdRes = await attemptMarkdownUpload(
        chatId,
        buildPartMd,
        classicOpts,
        false,
        `${label}:part${partIndex + 1}Md`,
        true
      );
      return { message: mdRes.message, deliveredAsMarkdown: false };
    }

    const classicRes = await attemptClassicSend(
      sendPartPlain(part),
      classicOpts,
      false,
      `${label}:part${partIndex + 1}Classic`
    );
    return { message: classicRes.message, deliveredAsMarkdown: false };
  };

  return await sendRichReportSequence(chatId, payloads, {
    label,
    messageThreadId: options.messageThreadId,
    disableNotification: Boolean(options.disableNotification),
    replyToMessageId: options.replyToMessageId,
    replyMarkup: options.replyMarkup,
    rethrowTopicError: Boolean(options.rethrowTopicError),
    onRichRejected,
  });
}

/**
 * Executes Classic delivery with optional `400`-only `.md` fallback when `markdownFallback` is enabled.
 * Never falls back on `429` / `5xx` / `401` / `403` / network / non-content `400` or deleted-topic errors.
 *
 * @param {number|string} chatId
 * @param {(opts: { rethrowBadRequest: boolean }) => Promise<{ ok: boolean, message: object|null }>} classicSendFn
 * @param {{
 *   label?: string,
 *   messageThreadId?: number,
 *   disableNotification?: boolean,
 *   replyToMessageId?: number,
 *   replyMarkup?: object,
 *   rethrowTopicError?: boolean,
 *   markdownFallback?: boolean,
 *   buildMarkdownPayload?: () => (Promise<{ content: string, filename: string, caption?: string }>|{ content: string, filename: string, caption?: string }),
 * }} [options={}]
 * @returns {Promise<{ ok: boolean, message: object|null, deliveredAsMarkdown: boolean }>}
 */
export async function deliverClassicWithMarkdownFallback(chatId, classicSendFn, options = {}) {
  const label = options.label ?? 'classicReport';
  const buildMd =
    options.markdownFallback === true && typeof options.buildMarkdownPayload === 'function'
      ? options.buildMarkdownPayload
      : null;

  const classicRes = await attemptClassicSend(
    classicSendFn,
    {
      messageThreadId: options.messageThreadId,
      disableNotification: Boolean(options.disableNotification),
      replyToMessageId: options.replyToMessageId,
      replyMarkup: options.replyMarkup,
      rethrowTopicError: Boolean(options.rethrowTopicError),
    },
    Boolean(buildMd),
    label
  );

  if (classicRes.status === 'sent') {
    return { ok: true, message: classicRes.message, deliveredAsMarkdown: false };
  }
  if (classicRes.status !== 'bad_request' || !buildMd) {
    return { ok: false, message: null, deliveredAsMarkdown: false };
  }

  const mdRes = await attemptMarkdownUpload(
    chatId,
    buildMd,
    {
      messageThreadId: options.messageThreadId,
      disableNotification: Boolean(options.disableNotification),
      replyToMessageId: options.replyToMessageId,
      replyMarkup: options.replyMarkup,
      rethrowTopicError: Boolean(options.rethrowTopicError),
    },
    false,
    `${label}:mdFallback`
  );
  return {
    ok: mdRes.status === 'sent',
    message: mdRes.message,
    deliveredAsMarkdown: mdRes.status === 'sent',
  };
}
