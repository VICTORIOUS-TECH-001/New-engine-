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
  PORT?: string;
  NODE_ENV?: string;
  TASK_QUEUE?: TaskQueueBinding;
  ASSETS?: AssetBinding;
}

export type AppVariables = {
  adminAuthenticated: boolean;
};
