/**
 * Declarative specification registry for Telegram Bot API 10.5 Rich Messages.
 * Single source of truth driving upcasters, generic tree walking, normalization,
 * projections, fingerprinting, Markdown export, and automated coverage tests.
 *
 * Pure leaf module: zero external imports.
 */

export const CURRENT_RICH_SCHEMA_VER = 2;

export const MAX_WALK_DEPTH = 32;

/** Official Telegram Bot API Rich Message limits (`docs/rich-messages.md`). */
export const RICH_BOT_API_LIMITS = Object.freeze({
  maxUtf8Chars: 32768,
  maxBlocks: 500,
  maxNesting: 16,
  maxMedia: 50,
  maxTableCols: 20,
});

/**
 * Mutually exclusive action fields defined on JSON `RichMessageButton`
 * (Bot API 10.3+).
 */
export const RICH_BUTTON_ACTION_KEYS = Object.freeze([
  'url',
  'callback_data',
  'web_app',
  'login_url',
  'switch_inline_query',
  'switch_inline_query_current_chat',
  'switch_inline_query_chosen_chat',
  'copy_text',
  'disabled',
]);

/** Valid `RichMessageButton.style` values (`'link'` is callback-only). */
export const RICH_BUTTON_STYLES = Object.freeze(['primary', 'success', 'danger', 'link']);

/** Valid `RichBlockButtons.align` values. */
export const RICH_BUTTON_ROW_ALIGNS = Object.freeze(['left', 'center', 'right']);

/**
 * Canonical 27 `RichText` object union members (Bot API 10.1–10.5).
 * Plain strings and `Array<RichText>` are handled natively by `core/walk.js`.
 *
 * Each entry declares:
 * - `kind`: `'format' | 'link' | 'entity' | 'leaf' | 'button' | 'anchor' | 'reference'`
 * - `childField`: inline `RichText` child field name (or `null`)
 * - `targetField`: primary hidden target / identifier field name (or `null`)
 * - `fallbackTargetField`: optional defensive alias field name
 * - `prefix`: leading entity marker for prefix-normalized display comparisons
 * - `caseInsensitivePrefixMatch`: whether display vs target ignores ASCII/Unicode case
 * - `isLeafText`: whether `childField` is raw/atomic text (e.g. `code`)
 */
export const RICH_TEXT_SPEC = Object.freeze({
  bold: Object.freeze({
    type: 'bold',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  italic: Object.freeze({
    type: 'italic',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  underline: Object.freeze({
    type: 'underline',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  strikethrough: Object.freeze({
    type: 'strikethrough',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  spoiler: Object.freeze({
    type: 'spoiler',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  subscript: Object.freeze({
    type: 'subscript',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  superscript: Object.freeze({
    type: 'superscript',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  marked: Object.freeze({
    type: 'marked',
    kind: 'format',
    childField: 'text',
    targetField: null,
  }),
  code: Object.freeze({
    type: 'code',
    kind: 'format',
    childField: 'text',
    targetField: null,
    isLeafText: true,
  }),
  date_time: Object.freeze({
    type: 'date_time',
    kind: 'entity',
    childField: 'text',
    targetField: 'unix_time',
    metaFields: Object.freeze(['date_time_format']),
  }),
  text_mention: Object.freeze({
    type: 'text_mention',
    kind: 'link',
    childField: 'text',
    targetField: 'user',
  }),
  custom_emoji: Object.freeze({
    type: 'custom_emoji',
    kind: 'leaf',
    childField: null,
    displayField: 'alternative_text',
    fallbackDisplayField: 'text',
    targetField: 'custom_emoji_id',
  }),
  mathematical_expression: Object.freeze({
    type: 'mathematical_expression',
    kind: 'leaf',
    childField: null,
    displayField: 'expression',
    fallbackDisplayField: 'text',
    targetField: 'expression',
  }),
  url: Object.freeze({
    type: 'url',
    kind: 'link',
    childField: 'text',
    targetField: 'url',
  }),
  email_address: Object.freeze({
    type: 'email_address',
    kind: 'link',
    childField: 'text',
    targetField: 'email_address',
  }),
  phone_number: Object.freeze({
    type: 'phone_number',
    kind: 'link',
    childField: 'text',
    targetField: 'phone_number',
  }),
  bank_card_number: Object.freeze({
    type: 'bank_card_number',
    kind: 'entity',
    childField: 'text',
    targetField: 'bank_card_number',
  }),
  ton_address: Object.freeze({
    type: 'ton_address',
    kind: 'entity',
    childField: 'text',
    targetField: 'address',
    fallbackTargetField: 'ton_address',
  }),
  mention: Object.freeze({
    type: 'mention',
    kind: 'entity',
    childField: 'text',
    targetField: 'username',
    prefix: '@',
    caseInsensitivePrefixMatch: true,
  }),
  hashtag: Object.freeze({
    type: 'hashtag',
    kind: 'entity',
    childField: 'text',
    targetField: 'hashtag',
    prefix: '#',
    caseInsensitivePrefixMatch: false,
  }),
  cashtag: Object.freeze({
    type: 'cashtag',
    kind: 'entity',
    childField: 'text',
    targetField: 'cashtag',
    prefix: '$',
    caseInsensitivePrefixMatch: false,
  }),
  bot_command: Object.freeze({
    type: 'bot_command',
    kind: 'entity',
    childField: 'text',
    targetField: 'bot_command',
    prefix: '/',
    caseInsensitivePrefixMatch: false,
  }),
  button: Object.freeze({
    type: 'button',
    kind: 'button',
    childField: null,
    targetField: 'button',
  }),
  anchor: Object.freeze({
    type: 'anchor',
    kind: 'anchor',
    childField: null,
    targetField: 'name',
  }),
  anchor_link: Object.freeze({
    type: 'anchor_link',
    kind: 'link',
    childField: 'text',
    targetField: 'anchor_name',
  }),
  reference: Object.freeze({
    type: 'reference',
    kind: 'reference',
    childField: 'text',
    targetField: 'name',
  }),
  reference_link: Object.freeze({
    type: 'reference_link',
    kind: 'link',
    childField: 'text',
    targetField: 'reference_name',
  }),
});

/**
 * Media descriptors for the 7 media-bearing `RichBlock` types.
 * `trimKeys` lists un-resendable preview fields stripped safely at ingest.
 */
export const RICH_MEDIA_BLOCK_SPECS = Object.freeze({
  photo: Object.freeze({
    blockType: 'photo',
    field: 'photo',
    mediaType: 'photo',
    label: 'Photo',
    isPhotoArray: true,
    hasSpoiler: true,
    fileName: false,
    mimeType: false,
    trimKeys: Object.freeze([]),
  }),
  video: Object.freeze({
    blockType: 'video',
    field: 'video',
    mediaType: 'video',
    label: 'Video',
    isPhotoArray: false,
    hasSpoiler: true,
    fileName: true,
    mimeType: true,
    trimKeys: Object.freeze(['thumbnail', 'thumb', 'cover', 'qualities']),
  }),
  animation: Object.freeze({
    blockType: 'animation',
    field: 'animation',
    mediaType: 'animation',
    label: 'Animation',
    isPhotoArray: false,
    hasSpoiler: true,
    fileName: true,
    mimeType: true,
    trimKeys: Object.freeze(['thumbnail', 'thumb']),
  }),
  audio: Object.freeze({
    blockType: 'audio',
    field: 'audio',
    mediaType: 'audio',
    label: 'Audio',
    isPhotoArray: false,
    hasSpoiler: false,
    fileName: true,
    mimeType: true,
    trimKeys: Object.freeze(['thumbnail', 'thumb']),
  }),
  voice_note: Object.freeze({
    blockType: 'voice_note',
    field: 'voice_note',
    mediaType: 'voice',
    label: 'Voice Note',
    isPhotoArray: false,
    hasSpoiler: false,
    fileName: false,
    mimeType: true,
    trimKeys: Object.freeze([]),
  }),
  document: Object.freeze({
    blockType: 'document',
    field: 'document',
    mediaType: 'document',
    label: 'Document',
    isPhotoArray: false,
    hasSpoiler: false,
    fileName: true,
    mimeType: true,
    trimKeys: Object.freeze(['thumbnail', 'thumb']),
  }),
  map: Object.freeze({
    blockType: 'map',
    field: 'location',
    mediaType: 'map',
    label: 'Map',
    isPhotoArray: false,
    isMap: true,
    hasSpoiler: false,
    fileName: false,
    mimeType: false,
    trimKeys: Object.freeze([]),
  }),
});

/**
 * Canonical 24 `RichBlock` union members (Bot API 10.1–10.5).
 */
export const RICH_BLOCK_SPEC = Object.freeze({
  paragraph: Object.freeze({
    type: 'paragraph',
    kind: 'text',
    inlineFields: Object.freeze(['text']),
  }),
  heading: Object.freeze({
    type: 'heading',
    kind: 'heading',
    inlineFields: Object.freeze(['text']),
  }),
  pre: Object.freeze({
    type: 'pre',
    kind: 'preformatted',
    inlineFields: Object.freeze(['text']),
  }),
  footer: Object.freeze({
    type: 'footer',
    kind: 'text',
    inlineFields: Object.freeze(['text']),
  }),
  divider: Object.freeze({
    type: 'divider',
    kind: 'divider',
  }),
  mathematical_expression: Object.freeze({
    type: 'mathematical_expression',
    kind: 'math',
    expressionField: 'expression',
  }),
  anchor: Object.freeze({
    type: 'anchor',
    kind: 'anchor',
    targetField: 'name',
  }),
  list: Object.freeze({
    type: 'list',
    kind: 'list',
    isContainer: true,
  }),
  blockquote: Object.freeze({
    type: 'blockquote',
    kind: 'quote',
    isContainer: true,
    hasBlocks: true,
    inlineFields: Object.freeze(['credit']),
  }),
  expandable_blockquote: Object.freeze({
    type: 'expandable_blockquote',
    kind: 'quote',
    isContainer: true,
    hasBlocks: true,
    expandable: true,
    inlineFields: Object.freeze(['credit']),
  }),
  pullquote: Object.freeze({
    type: 'pullquote',
    kind: 'quote',
    inlineFields: Object.freeze(['text', 'credit']),
  }),
  collage: Object.freeze({
    type: 'collage',
    kind: 'media_group',
    isContainer: true,
    hasBlocks: true,
    hasCaption: true,
    label: 'Collage',
  }),
  slideshow: Object.freeze({
    type: 'slideshow',
    kind: 'media_group',
    isContainer: true,
    hasBlocks: true,
    hasCaption: true,
    label: 'Slideshow',
  }),
  table: Object.freeze({
    type: 'table',
    kind: 'table',
    isContainer: true,
    captionIsRichText: true,
  }),
  details: Object.freeze({
    type: 'details',
    kind: 'details',
    isContainer: true,
    hasBlocks: true,
    inlineFields: Object.freeze(['summary']),
  }),
  map: Object.freeze({
    type: 'map',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.map,
  }),
  buttons: Object.freeze({
    type: 'buttons',
    kind: 'buttons',
  }),
  animation: Object.freeze({
    type: 'animation',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.animation,
  }),
  audio: Object.freeze({
    type: 'audio',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.audio,
  }),
  document: Object.freeze({
    type: 'document',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.document,
  }),
  photo: Object.freeze({
    type: 'photo',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.photo,
  }),
  video: Object.freeze({
    type: 'video',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.video,
  }),
  voice_note: Object.freeze({
    type: 'voice_note',
    kind: 'media',
    hasCaption: true,
    mediaSpec: RICH_MEDIA_BLOCK_SPECS.voice_note,
  }),
  thinking: Object.freeze({
    type: 'thinking',
    kind: 'text',
    inlineFields: Object.freeze(['text']),
  }),
});

export const KNOWN_RICH_TEXT_TYPES = Object.freeze(Object.keys(RICH_TEXT_SPEC));
export const KNOWN_RICH_BLOCK_TYPES = Object.freeze(Object.keys(RICH_BLOCK_SPEC));

export function getRichTextSpec(type) {
  if (typeof type !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(RICH_TEXT_SPEC, type)
    ? RICH_TEXT_SPEC[type]
    : null;
}

export function getRichBlockSpec(type) {
  if (typeof type !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(RICH_BLOCK_SPEC, type)
    ? RICH_BLOCK_SPEC[type]
    : null;
}

export function isMediaBlockType(type) {
  if (typeof type !== 'string') return false;
  return Object.prototype.hasOwnProperty.call(RICH_MEDIA_BLOCK_SPECS, type);
}
