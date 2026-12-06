import { db } from 'sdk';
import { eq, sql } from 'sdk/db';
import { reportExports } from '../../schema.js';
import { RETENTION_DAYS, toTimestampMs, toUnixSeconds } from '../config.js';

const BASE64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ID_BYTE_LEN = 9; // 72 bits -> 12 base64url chars -> "md:b:<id>" is 17 UTF-8 bytes (< 64)
const MAX_CREATE_ATTEMPTS = 3;

function encodeBase64Url9Bytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += BASE64URL_CHARS[(n >>> 18) & 63];
    out += BASE64URL_CHARS[(n >>> 12) & 63];
    out += BASE64URL_CHARS[(n >>> 6) & 63];
    out += BASE64URL_CHARS[n & 63];
  }
  return out;
}

/**
 * Generates a 12-character URL-safe export ID (`md:b:<id>` / `md:r:<id>` = 17 UTF-8 bytes).
 *
 * @returns {string}
 */
export function generateReportExportId() {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(ID_BYTE_LEN);
    globalThis.crypto.getRandomValues(bytes);
    return encodeBase64Url9Bytes(bytes);
  }

  let out = Date.now().toString(36).slice(-4);
  while (out.length < 12) {
    out += BASE64URL_CHARS[Math.floor(Math.random() * BASE64URL_CHARS.length)];
  }
  return out.slice(0, 12);
}

function extractReturningRows(result, opLabel) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray(result.rows)) {
    console.warn('[reportExportRepo] Unexpected wrapped returning result', {
      op: opLabel,
      rowCount: result.rows.length,
    });
    return result.rows;
  }
  console.warn('[reportExportRepo] Non-array returning result', {
    op: opLabel,
    resultType: result === null ? 'null' : typeof result,
  });
  return [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeReportExportRow(row, contextLabel) {
  if (!row || typeof row !== 'object') return null;
  if (isPlainObject(row.payload)) return row;

  if (typeof row.payload === 'string') {
    try {
      const parsed = JSON.parse(row.payload);
      if (isPlainObject(parsed)) {
        console.warn('[reportExportRepo] Parsed stringified payload JSON', {
          exportId: row.id ?? null,
          context: contextLabel,
        });
        return { ...row, payload: parsed };
      }
      console.error('[reportExportRepo] Parsed payload JSON is not an object', {
        exportId: row.id ?? null,
        context: contextLabel,
        parsedType: parsed === null ? 'null' : typeof parsed,
      });
      return { ...row, payload: null };
    } catch (err) {
      console.error('[reportExportRepo] Failed to parse stringified payload JSON', {
        exportId: row.id ?? null,
        context: contextLabel,
        errorName: err?.name ?? 'Error',
      });
      return { ...row, payload: null };
    }
  }

  console.error('[reportExportRepo] Invalid export payload shape', {
    exportId: row.id ?? null,
    context: contextLabel,
    payloadType: row.payload === null ? 'null' : typeof row.payload,
  });
  return { ...row, payload: null };
}

/**
 * Returns true if the given `report_exports` row is missing or past its `expiresAt` timestamp.
 * Supports `Date` (including cross-realm), unix seconds/ms numbers, numeric strings, and ISO strings,
 * and treats epoch `0` explicitly without falling back to `Date.now()`.
 *
 * @param {object|null|undefined} row
 * @param {Date|number|string} [now=new Date()]
 * @returns {boolean}
 */
export function isReportExportExpired(row, now = new Date()) {
  if (!row || row.expiresAt === null || row.expiresAt === undefined) return true;
  const expiresMs = toTimestampMs(row.expiresAt);
  if (expiresMs === null) return true;
  const parsedNowMs = now !== null && now !== undefined ? toTimestampMs(now) : Date.now();
  const effectiveNowMs = parsedNowMs !== null ? parsedNowMs : Date.now();
  return expiresMs <= effectiveNowMs;
}

/**
 * Persists a new report export descriptor with default TTL `RETENTION_DAYS` and short URL-safe ID.
 *
 * @param {{
 *   kind: string,
 *   peerChatId: number,
 *   payload: object,
 *   ttlDays?: number,
 * }} params
 * @returns {Promise<object>}
 */
export async function createReportExport({
  kind,
  peerChatId,
  payload,
  ttlDays = RETENTION_DAYS,
}) {
  const now = new Date();
  const safeTtlDays =
    typeof ttlDays === 'number' && Number.isFinite(ttlDays) && ttlDays > 0
      ? ttlDays
      : RETENTION_DAYS;
  const expiresAt = new Date(now.getTime() + safeTtlDays * 86400_000);
  const safeKind = typeof kind === 'string' && kind.length > 0 ? kind : 'batch_delete';
  const safePayload = isPlainObject(payload) ? payload : {};

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const id = generateReportExportId();
    const result = await db
      .insert(reportExports)
      .values({
        id,
        kind: safeKind,
        peerChatId,
        payload: safePayload,
        createdAt: now,
        expiresAt,
      })
      .onConflictDoNothing()
      .returning();

    const rows = extractReturningRows(result, 'createReportExport');
    const created = rows[0];
    if (created && typeof created.id === 'string' && created.id.length > 0) {
      return normalizeReportExportRow(created, 'create');
    }
    if (created) {
      console.warn('[reportExportRepo] Created row missing valid string id', {
        attempt,
        idType: created.id === null ? 'null' : typeof created.id,
      });
    }
  }

  throw new Error('Failed to allocate unique report_exports ID');
}

/**
 * Finds a `report_exports` row by its short primary key ID.
 *
 * @param {string} exportId
 * @returns {Promise<object|null>}
 */
export async function findReportExport(exportId) {
  if (typeof exportId !== 'string' || exportId.length === 0) return null;
  const row = await db
    .select()
    .from(reportExports)
    .where(eq(reportExports.id, exportId))
    .get();
  return normalizeReportExportRow(row, 'find');
}

/**
 * Deletes a `report_exports` row by ID (on expiry cleanup or delivery failure/fallback rollback).
 *
 * @param {string} exportId
 * @returns {Promise<void>}
 */
export async function deleteReportExport(exportId) {
  if (typeof exportId !== 'string' || exportId.length === 0) return;
  await db.delete(reportExports).where(eq(reportExports.id, exportId)).run();
}

/**
 * Deletes all `report_exports` rows whose `expires_at` unix seconds timestamp precedes `now`.
 * Uses an explicit integer parameter via `sql` (never raw `Date` objects with `lt()`).
 *
 * @param {Date|number|string} [now=new Date()]
 * @returns {Promise<void>}
 */
export async function pruneExpiredReportExports(now = new Date()) {
  const nowSec = toUnixSeconds(now);
  await db.delete(reportExports).where(sql`${reportExports.expiresAt} < ${nowSec}`).run();
}
