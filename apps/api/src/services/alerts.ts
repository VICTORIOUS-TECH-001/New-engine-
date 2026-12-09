import { and, desc, eq, gte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { adminAlerts } from '../db/schema.js';
import { resolveAdminAlertEmail, type RuntimeEnv } from '../env.js';
import { createId } from '../utils/id.js';
import { logEvent } from './events.js';

const DEDUP_WINDOW_MS = 30 * 60 * 1000; // 30 minutes per alertKey so inbox isn't spammed

export interface ExhaustedModelDetail {
  providerName: string;
  providerKey: string;
  modelId: string;
  health: string;
  statusMessage: string;
}

export interface SendAlertOptions {
  alertKey?: string;
  requestedModel?: string;
  models: ExhaustedModelDetail[];
  force?: boolean;
}

export interface AlertDispatchResult {
  sent: boolean;
  deduplicated: boolean;
  channel: 'resend' | 'brevo' | 'webhook' | 'logged_only';
  recipientEmail: string;
  error?: string;
}

function buildExhaustionEmail(recipientEmail: string, requestedModel: string, models: ExhaustedModelDetail[]) {
  const outOfTokensCount = models.filter((item) => item.health === 'out_of_tokens' || item.health === 'rate_limited').length;
  const subject = outOfTokensCount > 0 && outOfTokensCount === models.length
    ? `[Victorious AI Studio] Out of tokens — all AI models have reached their limit`
    : `[Victorious AI Studio] Alert — all AI models in your router are unavailable or out of tokens`;

  const lines = models.length
    ? models.map((item, idx) => `${idx + 1}. ${item.providerName} (${item.providerKey}/${item.modelId}) — ${item.statusMessage}`)
    : ['No enabled models were eligible for routing.'];

  const textBody = [
    `Hello Admin (${recipientEmail}),`,
    '',
    `All AI models in your Victorious AI Studio router have reached their token/quota limit or are currently unavailable.`,
    `Fire Counsel and connected mini-projects cannot complete requests for model route "${requestedModel}" until a model recovers or a new key/model is added.`,
    '',
    'Model status breakdown:',
    ...lines,
    '',
    `Timestamp (UTC): ${new Date().toISOString()}`,
    '',
    'Recommended actions:',
    '- Check Provider Pool in your Victorious AI Studio dashboard to see exact per-model diagnostics.',
    '- Wait for free-tier rate/token cooldowns to reset, or rotate/add a dedicated API key.',
  ].join('\n');

  const htmlRows = models.length
    ? models.map((item) => `<tr>
        <td style="padding:8px 10px;border-bottom:1px solid #1f2e47;font-weight:600;color:#eaf1ff;">${escapeHtml(item.providerName)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #1f2e47;font-family:monospace;color:#9cc2ff;">${escapeHtml(`${item.providerKey}/${item.modelId}`)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #1f2e47;color:#ff9bad;">${escapeHtml(item.statusMessage)}</td>
      </tr>`).join('')
    : `<tr><td colspan="3" style="padding:10px;color:#ff9bad;">No enabled models were eligible for routing.</td></tr>`;

  const htmlBody = `
  <div style="background:#070d18;color:#eaf1ff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;border-radius:12px;">
    <h2 style="margin:0 0 8px;color:#ff7b93;">Victorious AI Studio — All AI Models Reached Limit</h2>
    <p style="margin:0 0 16px;color:#b8c7e0;font-size:14px;line-height:1.5;">
      Out of tokens / quota limit reached across all eligible models in your personal router for route <strong>${escapeHtml(requestedModel)}</strong>.
    </p>
    <table style="width:100%;border-collapse:collapse;background:#0d1728;border:1px solid #1f2e47;border-radius:8px;font-size:13px;">
      <thead>
        <tr style="text-align:left;background:#13223b;color:#8fa4c7;">
          <th style="padding:8px 10px;">Provider</th>
          <th style="padding:8px 10px;">Model</th>
          <th style="padding:8px 10px;">Issue / Token Status</th>
        </tr>
      </thead>
      <tbody>${htmlRows}</tbody>
    </table>
    <p style="margin:16px 0 0;color:#7f91ae;font-size:12px;">
      Sent automatically to ${escapeHtml(recipientEmail)} at ${new Date().toISOString()}.
    </p>
  </div>`;

  return { subject, textBody, htmlBody };
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function deliverViaResend(
  apiKey: string,
  from: string,
  to: string,
  subject: string,
  text: string,
  html: string,
): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ from, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Resend HTTP ${response.status}: ${detail.slice(0, 240)}`);
  }
}

async function deliverViaBrevo(
  apiKey: string,
  senderEmail: string,
  to: string,
  subject: string,
  textContent: string,
  htmlContent: string,
): Promise<void> {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'Victorious AI Studio', email: senderEmail },
      to: [{ email: to }],
      subject,
      textContent,
      htmlContent,
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Brevo HTTP ${response.status}: ${detail.slice(0, 240)}`);
  }
}

async function deliverViaWebhook(
  webhookUrl: string,
  to: string,
  subject: string,
  text: string,
  models: ExhaustedModelDetail[],
): Promise<void> {
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event: 'router.all_models_exhausted',
      recipientEmail: to,
      subject,
      message: text,
      models,
      timestamp: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Webhook HTTP ${response.status}`);
  }
}

export async function notifyAdminAllModelsExhausted(
  db: Database,
  env: RuntimeEnv,
  options: SendAlertOptions,
): Promise<AlertDispatchResult> {
  const recipientEmail = resolveAdminAlertEmail(env);
  const requestedModel = options.requestedModel || 'auto';
  const alertKey = options.alertKey || `pool_exhausted:${requestedModel.toLowerCase()}`;

  if (!options.force) {
    try {
      const since = new Date(Date.now() - DEDUP_WINDOW_MS);
      const recent = await db
        .select({ id: adminAlerts.id })
        .from(adminAlerts)
        .where(and(eq(adminAlerts.alertKey, alertKey), gte(adminAlerts.createdAt, since)))
        .orderBy(desc(adminAlerts.createdAt))
        .limit(1);
      if (recent.length > 0) {
        return {
          sent: false,
          deduplicated: true,
          channel: 'logged_only',
          recipientEmail,
        };
      }
    } catch {
      // Never block alert delivery if admin_alerts hasn't been migrated yet.
    }
  }

  const { subject, textBody, htmlBody } = buildExhaustionEmail(recipientEmail, requestedModel, options.models);

  let channel: AlertDispatchResult['channel'] = 'logged_only';
  let sent = false;
  let deliveryError: string | undefined;

  const resendKey = env.RESEND_API_KEY?.trim();
  const brevoKey = env.BREVO_API_KEY?.trim();
  const brevoSender = env.BREVO_SENDER_EMAIL?.trim();
  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim();

  if (resendKey) {
    channel = 'resend';
    const from = env.ALERT_EMAIL_FROM?.trim() || 'Victorious AI Studio <onboarding@resend.dev>';
    try {
      await deliverViaResend(resendKey, from, recipientEmail, subject, textBody, htmlBody);
      sent = true;
    } catch (error) {
      deliveryError = error instanceof Error ? error.message : 'Resend delivery failed.';
    }
  }

  if (!sent && brevoKey && brevoSender) {
    channel = 'brevo';
    try {
      await deliverViaBrevo(brevoKey, brevoSender, recipientEmail, subject, textBody, htmlBody);
      sent = true;
      deliveryError = undefined;
    } catch (error) {
      deliveryError = error instanceof Error ? error.message : 'Brevo delivery failed.';
    }
  }

  if (!sent && webhookUrl) {
    channel = 'webhook';
    try {
      await deliverViaWebhook(webhookUrl, recipientEmail, subject, textBody, options.models);
      sent = true;
      deliveryError = undefined;
    } catch (error) {
      deliveryError = error instanceof Error ? error.message : 'Webhook delivery failed.';
    }
  }

  try {
    await db.insert(adminAlerts).values({
      id: createId('alert'),
      alertKey,
      recipientEmail,
      subject,
      body: textBody,
      channel,
      status: sent ? 'sent' : deliveryError ? 'failed' : 'unconfigured',
      error: deliveryError ?? (channel === 'logged_only' ? 'Set RESEND_API_KEY (or BREVO_API_KEY + BREVO_SENDER_EMAIL) to deliver emails.' : null),
      metadata: { requestedModel, models: options.models },
    });
  } catch {
    // Non-fatal if DB write fails.
  }

  try {
    await logEvent(
      db,
      null,
      sent ? 'admin_alert_sent' : 'admin_pool_exhausted',
      sent
        ? `Alert emailed to ${recipientEmail}: all AI models reached their limit.`
        : `All AI models reached their limit (alert target: ${recipientEmail}${deliveryError ? ` — ${deliveryError}` : ' — email API key not configured yet'}).`,
      { recipientEmail, channel, sent, requestedModel },
    );
  } catch {
    // Non-fatal.
  }

  return {
    sent,
    deduplicated: false,
    channel,
    recipientEmail,
    ...(deliveryError
      ? { error: deliveryError }
      : channel === 'logged_only'
        ? { error: 'Set RESEND_API_KEY (or BREVO_API_KEY + BREVO_SENDER_EMAIL) to deliver emails.' }
        : {}),
  };
}
