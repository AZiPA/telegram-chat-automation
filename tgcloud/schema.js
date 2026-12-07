import {
  table,
  integer,
  text,
  boolean,
  json,
  index,
  uniqueIndex,
  sql,
} from 'sdk/db';

export const connections = table('connections', {
  connectionId: text('connection_id').primaryKey(),
  ownerUserId: integer('owner_user_id').notNull(),
  ownerChatId: integer('owner_chat_id').notNull(),
  rights: json('rights'),
  isEnabled: boolean('is_enabled').notNull().default(true),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const settings = table('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const messages = table(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    businessConnectionId: text('business_connection_id').notNull(),
    chatId: integer('chat_id').notNull(),
    senderId: integer('sender_id').notNull(),
    senderName: text('sender_name'),
    isIncoming: boolean('is_incoming').notNull(),
    messageId: integer('message_id').notNull(),
    mediaGroupId: text('media_group_id'),
    mediaType: text('media_type').notNull(),
    text: text('text'),
    caption: text('caption'),
    entities: json('entities'),
    captionEntities: json('caption_entities'),
    fileId: text('file_id'),
    fileUniqueId: text('file_unique_id'),
    fileSize: integer('file_size'),
    fileName: text('file_name'),
    mimeType: text('mime_type'),
    extra: json('extra'),
    editDate: integer('edit_date'),
    editHistory: json('edit_history').default([]),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    notifiedDeleteAt: integer('notified_delete_at', { mode: 'timestamp' }),
    viewOnceCapturedAt: integer('view_once_captured_at', { mode: 'timestamp' }),
  },
  (t) => ({
    uidxMsgConnChatMsg: uniqueIndex('uidx_msg_conn_chat_msg').on(
      t.businessConnectionId,
      t.chatId,
      t.messageId
    ),
    idxMsgCreated: index('idx_msg_created').on(t.createdAt),
    idxMsgChat: index('idx_msg_chat').on(t.chatId),
  })
);

export const rawUpdates = table(
  'raw_updates',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    updateType: text('update_type').notNull(),
    payload: json('payload').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    idxRawCreated: index('idx_raw_created').on(t.createdAt),
  })
);

export const contactTopics = table('contact_topics', {
  peerId: integer('peer_id').primaryKey(),
  ownerId: integer('owner_id').notNull(),
  threadId: integer('thread_id'),
  name: text('name'),
  status: text('status').notNull(), // 'creating' | 'ready'
  claimedAt: integer('claimed_at').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const appSettings = table(
  'app_settings',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    value: json('value').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    idxAppSettingsScope: index('idx_app_settings_scope').on(t.scope),
  })
);

export const richMessageData = table(
  'rich_message_data',
  {
    id: text('id').primaryKey(),
    chatId: integer('chat_id').notNull(),
    messageId: integer('message_id').notNull(),
    schemaVer: integer('schema_ver').notNull().default(1),
    rawRich: json('raw_rich').notNull(),
    mediaItems: json('media_items').notNull(),
    mediaFingerprint: text('media_fingerprint').notNull(),
    contentFingerprint: text('content_fingerprint'),
    stats: json('stats'),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    idxRichDataCreated: index('idx_rich_data_created').on(t.createdAt),
  })
);

export const mediaBatches = table(
  'media_batches',
  {
    id: text('id').primaryKey(),
    peerChatId: integer('peer_chat_id').notNull(),
    topicId: integer('topic_id'),
    sourceType: text('source_type').notNull(),
    items: json('items').notNull(),
    cursor: integer('cursor').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => ({
    idxMediaBatchesExpires: index('idx_media_batches_expires').on(t.expiresAt),
  })
);

export const reportExports = table(
  'report_exports',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    peerChatId: integer('peer_chat_id').notNull(),
    payload: json('payload').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => ({
    idxReportExportsExpires: index('idx_report_exports_expires').on(t.expiresAt),
  })
);
