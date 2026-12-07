import { db } from 'sdk';
import { eq, inArray } from 'sdk/db';
import { richMessageData } from '../../schema.js';
import { projectRichMedia } from '../rich/project/media.js';
import { CURRENT_RICH_SCHEMA_VER } from '../rich/spec/registry.js';
import { upcastRichMessage } from '../rich/spec/upcasters.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(value) {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Hydrates a `rich_message_data` row (both Phase 4A v2 rows and legacy pre-4A v1 rows):
 * - Upcasts `rawRich` non-destructively to canonical Bot API 10.5 shape.
 * - Computes `mediaItems` deterministically on read from canonical `rawRich` (falling
 *   back to stored `row.mediaItems` only when `rawRich?.blocks` is absent).
 *
 * @param {object|null|undefined} row
 * @returns {object|null}
 */
function hydrateRichDataRow(row) {
  if (!row || typeof row !== 'object') return null;

  const parsedRaw = parseJsonObject(row.rawRich);
  const hasBlocks = Boolean(parsedRaw && Array.isArray(parsedRaw.blocks));
  const canonicalRaw = hasBlocks ? upcastRichMessage(parsedRaw) : (parsedRaw ?? {});
  const mediaItems = hasBlocks
    ? projectRichMedia(canonicalRaw, { alreadyUpcast: true }).items
    : parseJsonArray(row.mediaItems);

  const schemaVer =
    typeof row.schemaVer === 'number' && Number.isInteger(row.schemaVer) && row.schemaVer > 0
      ? row.schemaVer
      : 1;

  return {
    ...row,
    schemaVer,
    rawRich: canonicalRaw,
    mediaItems,
    mediaFingerprint: typeof row.mediaFingerprint === 'string' ? row.mediaFingerprint : '',
    contentFingerprint: typeof row.contentFingerprint === 'string' ? row.contentFingerprint : null,
    stats: parseJsonObject(row.stats),
  };
}

/**
 * Builds the deterministic primary key `${connId}:${chatId}:${msgId}` for `rich_message_data`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number} messageId
 * @returns {string}
 */
export function makeRichDataId(connectionId, chatId, messageId) {
  return `${String(connectionId)}:${String(chatId)}:${String(messageId)}`;
}

/**
 * Inserts or updates a `rich_message_data` row for an archived or edited Rich Message.
 * Writes `mediaItems: []` (2 bytes) on new/updated rows because `mediaItems` is computed
 * deterministically on read from canonical trimmed `rawRich`.
 *
 * @param {{
 *   connectionId: string,
 *   chatId: number,
 *   messageId: number,
 *   schemaVer?: number,
 *   rawRich: object,
 *   mediaFingerprint: string,
 *   contentFingerprint?: string|null,
 *   stats?: object|null,
 *   createdAt?: Date,
 * }} params
 * @returns {Promise<void>}
 */
export async function upsertRichMessageData({
  connectionId,
  chatId,
  messageId,
  schemaVer = CURRENT_RICH_SCHEMA_VER,
  rawRich,
  mediaFingerprint,
  contentFingerprint = null,
  stats = null,
  createdAt = new Date(),
}) {
  const id = makeRichDataId(connectionId, chatId, messageId);
  const safeSchemaVer =
    typeof schemaVer === 'number' && Number.isInteger(schemaVer) && schemaVer > 0
      ? schemaVer
      : CURRENT_RICH_SCHEMA_VER;
  const safeRawRich = isPlainObject(rawRich) ? rawRich : {};
  const safeFp = typeof mediaFingerprint === 'string' ? mediaFingerprint : '';
  const safeContentFp = typeof contentFingerprint === 'string' && contentFingerprint.length > 0
    ? contentFingerprint
    : null;
  const safeStats = isPlainObject(stats) ? stats : null;

  await db
    .insert(richMessageData)
    .values({
      id,
      chatId,
      messageId,
      schemaVer: safeSchemaVer,
      rawRich: safeRawRich,
      mediaItems: [],
      mediaFingerprint: safeFp,
      contentFingerprint: safeContentFp,
      stats: safeStats,
      createdAt,
    })
    .onConflictDoUpdate({
      target: richMessageData.id,
      set: {
        schemaVer: safeSchemaVer,
        rawRich: safeRawRich,
        mediaItems: [],
        mediaFingerprint: safeFp,
        contentFingerprint: safeContentFp,
        stats: safeStats,
      },
    })
    .run();
}

/**
 * Fetches and hydrates a single `rich_message_data` row by `(connectionId, chatId, messageId)`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number} messageId
 * @returns {Promise<object|null>}
 */
export async function findRichMessageData(connectionId, chatId, messageId) {
  const id = makeRichDataId(connectionId, chatId, messageId);
  const row = await db
    .select()
    .from(richMessageData)
    .where(eq(richMessageData.id, id))
    .get();
  return hydrateRichDataRow(row);
}

/**
 * Fetches and hydrates multiple `rich_message_data` rows for a chat in one query, keyed by `messageId`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number[]} messageIds
 * @returns {Promise<Map<number, object>>}
 */
export async function findRichMessageDataByIds(connectionId, chatId, messageIds) {
  const result = new Map();
  if (!Array.isArray(messageIds) || messageIds.length === 0) return result;

  const uniqueMsgIds = [...new Set(messageIds.filter((n) => typeof n === 'number'))];
  if (uniqueMsgIds.length === 0) return result;

  const ids = uniqueMsgIds.map((msgId) => makeRichDataId(connectionId, chatId, msgId));
  const condition =
    ids.length === 1 ? eq(richMessageData.id, ids[0]) : inArray(richMessageData.id, ids);
  const rows = await db.select().from(richMessageData).where(condition).all();

  for (const row of rows) {
    const hydrated = hydrateRichDataRow(row);
    if (hydrated) result.set(hydrated.messageId, hydrated);
  }
  return result;
}
