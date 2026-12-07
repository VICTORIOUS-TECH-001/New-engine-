import { createApp } from './app.js';
import type { RuntimeEnv } from './env.js';
import { executeTask, recoverQueuedTasks } from './services/tasks.js';

const app = createApp();

interface TaskMessage {
  taskId: string;
}
interface QueueMessage<T> {
  body: T;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const worker = {
  async fetch(request: Request, env: RuntimeEnv, executionContext: ExecutionContextLike): Promise<Response> {
    return await app.fetch(request, env, executionContext as never);
  },

  async queue(batch: { messages: QueueMessage<TaskMessage>[] }, env: RuntimeEnv): Promise<void> {
    for (const message of batch.messages) {
      try {
        const result = await executeTask(env, message.body.taskId);
        if (result.retry) message.retry({ delaySeconds: Math.max(1, result.retryAfterSeconds ?? 30) });
        else message.ack();
      } catch (error) {
        console.error('Queue task execution failed:', error);
        message.retry({ delaySeconds: 30 });
      }
    }
  },

  scheduled(_controller: unknown, env: RuntimeEnv, executionContext: ExecutionContextLike): void {
    executionContext.waitUntil(recoverQueuedTasks(env, 20).catch((error: unknown) => {
      console.error('Task recovery sweep failed:', error);
    }));
  },
};

export default worker;
