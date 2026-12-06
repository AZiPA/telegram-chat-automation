import {
  HEADERS,
  LABELS,
  MAX_DELETE_BATCH,
  formatTimestamp,
  getMediaTypeLabel,
  toTimestampMs,
} from '../config.js';
import { entitiesToRichHtml } from './entities.js';
import {
  fitsBothRichStages,
  formatReportTimestamp,
  renderMetaHeader,
  shouldUseExpandableQuote,
} from './formatBlocks.js';
import { escapeRichHtml, textToRichHtml } from './html.js';
import { buildFittedRichChunks } from './textChunk.js';

export const BATCH_MAX_RICH_CHUNKS = 3;
export const CLASSIC_BATCH_MAX_CHUNKS = 3;

const CLASSIC_MEDIA_TYPES = new Set([
  'photo',
  'video',
  'voice',
  'document',
  'audio',
  'animation',
  'video_note',
  'sticker',
]);
const PLAIN_BATCH_TITLE = '🗑 Messages Deleted';
const PLAIN_SUMMARY_TITLE = '🗑 Messages Deleted (Batch Summary)';
const MAX_FOOTER_UNARCHIVED_IDS = 10;
const PROVISIONAL_TOTAL_FLOOR = 999;
const SUMMARY_SNIPPET_LENGTHS = [60, 35, 20, 0];

function isRichRow(row) {
  return Boolean(row && (row.mediaType === 'rich_message' || row.extra?.isRichMessage));
}

function isTextLike(row) {
  return Boolean(row && (row.mediaType === 'text' || row.mediaType === 'rich_message'));
}

function isClassicMedia(row) {
  return Boolean(row && CLASSIC_MEDIA_TYPES.has(row.mediaType));
}

function sortChronological(rows) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((a, b) => (a?.messageId ?? 0) - (b?.messageId ?? 0));
}

function lookupMediaIndex(mediaIndexByRowId, rowId) {
  if (!mediaIndexByRowId || rowId == null) return null;
  if (mediaIndexByRowId instanceof Map) {
    const v = mediaIndexByRowId.get(rowId);
    return typeof v === 'number' ? v : null;
  }
  if (typeof mediaIndexByRowId === 'object') {
    const v = mediaIndexByRowId[rowId] ?? mediaIndexByRowId[String(rowId)];
    return typeof v === 'number' ? v : null;
  }
  return null;
}

function formatViaBotCompact(viaBot) {
  if (!viaBot || typeof viaBot !== 'object') return null;
  if (typeof viaBot.username === 'string' && viaBot.username.trim().length > 0) {
    return `@${viaBot.username.trim().replace(/^@/, '')}`;
  }
  if (typeof viaBot.firstName === 'string' && viaBot.firstName.trim().length > 0) {
    return viaBot.firstName.trim();
  }
  if (typeof viaBot.id === 'number' && Number.isSafeInteger(viaBot.id)) {
    return `Bot [${viaBot.id}]`;
  }
  return null;
}

function truncateUtf16Safe(str, maxLen) {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let end = Math.max(1, maxLen - 1);
  if (end > 0 && str.charCodeAt(end - 1) >= 0xd800 && str.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${str.slice(0, end)}…`;
}

function formatShortUtcTime(value) {
  const ms = toTimestampMs(value);
  if (ms === null || ms <= 0) return '--:-- UTC';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/**
 * Formats concise plain-text footer notes for unarchived deleted IDs and batch overflow count.
 * Shared by both single-delete (`claimedRows.length === 1`) and batch-delete footers.
 *
 * @param {number[]} [unarchivedIds]
 * @param {number} [overflowCount]
 * @returns {string[]}
 */
export function formatBatchFooterNotes(unarchivedIds = [], overflowCount = 0) {
  const notes = [];
  const safeIds = Array.isArray(unarchivedIds)
    ? [...new Set(unarchivedIds.filter((id) => typeof id === 'number'))].sort((a, b) => a - b)
    : [];

  if (safeIds.length > 0) {
    const noun = safeIds.length === 1 ? 'message' : 'messages';
    const sample = safeIds.slice(0, MAX_FOOTER_UNARCHIVED_IDS).map((id) => `#${id}`).join(', ');
    const more = safeIds.length > MAX_FOOTER_UNARCHIVED_IDS
      ? ` +${safeIds.length - MAX_FOOTER_UNARCHIVED_IDS} more`
      : '';
    notes.push(`ℹ️ ${safeIds.length} unarchived ${noun} also deleted (${sample}${more}).`);
  }

  const safeOverflow =
    typeof overflowCount === 'number' && Number.isFinite(overflowCount) && overflowCount > 0
      ? Math.floor(overflowCount)
      : 0;
  if (safeOverflow > 0) {
    const noun = safeOverflow === 1 ? 'message' : 'messages';
    notes.push(
      `⚠️ ${safeOverflow} additional deleted ${noun} skipped due to the batch limit (${MAX_DELETE_BATCH} per update).`
    );
  }

  return notes;
}

/**
 * Computes summary counts for a deleted message batch.
 *
 * @param {object[]} rows
 * @param {number[]} [unarchivedIds=[]]
 * @param {number} [overflowCount=0]
 * @param {number} [explicitEmbeddedMediaCount]
 * @returns {object}
 */
export function computeBatchStats(
  rows,
  unarchivedIds = [],
  overflowCount = 0,
  explicitEmbeddedMediaCount
) {
  const sorted = sortChronological(rows);
  let textCount = 0;
  let richCount = 0;
  let classicMediaCount = 0;
  let otherCount = 0;
  let extraEmbeddedCount = 0;
  const senderSet = new Set();

  for (const row of sorted) {
    if (!row || typeof row !== 'object') continue;
    if (row.senderName) senderSet.add(row.senderName);
    if (isRichRow(row)) {
      richCount += 1;
      if (typeof row.extra?.richMediaCount === 'number' && row.extra.richMediaCount > 0) {
        extraEmbeddedCount += row.extra.richMediaCount;
      }
    } else if (row.mediaType === 'text') {
      textCount += 1;
    } else if (isClassicMedia(row)) {
      classicMediaCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const embeddedMediaCount =
    typeof explicitEmbeddedMediaCount === 'number' && explicitEmbeddedMediaCount >= 0
      ? explicitEmbeddedMediaCount
      : extraEmbeddedCount;
  const unarchivedCount = Array.isArray(unarchivedIds)
    ? new Set(unarchivedIds.filter((id) => typeof id === 'number')).size
    : 0;
  const safeOverflow =
    typeof overflowCount === 'number' && Number.isFinite(overflowCount) && overflowCount > 0
      ? Math.floor(overflowCount)
      : 0;

  return {
    totalClaimed: sorted.length,
    textCount,
    richCount,
    classicMediaCount,
    otherCount,
    embeddedMediaCount,
    unarchivedCount,
    overflowCount: safeOverflow,
    firstMessageId: sorted[0]?.messageId ?? null,
    lastMessageId: sorted[sorted.length - 1]?.messageId ?? null,
    distinctSenders: senderSet.size,
  };
}

function formatStatsLine(stats) {
  const parts = [`${stats.totalClaimed} archived`];
  if (stats.textCount > 0) parts.push(`${stats.textCount} text`);
  if (stats.richCount > 0) parts.push(`${stats.richCount} rich`);
  if (stats.classicMediaCount > 0) {
    const emb = stats.embeddedMediaCount > 0 ? ` (+${stats.embeddedMediaCount} embedded)` : '';
    parts.push(`${stats.classicMediaCount} media${emb}`);
  } else if (stats.embeddedMediaCount > 0) {
    parts.push(`${stats.embeddedMediaCount} embedded media`);
  }
  if (stats.otherCount > 0) parts.push(`${stats.otherCount} other`);
  if (stats.unarchivedCount > 0) parts.push(`${stats.unarchivedCount} unarchived`);
  if (stats.overflowCount > 0) parts.push(`${stats.overflowCount} skipped`);
  return parts.join(' • ');
}

function formatClassicMediaTag(row, mediaIndexByRowId) {
  const label = getMediaTypeLabel(row.mediaType);
  const idx = lookupMediaIndex(mediaIndexByRowId, row.id);
  const unavailable = !row.fileId ? ' — unavailable' : '';
  const idxSuffix = idx !== null ? ` #${idx}` : '';
  const docName =
    row.mediaType === 'document' && typeof row.fileName === 'string' && row.fileName.trim()
      ? `: ${row.fileName.trim().replace(/\s+/g, ' ')}`
      : '';
  const albumTag = row.mediaGroupId ? ' (album)' : '';
  return `[${label}${idxSuffix}${docName}${unavailable}]${albumTag}`;
}

function formatIdRange(stats) {
  if (stats.firstMessageId == null) return 'Unknown';
  if (stats.firstMessageId === stats.lastMessageId) return `#${stats.firstMessageId}`;
  return `#${stats.firstMessageId}–#${stats.lastMessageId}`;
}

function renderBatchHeaderHtml(titleHtml, meta, stats, useHtmlTime, partIndex, totalParts) {
  const partSuffix = totalParts > 1 ? ` (Part ${partIndex}/${totalParts})` : '';
  const fullTitle = `${titleHtml}${partSuffix}`;
  if (partIndex > 1) {
    return renderMetaHeader(fullTitle, [`${LABELS.chat}: ${escapeRichHtml(meta.chat)}`]);
  }
  const lines = [
    `${LABELS.count}: ${escapeRichHtml(formatStatsLine(stats))}`,
    `${LABELS.sender}: ${escapeRichHtml(meta.sender)}`,
    `${LABELS.chat}: ${escapeRichHtml(meta.chat)}`,
    `${LABELS.deletedAt}: ${formatReportTimestamp(meta.deletedAt, useHtmlTime)}`,
  ];
  return renderMetaHeader(fullTitle, lines);
}

function renderBatchFooterHtml(stats, footerNotes, includeExtraNotes) {
  const lines = [`${LABELS.messageId}: <code>${escapeRichHtml(formatIdRange(stats))}</code>`];
  if (includeExtraNotes && footerNotes.length > 0) {
    for (const note of footerNotes) lines.push(escapeRichHtml(note));
  }
  return `<footer>${lines.join('<br>')}</footer>`;
}

function buildPlainBatchHeaderLines(title, meta, stats, partIndex, totalParts) {
  const partSuffix = totalParts > 1 ? ` (Part ${partIndex}/${totalParts})` : '';
  if (partIndex > 1) return [`${title}${partSuffix}`, `${LABELS.chat}: ${meta.chat}`];
  return [
    `${title}${partSuffix}`,
    `${LABELS.count}: ${formatStatsLine(stats)}`,
    `${LABELS.sender}: ${meta.sender}`,
    `${LABELS.chat}: ${meta.chat}`,
    `${LABELS.deletedAt}: ${formatTimestamp(meta.deletedAt)}`,
  ];
}

function renderInlineBodyHtml(rawText, entities, useEntities) {
  if (useEntities && Array.isArray(entities) && entities.length > 0) {
    const rendered = entitiesToRichHtml(rawText, entities);
    if (rendered !== null) return rendered;
  }
  return textToRichHtml(rawText);
}

function buildEntryDescriptor(row, showSender, mediaIndexByRowId) {
  const msgId = row.messageId ?? '?';
  const senderSuffix = showSender && row.senderName ? row.senderName : null;
  const forwardOrigin = row.extra?.forwardOrigin || null;
  const viaBot = formatViaBotCompact(row.extra?.viaBot);

  let badge = null;
  let bodyText = '';
  let bodyEntities = null;
  let isEmptyText = false;

  if (isRichRow(row)) {
    badge = '📝 [Rich Message]';
    bodyText = typeof row.text === 'string' ? row.text : '';
    bodyEntities = Array.isArray(row.entities) ? row.entities : null;
    isEmptyText = bodyText.length === 0;
  } else if (isTextLike(row)) {
    bodyText = typeof row.text === 'string' ? row.text : '';
    bodyEntities = Array.isArray(row.entities) ? row.entities : null;
    isEmptyText = bodyText.length === 0;
  } else if (isClassicMedia(row)) {
    badge = formatClassicMediaTag(row, mediaIndexByRowId);
    bodyText = typeof row.caption === 'string' ? row.caption : '';
    bodyEntities = Array.isArray(row.captionEntities) ? row.captionEntities : null;
  } else if (row.mediaType === 'view_once_placeholder') {
    badge = '[View-Once Media]';
    bodyText = row.caption
      ? `${LABELS.viewOnceUnavailable}\n${row.caption}`
      : LABELS.viewOnceUnavailable;
  } else {
    bodyText =
      [row.extra?.summary, row.caption].filter(Boolean).join('\n') || LABELS.otherContent;
  }

  return {
    msgId,
    createdAt: row.createdAt,
    senderSuffix,
    forwardOrigin,
    viaBot,
    badge,
    bodyText,
    bodyEntities,
    isEmptyText,
  };
}

function renderEntryMetaLineHtml(desc, useHtmlTime, contLabel = '') {
  const parts = [
    `<b>#${escapeRichHtml(String(desc.msgId))}${contLabel ? ` ${escapeRichHtml(contLabel)}` : ''}</b>`,
    formatReportTimestamp(desc.createdAt, useHtmlTime),
  ];
  if (desc.senderSuffix) parts.push(escapeRichHtml(desc.senderSuffix));
  if (desc.badge && !contLabel) parts.push(`<i>${escapeRichHtml(desc.badge)}</i>`);
  const extraLines = [];
  if (!contLabel && desc.forwardOrigin) {
    extraLines.push(`${LABELS.forwardOrigin}: ${escapeRichHtml(desc.forwardOrigin)}`);
  }
  if (!contLabel && desc.viaBot) {
    extraLines.push(`🤖 via ${escapeRichHtml(desc.viaBot)}`);
  }
  return `<p>${[parts.join(' • '), ...extraLines].join('<br>')}</p>`;
}

function renderEntryPlain(desc, bodyOverride = null, contLabel = '') {
  const body = bodyOverride !== null ? bodyOverride : desc.bodyText;
  const headerParts = [
    `#${desc.msgId}${contLabel ? ` ${contLabel}` : ''}`,
    formatTimestamp(desc.createdAt),
  ];
  if (desc.senderSuffix) headerParts.push(desc.senderSuffix);
  if (desc.badge && !contLabel) headerParts.push(desc.badge);

  const lines = [headerParts.join(' • ')];
  if (!contLabel && desc.forwardOrigin) {
    lines.push(`${LABELS.forwardOrigin}: ${desc.forwardOrigin}`);
  }
  if (!contLabel && desc.viaBot) {
    lines.push(`🤖 via ${desc.viaBot}`);
  }
  if (body.length > 0) {
    lines.push(body);
  } else if (desc.isEmptyText) {
    lines.push(LABELS.emptyText);
  }
  return lines.join('\n');
}

function renderEntryPair(desc, bodyOverride = null, useEntities = true, contLabel = '') {
  const body = bodyOverride !== null ? bodyOverride : desc.bodyText;
  const ents = bodyOverride === null && useEntities ? desc.bodyEntities : null;
  const metaS1 = renderEntryMetaLineHtml(desc, true, contLabel);
  const metaS2 = renderEntryMetaLineHtml(desc, false, contLabel);

  let quoteS1 = '';
  let quoteS2 = '';
  if (body.length > 0) {
    const open = shouldUseExpandableQuote(body) ? '<blockquote expandable>' : '<blockquote>';
    quoteS1 = `${open}${renderInlineBodyHtml(body, ents, useEntities)}</blockquote>`;
    quoteS2 = `${open}${textToRichHtml(body)}</blockquote>`;
  } else if (desc.isEmptyText) {
    const emptyBlock = `<blockquote><i>${escapeRichHtml(LABELS.emptyText)}</i></blockquote>`;
    quoteS1 = emptyBlock;
    quoteS2 = emptyBlock;
  }

  return {
    s1: quoteS1 ? `${metaS1}\n${quoteS1}` : metaS1,
    s2: quoteS2 ? `${metaS2}\n${quoteS2}` : metaS2,
    plain: renderEntryPlain(desc, bodyOverride, contLabel),
  };
}

function assembleChunkHtml(entries, meta, stats, footerNotes, partIndex, totalParts, includeFooterNotes) {
  const headS1 = renderBatchHeaderHtml(HEADERS.deletedBatch, meta, stats, true, partIndex, totalParts);
  const headS2 = renderBatchHeaderHtml(HEADERS.deletedBatch, meta, stats, false, partIndex, totalParts);
  const foot = renderBatchFooterHtml(stats, footerNotes, includeFooterNotes);
  const bodyS1 = entries.map((e) => e.s1).join('\n');
  const bodyS2 = entries.map((e) => e.s2).join('\n');
  return {
    richHtml: [headS1, '<hr/>', bodyS1, foot].join('\n'),
    richEscapedHtml: [headS2, '<hr/>', bodyS2, foot].join('\n'),
  };
}

function splitOversizedEntry(desc, meta, stats, footerNotes) {
  const pieces = buildFittedRichChunks(desc.bodyText, (chunkText, idx, total) => {
    const contLabel = total > 1 ? `(cont. ${idx}/${total})` : '';
    const pair = renderEntryPair(desc, chunkText, false, contLabel);
    const assembled = assembleChunkHtml(
      [pair],
      meta,
      stats,
      footerNotes,
      1,
      PROVISIONAL_TOTAL_FLOOR,
      true
    );
    return assembled.richHtml;
  });

  const total = pieces.length;
  return pieces.map((piece, idx) =>
    renderEntryPair(desc, piece.text, false, total > 1 ? `(cont. ${idx + 1}/${total})` : '')
  );
}

function packEntryPairs(pairs, meta, stats, footerNotes, totalFloor) {
  const groups = [];
  let current = [];

  for (const pair of pairs) {
    const candidate = [...current, pair];
    const testPartIndex = groups.length === 0 ? 1 : groups.length + 1;
    const { richHtml, richEscapedHtml } = assembleChunkHtml(
      candidate,
      meta,
      stats,
      footerNotes,
      testPartIndex,
      totalFloor,
      true
    );
    if (fitsBothRichStages(richHtml, richEscapedHtml)) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      groups.push(current);
    }
    current = [pair];
  }

  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

/**
 * Builds 1 compact Rich Summary/Index payload guaranteed to pass `isWithinRichLimits`
 * even for 100 entries with long UTF-8/emoji/CJK text.
 *
 * @param {object} params
 * @returns {{ richHtml: string, richEscapedHtml: string, plainFallbackText: string, stats: object }}
 */
export function buildRichBatchSummaryPayload({
  rows,
  chatLabel,
  deletedAt,
  unarchivedIds = [],
  overflowCount = 0,
  mediaIndexByRowId = null,
  embeddedMediaCount,
}) {
  const sorted = sortChronological(rows);
  const stats = computeBatchStats(sorted, unarchivedIds, overflowCount, embeddedMediaCount);
  const chat = chatLabel || 'Unknown';
  const sender =
    stats.distinctSenders > 1
      ? `${sorted[0]?.senderName || chat} (+${stats.distinctSenders - 1} more)`
      : sorted[0]?.senderName || chat;
  const meta = { sender, chat, deletedAt };
  const footerNotes = formatBatchFooterNotes(unarchivedIds, overflowCount);
  const noteText =
    `📄 Full digest exceeds ${BATCH_MAX_RICH_CHUNKS} Rich messages — complete archive is attached as a .md file below.`;

  const formatIndexLine = (row, snippetLen) => {
    const time = formatShortUtcTime(row.createdAt);
    let preview = '';
    if (isClassicMedia(row)) {
      const tag = formatClassicMediaTag(row, mediaIndexByRowId);
      const cap = typeof row.caption === 'string' ? row.caption.replace(/\s+/g, ' ').trim() : '';
      preview = cap && snippetLen > 0 ? `${tag} ${truncateUtf16Safe(cap, snippetLen)}` : tag;
    } else if (isRichRow(row)) {
      const txt = typeof row.text === 'string' ? row.text.replace(/\s+/g, ' ').trim() : '';
      preview = txt && snippetLen > 0 ? `📝 ${truncateUtf16Safe(txt, snippetLen)}` : '📝 [Rich Message]';
    } else if (row.mediaType === 'view_once_placeholder') {
      preview = '[View-Once Media]';
    } else if (row.mediaType === 'other') {
      const sum = [row.extra?.summary, row.caption].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      preview = sum && snippetLen > 0 ? truncateUtf16Safe(sum, snippetLen) : LABELS.otherContent;
    } else {
      const txt = typeof row.text === 'string' ? row.text.replace(/\s+/g, ' ').trim() : '';
      preview =
        txt.length === 0
          ? LABELS.emptyText
          : snippetLen > 0
            ? truncateUtf16Safe(txt, snippetLen)
            : '[Text]';
    }
    return `#${row.messageId ?? '?'} [${time}] ${preview}`;
  };

  const renderWithLines = (indexLines) => {
    const headS1 = renderBatchHeaderHtml(
      `${HEADERS.deletedBatch} <i>(Summary)</i>`,
      meta,
      stats,
      true,
      1,
      1
    );
    const headS2 = renderBatchHeaderHtml(
      `${HEADERS.deletedBatch} <i>(Summary)</i>`,
      meta,
      stats,
      false,
      1,
      1
    );
    const noteHtml = `<p>${escapeRichHtml(noteText)}</p>`;
    const indexHtml =
      indexLines.length > 0
        ? `<blockquote expandable>${indexLines.map((l) => escapeRichHtml(l)).join('<br>')}</blockquote>`
        : '';
    const foot = renderBatchFooterHtml(stats, footerNotes, true);
    const richHtml = [headS1, '<hr/>', noteHtml, indexHtml, foot].filter(Boolean).join('\n');
    const richEscapedHtml = [headS2, '<hr/>', noteHtml, indexHtml, foot].filter(Boolean).join('\n');
    const plainLines = [
      ...buildPlainBatchHeaderLines(PLAIN_SUMMARY_TITLE, meta, stats, 1, 1),
      LABELS.divider,
      noteText,
      '',
      ...indexLines,
      '',
      `${LABELS.messageId}: ${formatIdRange(stats)}`,
      ...footerNotes,
    ];
    return { richHtml, richEscapedHtml, plainFallbackText: plainLines.join('\n'), stats };
  };

  for (const snippetLen of SUMMARY_SNIPPET_LENGTHS) {
    const lines = sorted.map((row) => formatIndexLine(row, snippetLen));
    const rendered = renderWithLines(lines);
    if (fitsBothRichStages(rendered.richHtml, rendered.richEscapedHtml)) {
      return rendered;
    }
  }

  // Hard fallback if even 100 zero-snippet lines exceed limits: shrink visible count.
  const baseLines = sorted.map((row) => formatIndexLine(row, 0));
  for (let count = Math.min(baseLines.length - 1, 50); count >= 0; count -= 5) {
    const omitted = baseLines.length - count;
    const lines =
      count > 0
        ? [...baseLines.slice(0, count), `… and ${omitted} more entries (see attached .md file).`]
        : [`${baseLines.length} deleted entries (see attached .md file).`];
    const rendered = renderWithLines(lines);
    if (fitsBothRichStages(rendered.richHtml, rendered.richEscapedHtml)) {
      return rendered;
    }
  }

  return renderWithLines([]);
}

/**
 * Builds 1+ Rich digest chunk payloads for up to 100 deleted messages in chronological order.
 * Flags `exceedsRichThreshold` when `chunks.length > maxRichChunks` (default 3).
 *
 * @param {object} params
 * @returns {{
 *   chunks: Array<{ richHtml: string, richEscapedHtml: string, plainFallbackText: string, entryCount: number }>,
 *   exceedsRichThreshold: boolean,
 *   stats: object,
 * }}
 */
export function buildRichBatchDigest({
  rows,
  chatLabel,
  deletedAt,
  unarchivedIds = [],
  overflowCount = 0,
  mediaIndexByRowId = null,
  embeddedMediaCount,
  maxRichChunks = BATCH_MAX_RICH_CHUNKS,
}) {
  const sorted = sortChronological(rows);
  const stats = computeBatchStats(sorted, unarchivedIds, overflowCount, embeddedMediaCount);
  if (sorted.length === 0) {
    return { chunks: [], exceedsRichThreshold: false, stats };
  }

  const chat = chatLabel || 'Unknown';
  const sender =
    stats.distinctSenders > 1
      ? `${sorted[0]?.senderName || chat} (+${stats.distinctSenders - 1} more)`
      : sorted[0]?.senderName || chat;
  const meta = { sender, chat, deletedAt };
  const showSender = stats.distinctSenders > 1;
  const footerNotes = formatBatchFooterNotes(unarchivedIds, overflowCount);

  const pairs = [];
  for (const row of sorted) {
    const desc = buildEntryDescriptor(row, showSender, mediaIndexByRowId);
    const withEnts = renderEntryPair(desc, null, true);
    const soloWithEnts = assembleChunkHtml(
      [withEnts],
      meta,
      stats,
      footerNotes,
      1,
      PROVISIONAL_TOTAL_FLOOR,
      true
    );
    if (fitsBothRichStages(soloWithEnts.richHtml, soloWithEnts.richEscapedHtml)) {
      pairs.push(withEnts);
      continue;
    }

    if (Array.isArray(desc.bodyEntities) && desc.bodyEntities.length > 0) {
      const withoutEnts = renderEntryPair(desc, null, false);
      const soloPlain = assembleChunkHtml(
        [withoutEnts],
        meta,
        stats,
        footerNotes,
        1,
        PROVISIONAL_TOTAL_FLOOR,
        true
      );
      if (fitsBothRichStages(soloPlain.richHtml, soloPlain.richEscapedHtml)) {
        pairs.push(withoutEnts);
        continue;
      }
    }

    pairs.push(...splitOversizedEntry(desc, meta, stats, footerNotes));
  }

  let totalFloor = PROVISIONAL_TOTAL_FLOOR;
  let groups = packEntryPairs(pairs, meta, stats, footerNotes, totalFloor);

  for (let pass = 0; pass < 2; pass += 1) {
    const totalParts = groups.length;
    const allFit = groups.every((group, idx) => {
      const isLast = idx === totalParts - 1;
      const { richHtml, richEscapedHtml } = assembleChunkHtml(
        group,
        meta,
        stats,
        footerNotes,
        idx + 1,
        totalParts,
        isLast
      );
      return fitsBothRichStages(richHtml, richEscapedHtml);
    });
    if (allFit) break;
    totalFloor = Math.max(totalFloor, totalParts * 10);
    groups = packEntryPairs(pairs, meta, stats, footerNotes, totalFloor);
  }

  const totalParts = groups.length;
  const chunks = groups.map((group, idx) => {
    const partIndex = idx + 1;
    const isLast = idx === totalParts - 1;
    const { richHtml, richEscapedHtml } = assembleChunkHtml(
      group,
      meta,
      stats,
      footerNotes,
      partIndex,
      totalParts,
      isLast
    );
    const plainFooterLines = [`${LABELS.messageId}: ${formatIdRange(stats)}`];
    if (isLast && footerNotes.length > 0) {
      plainFooterLines.push(...footerNotes);
    }
    const plainFallbackText = [
      ...buildPlainBatchHeaderLines(PLAIN_BATCH_TITLE, meta, stats, partIndex, totalParts),
      LABELS.divider,
      group.map((e) => e.plain).join('\n\n──────────\n\n'),
      '',
      ...plainFooterLines,
    ].join('\n');

    return {
      richHtml,
      richEscapedHtml,
      plainFallbackText,
      entryCount: group.length,
    };
  });

  const threshold =
    typeof maxRichChunks === 'number' && maxRichChunks > 0
      ? Math.floor(maxRichChunks)
      : BATCH_MAX_RICH_CHUNKS;

  return {
    chunks,
    exceedsRichThreshold: chunks.length > threshold,
    stats,
  };
}

/**
 * Builds clean classic chronological text digest and compact HTML header/summary
 * for `textReportFormat === 'classic'` (up to 100 messages).
 *
 * @param {object} params
 * @returns {{ headerHtml: string, digestText: string, summaryHtml: string, summaryPlainText: string, stats: object }}
 */
export function buildClassicBatchDigest({
  rows,
  chatLabel,
  deletedAt,
  unarchivedIds = [],
  overflowCount = 0,
  mediaIndexByRowId = null,
  embeddedMediaCount,
}) {
  const sorted = sortChronological(rows);
  const stats = computeBatchStats(sorted, unarchivedIds, overflowCount, embeddedMediaCount);
  const chat = chatLabel || 'Unknown';
  const sender =
    stats.distinctSenders > 1
      ? `${sorted[0]?.senderName || chat} (+${stats.distinctSenders - 1} more)`
      : sorted[0]?.senderName || chat;
  const showSender = stats.distinctSenders > 1;
  const footerNotes = formatBatchFooterNotes(unarchivedIds, overflowCount);

  const headerLines = [
    HEADERS.deletedBatch,
    `${LABELS.count}: ${escapeRichHtml(formatStatsLine(stats))}`,
    `${LABELS.sender}: ${escapeRichHtml(sender)}`,
    `${LABELS.chat}: ${escapeRichHtml(chat)}`,
    `${LABELS.deletedAt}: ${formatReportTimestamp(deletedAt, true)}`,
    LABELS.divider,
  ];
  const headerHtml = headerLines.join('\n');

  const entries = sorted.map((row) =>
    renderEntryPlain(buildEntryDescriptor(row, showSender, mediaIndexByRowId))
  );
  const footerBlock = [
    `${LABELS.messageId}: ${formatIdRange(stats)}`,
    ...footerNotes,
  ].join('\n');
  const digestText =
    entries.length > 0 ? `${entries.join('\n\n──────────\n\n')}\n\n${footerBlock}` : footerBlock;

  const noteLine =
    `📄 Full digest exceeds ${CLASSIC_BATCH_MAX_CHUNKS} classic messages — complete archive attached as a .md file below.`;
  const summaryHtml = [
    `${HEADERS.deletedBatch} <i>(Summary)</i>`,
    `${LABELS.count}: ${escapeRichHtml(formatStatsLine(stats))}`,
    `${LABELS.sender}: ${escapeRichHtml(sender)}`,
    `${LABELS.chat}: ${escapeRichHtml(chat)}`,
    `${LABELS.deletedAt}: ${formatReportTimestamp(deletedAt, true)}`,
    `${LABELS.messageId}: <code>${escapeRichHtml(formatIdRange(stats))}</code>`,
    ...footerNotes.map((n) => escapeRichHtml(n)),
    '',
    escapeRichHtml(noteLine),
  ].join('\n');

  const summaryPlainText = [
    PLAIN_SUMMARY_TITLE,
    `${LABELS.count}: ${formatStatsLine(stats)}`,
    `${LABELS.sender}: ${sender}`,
    `${LABELS.chat}: ${chat}`,
    `${LABELS.deletedAt}: ${formatTimestamp(deletedAt)}`,
    `${LABELS.messageId}: ${formatIdRange(stats)}`,
    ...footerNotes,
    '',
    noteLine,
  ].join('\n');

  return { headerHtml, digestText, summaryHtml, summaryPlainText, stats };
}
