export type ModelHealthStatus = 'healthy' | 'out_of_tokens' | 'rate_limited' | 'timeout' | 'error' | 'invalid' | 'unknown';

export type ProviderModel = {
  id: string;
  modelId: string;
  displayName: string;
  capabilities: string[];
  enabled: boolean;
  priority: number;
  health: ModelHealthStatus;
  statusMessage: string | null;
  lastError: string | null;
  failureCount: number;
  cooldownUntil: string | null;
  lastLatencyMs: number | null;
  lastSuccessAt?: string | null;
};

export type Provider = {
  id: string;
  providerKey: string;
  name: string;
  adapter: string;
  baseUrl: string | null;
  freeTier: boolean;
  enabled: boolean;
  health: string;
  cooldownUntil: string | null;
  lastTestedAt: string | null;
  lastError: string | null;
  apiKeyConfigured: boolean;
  createdAt: string;
  models: ProviderModel[];
};

export type StudioTask = {
  id: string;
  model: string;
  status: string;
  currentStage: string;
  promptPreview: string;
  outputPreview: string | null;
  output?: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
};

export type StudioEvent = {
  id: string;
  taskId: string | null;
  eventType: string;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type ApiClient = {
  id: string;
  name: string;
  unlimited: boolean;
  requestsPerMinute: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  enabled: boolean;
  lastUsedAt: string | null;
  createdAt: string;
};

export type Summary = {
  endpoint: string;
  metrics: {
    totalRequests: number;
    successRate: number;
    averageLatencyMs: number;
    tokensToday: number;
    enabledProviders: number;
    healthyModels: number;
    exhaustedModels?: number;
    activeTasks?: number;
  };
  providers: Provider[];
  tasks: StudioTask[];
  activity: StudioEvent[];
  usage: { status: string; inputTokens: number; outputTokens: number }[];
  requestTrend: number[];
};

export type ChatRequestMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type AdminChatCompletion = {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  provider: string;
  fallback_count?: number;
  attempted_routes?: {
    providerKey: string;
    providerName: string;
    modelId: string;
    status: 'failed' | 'success';
    reason?: string;
    latencyMs: number;
  }[];
  choices: {
    index: number;
    message: { role: 'assistant'; content: string };
    finish_reason: string;
  }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export type TaskDetails = {
  task: StudioTask & { payload: { messages: { role: string; content: string }[] } };
  attempts: {
    id: string;
    providerKey: string;
    modelId: string;
    status: string;
    finishReason: string | null;
    error: string | null;
    latencyMs: number | null;
    createdAt: string;
  }[];
  events: StudioEvent[];
  checkpoints: {
    id: string;
    version: number;
    stage: string;
    state: Record<string, unknown>;
    output: string | null;
    createdAt: string;
  }[];
};

export type AdminAlertRecord = {
  id: string;
  alertKey: string;
  recipientEmail: string;
  subject: string;
  body: string;
  channel: string;
  status: string;
  error: string | null;
  createdAt: string;
};

export type SettingsResponse = {
  endpoint: string;
  adminAlertEmail: string;
  modelTimeoutSeconds: number;
  configured: Record<string, boolean>;
  adapters: string[];
  hosting: string;
};
