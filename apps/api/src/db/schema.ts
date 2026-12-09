import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export type ChatPermission = 'chat' | 'tasks' | 'models';
export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};
export type TaskPayload = {
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
};

export type ModelHealthStatus = 'healthy' | 'out_of_tokens' | 'rate_limited' | 'timeout' | 'error' | 'invalid' | 'unknown';

export const providerConnections = pgTable(
  'provider_connections',
  {
    id: text('id').primaryKey(),
    providerKey: text('provider_key').notNull(),
    name: text('name').notNull(),
    adapter: text('adapter').notNull(),
    baseUrl: text('base_url'),
    encryptedApiKey: text('encrypted_api_key').notNull(),
    freeTier: boolean('free_tier').notNull().default(true),
    enabled: boolean('enabled').notNull().default(true),
    health: text('health').notNull().default('healthy'),
    cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
    lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('provider_connections_enabled_idx').on(table.enabled, table.health)],
);

export const providerModels = pgTable(
  'provider_models',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => providerConnections.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    displayName: text('display_name').notNull(),
    capabilities: jsonb('capabilities').$type<string[]>().notNull().default(['chat']),
    enabled: boolean('enabled').notNull().default(true),
    priority: integer('priority').notNull().default(100),
    health: text('health').$type<ModelHealthStatus>().notNull().default('healthy'),
    statusMessage: text('status_message'),
    lastError: text('last_error'),
    failureCount: integer('failure_count').notNull().default(0),
    cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
    lastLatencyMs: integer('last_latency_ms'),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('provider_models_connection_model_unique').on(table.connectionId, table.modelId),
    index('provider_models_enabled_priority_idx').on(table.enabled, table.priority),
  ],
);

export const apiClients = pgTable(
  'api_clients',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    permissions: jsonb('permissions').$type<ChatPermission[]>().notNull().default(['chat', 'tasks', 'models']),
    unlimited: boolean('unlimited').notNull().default(true),
    requestsPerMinute: integer('requests_per_minute').notNull().default(0),
    dailyTokenLimit: integer('daily_token_limit').notNull().default(0),
    monthlyTokenLimit: integer('monthly_token_limit').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('api_clients_enabled_idx').on(table.enabled)],
);

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').references(() => apiClients.id, { onDelete: 'set null' }),
    idempotencyKey: text('idempotency_key'),
    modelAlias: text('model_alias').notNull().default('auto'),
    payload: jsonb('payload').$type<TaskPayload>().notNull(),
    status: text('status').notNull().default('QUEUED'),
    output: text('output'),
    error: text('error'),
    currentStage: text('current_stage').notNull().default('queued'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxRelayHops: integer('max_relay_hops').notNull().default(2),
    retryAt: timestamp('retry_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tasks_client_idempotency_unique').on(table.clientId, table.idempotencyKey),
    index('tasks_status_updated_idx').on(table.status, table.updatedAt),
    index('tasks_client_created_idx').on(table.clientId, table.createdAt),
  ],
);

export const taskAttempts = pgTable(
  'task_attempts',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id').references(() => providerConnections.id, { onDelete: 'set null' }),
    providerKey: text('provider_key').notNull(),
    modelId: text('model_id').notNull(),
    status: text('status').notNull(),
    finishReason: text('finish_reason'),
    output: text('output'),
    error: text('error'),
    latencyMs: integer('latency_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('task_attempts_task_created_idx').on(table.taskId, table.createdAt)],
);

export const taskCheckpoints = pgTable(
  'task_checkpoints',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    stage: text('stage').notNull(),
    state: jsonb('state').$type<Record<string, unknown>>().notNull(),
    output: text('output'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_checkpoints_task_version_unique').on(table.taskId, table.version),
    index('task_checkpoints_task_created_idx').on(table.taskId, table.createdAt),
  ],
);

export const taskEvents = pgTable(
  'task_events',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    message: text('message').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('task_events_created_idx').on(table.createdAt), index('task_events_task_idx').on(table.taskId, table.createdAt)],
);

export const apiRequests = pgTable(
  'api_requests',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').references(() => apiClients.id, { onDelete: 'set null' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    route: text('route').notNull(),
    status: text('status').notNull().default('pending'),
    latencyMs: integer('latency_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('api_requests_client_created_idx').on(table.clientId, table.createdAt)],
);

export const usageRecords = pgTable(
  'usage_records',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').references(() => apiClients.id, { onDelete: 'set null' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    providerKey: text('provider_key').notNull(),
    modelId: text('model_id').notNull(),
    status: text('status').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('usage_records_client_created_idx').on(table.clientId, table.createdAt), index('usage_records_created_idx').on(table.createdAt)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_logs_created_idx').on(table.createdAt)],
);

export const adminAlerts = pgTable(
  'admin_alerts',
  {
    id: text('id').primaryKey(),
    alertKey: text('alert_key').notNull(),
    recipientEmail: text('recipient_email').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    channel: text('channel').notNull().default('none'),
    status: text('status').notNull().default('pending'),
    error: text('error'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('admin_alerts_key_created_idx').on(table.alertKey, table.createdAt),
    index('admin_alerts_created_idx').on(table.createdAt),
  ],
);

export const schema = {
  providerConnections,
  providerModels,
  apiClients,
  tasks,
  taskAttempts,
  taskCheckpoints,
  taskEvents,
  apiRequests,
  usageRecords,
  auditLogs,
  adminAlerts,
};
