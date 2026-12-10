export interface TaskQueueBinding {
  send(body: { taskId: string }): Promise<void>;
}

export interface AssetBinding {
  fetch(request: Request): Promise<Response>;
}

export interface RuntimeEnv {
  DATABASE_URL?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_SESSION_SECRET?: string;
  CREDENTIAL_ENCRYPTION_KEY?: string;
  CORS_ORIGINS?: string;
  ALLOW_PAID_PROVIDERS?: string;
  MODEL_TIMEOUT_MS?: string;
  ROUTE_BUDGET_MS?: string;
  ADMIN_ALERT_EMAIL?: string;
  RESEND_API_KEY?: string;
  ALERT_EMAIL_FROM?: string;
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  ALERT_WEBHOOK_URL?: string;
  PORT?: string;
  NODE_ENV?: string;
  TASK_QUEUE?: TaskQueueBinding;
  ASSETS?: AssetBinding;
}

export const DEFAULT_ADMIN_ALERT_EMAIL = 'hillarymmaka@gmail.com';
export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;
/**
 * Total wall-clock budget for one routed request, across every failover hop.
 *
 * Without it the router walked the whole pool at 30s per hop, so a caller with a
 * 30-60s client timeout never received our 503 and reported its own timeout
 * ("did not respond in time") instead of the real reason. The caller now gets a
 * structured error well inside a typical client timeout.
 */
export const DEFAULT_ROUTE_BUDGET_MS = 45_000;
export const MIN_ATTEMPT_MS = 6_000;
export const MAX_ROUTE_ATTEMPTS = 4;

export function resolveModelTimeoutMs(env: RuntimeEnv, overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 1_000) {
    return Math.min(120_000, Math.round(overrideMs));
  }
  const parsed = Number(env.MODEL_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 1_000) {
    return Math.min(120_000, Math.round(parsed));
  }
  return DEFAULT_MODEL_TIMEOUT_MS;
}

export function resolveRouteBudgetMs(env: RuntimeEnv): number {
  const parsed = Number(env.ROUTE_BUDGET_MS);
  if (Number.isFinite(parsed) && parsed >= 5_000) return Math.min(120_000, Math.round(parsed));
  return DEFAULT_ROUTE_BUDGET_MS;
}

export function resolveAdminAlertEmail(env: RuntimeEnv): string {
  const configured = env.ADMIN_ALERT_EMAIL?.trim();
  return configured || DEFAULT_ADMIN_ALERT_EMAIL;
}

export function isEmailAlertConfigured(env: RuntimeEnv): boolean {
  return Boolean(
    env.RESEND_API_KEY?.trim()
    || (env.BREVO_API_KEY?.trim() && env.BREVO_SENDER_EMAIL?.trim())
    || env.ALERT_WEBHOOK_URL?.trim(),
  );
}

export type AppVariables = {
  adminAuthenticated: boolean;
};
