import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Bell, BookOpen, Check, CheckCircle2,
  ChevronDown, ChevronRight, CircleHelp, Clock3, Copy, Cpu, Database, Eye, EyeOff, FileKey2,
  Flame, FolderKanban, Gauge, Gift, GitBranch, Globe2, Home, KeyRound, LoaderCircle, LockKeyhole,
  LogOut, Mail, Menu, MessageCircle, MoreHorizontal, Network, Plus, RefreshCw, Rocket, RotateCcw, Search,
  Send, Settings, ShieldCheck, Sparkles, TerminalSquare, Trash2, TriangleAlert, X, Zap,
} from 'lucide-react';
import { api, ApiError } from './lib/api';
import type {
  AdminAlertRecord, AdminChatCompletion, ApiClient, ChatRequestMessage, Provider, ProviderModel,
  SettingsResponse, StudioEvent, StudioTask, Summary, TaskDetails,
} from './types';

type Page = 'dashboard' | 'chat' | 'providers' | 'tasks' | 'api' | 'settings';

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(date);
}

function prettyStatus(value: string): string {
  return value.toLowerCase().replaceAll('_', ' ').replace(/\b\w/gu, (letter) => letter.toUpperCase());
}

function StatusPill({ status }: { status: string }) {
  const tone = status.toLowerCase();
  const kind = ['completed', 'healthy', 'success', 'active'].includes(tone) ? 'success'
    : ['running', 'processing', 'queued', 'retry_wait', 'checkpointed', 'unknown'].includes(tone) ? 'info'
      : ['failed', 'invalid', 'error', 'cancelled'].includes(tone) ? 'danger' : 'muted';
  return <span className={`status-pill ${kind}`}><i />{prettyStatus(status)}</span>;
}

/**
 * Turn a raw provider error string into a short, truthful badge label.
 *
 * The router used to record one opaque "Unable to reach the provider endpoint."
 * for every transport failure, which made a bad key, a typo in a base URL and a
 * genuinely empty quota look identical. The adapter now records the real cause,
 * so the badge names the class of failure and the tooltip keeps the full text.
 */
function classifyFailure(text: string): { tone: string; label: string } {
  const value = text.toLowerCase();
  if (/unable to reach|cannot reach|network connection lost|enotfound|econnrefused|econnreset|dns|fetch failed|invalid value/iu.test(value)) {
    return { tone: 'error', label: 'Endpoint unreachable from Worker' };
  }
  if (/401|403|invalid api key|invalid_api_key|unauthori[sz]ed|incorrect api key/iu.test(value)) {
    return { tone: 'invalid', label: 'API key rejected by provider' };
  }
  if (/429|rate limit|too many requests/iu.test(value)) {
    return { tone: 'rate_limited', label: 'Rate limited by provider' };
  }
  if (/quota|out of tokens|insufficient|402/iu.test(value)) {
    return { tone: 'out_of_tokens', label: 'Out of tokens / quota reached' };
  }
  return { tone: 'error', label: text.length > 58 ? `${text.slice(0, 57)}…` : text };
}

/**
 * Why is nothing routable? Read the recorded model errors and name the real
 * cause instead of blaming an exhausted daily quota for every outage.
 */
function describeOutage(providers: Provider[]): { title: string; body: string; tone: string } {
  const errors = providers
    .filter((provider) => provider.enabled && provider.freeTier)
    .flatMap((provider) => provider.models.filter((model) => model.enabled))
    .map((model) => `${model.lastError ?? ''} ${model.statusMessage ?? ''}`)
    .join(' ')
    .toLowerCase();

  if (/unable to reach|cannot reach|network connection lost|enotfound|econnrefused|econnreset|dns|invalid value/iu.test(errors)) {
    return {
      tone: 'transport',
      title: 'The Worker cannot reach any provider.',
      body: 'This is a transport failure, not a spent daily quota: key creation, base URL validity, outbound DNS or the key exposing a rejected header. Open the provider pool, press Test on one provider and read the exact error now shown on the badge — then check the base URL and re-paste the key.',
    };
  }
  if (/401|403|invalid api key|invalid_api_key|unauthori[sz]ed/iu.test(errors)) {
    return {
      tone: 'auth',
      title: 'Every provider rejected its API key.',
      body: 'Upstream answered with an authentication error. Re-paste each key (a stray space, newline or hidden character is enough) and press Test. Rotating a key resets the connection and re-tests it immediately.',
    };
  }
  if (/429|rate limit|too many requests|quota|out of tokens/iu.test(errors)) {
    return {
      tone: 'quota',
      title: 'All AI models are out of tokens or rate limited.',
      body: 'Every eligible model is rate limited or out of quota. Free tiers reset on different clocks — some per minute, some daily at midnight UTC, some at midnight Pacific — so recovery time depends on the provider. Fire Counsel requests fail over automatically until one recovers; add another model or provider to keep a hot spare.',
    };
  }
  return {
    tone: 'unknown',
    title: 'No model is available right now.',
    body: 'Every eligible model is cooling down or failing. Open the provider pool to see the per-model reason, reset a cooldown, or add another free-tier model.',
  };
}

/**
 * A model is "in trouble" whenever its recorded health leaves the healthy state or a
 * cooldown window is still open. The label is written in plain language so the operator can
 * see immediately why the router skipped it, instead of decoding a status code.
 */
function modelIssue(model: ProviderModel): { tone: string; label: string } | null {
  const cooling = Boolean(model.cooldownUntil && Date.parse(model.cooldownUntil) > Date.now());
  const secondsLeft = cooling && model.cooldownUntil
    ? Math.max(1, Math.ceil((Date.parse(model.cooldownUntil) - Date.now()) / 1000))
    : 0;
  switch (model.health) {
    case 'out_of_tokens':
      return { tone: 'out_of_tokens', label: 'Out of tokens / quota reached' };
    case 'rate_limited':
      return { tone: 'rate_limited', label: cooling ? `Rate limited · retry in ${secondsLeft}s` : 'Rate limited by provider' };
    case 'timeout':
      return { tone: 'timeout', label: 'Stuck / not responding (30s timeout)' };
    case 'invalid':
      return { tone: 'invalid', label: 'Invalid or rejected API key' };
    case 'error':
      return classifyFailure(model.lastError || model.statusMessage || 'Provider error');
    default:
      if (cooling) return { tone: 'rate_limited', label: `Cooling down · ${secondsLeft}s` };
      if (model.failureCount > 0 && model.lastError) return classifyFailure(model.lastError);
      return null;
  }
}

function ModelIssueBadge({ model }: { model: ProviderModel }) {
  const issue = modelIssue(model);
  if (!issue) return <span className="model-issue-badge healthy"><Check size={10} /> Ready</span>;
  return <span className={`model-issue-badge ${issue.tone}`} title={model.lastError ?? issue.label}><TriangleAlert size={10} />{issue.label}</span>;
}

function loginMessage(value: unknown, fallback: string): string {
  return value instanceof Error && value.message ? value.message : fallback;
}

function LoginScreen({ onLogin }: { onLogin: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/admin/login', { method: 'POST', body: JSON.stringify({ password }) });
      onLogin();
    } catch (value) {
      setError(value instanceof Error ? value.message : 'Unable to sign in.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="login-screen">
      <div className="login-glow" />
      <form className="login-card" onSubmit={submit}>
        <BrandMark large />
        <span className="eyebrow">PRIVATE ADMIN CONSOLE</span>
        <h1>Welcome back.</h1>
        <p>Sign in to manage your provider pool and universal AI endpoint.</p>
        <label className="field-label" htmlFor="admin-password">Administrator password</label>
        <div className="input-with-icon"><LockKeyhole size={17} /><input id="admin-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Enter your password" required /></div>
        {error && <div className="inline-error"><TriangleAlert size={15} />{error}</div>}
        <button className="button primary full" disabled={busy}>{busy ? <LoaderCircle className="spin" size={17} /> : <LockKeyhole size={16} />} Sign in securely</button>
        <div className="login-foot"><ShieldCheck size={14} /> Admin session is signed and HTTP-only</div>
      </form>
    </main>
  );
}

function BrandMark({ large = false }: { large?: boolean }) {
  return <div className={`brand-mark ${large ? 'large' : ''}`}><span className="brand-glyph">V</span><div><strong>Victorious</strong><strong>AI Studio</strong><small>One URL. Unlimited AI.</small></div></div>;
}

function Sidebar({ page, setPage, mobileOpen, closeMobile, onLogout, activeTasks, systemHealthy }: { page: Page; setPage: (page: Page) => void; mobileOpen: boolean; closeMobile: () => void; onLogout: () => void; activeTasks: number; systemHealthy: boolean }) {
  const nav: { id: Page; label: string; icon: typeof Home }[] = [
    { id: 'dashboard', label: 'Dashboard', icon: Home },
    { id: 'chat', label: 'Chat', icon: MessageCircle },
    { id: 'providers', label: 'Provider Pool', icon: Network },
    { id: 'tasks', label: 'Tasks & Relay', icon: FolderKanban },
    { id: 'api', label: 'API Access', icon: KeyRound },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];
  return <>
    {mobileOpen && <button className="mobile-scrim" onClick={closeMobile} aria-label="Close navigation" />}
    <aside className={`sidebar ${mobileOpen ? 'open' : ''}`}>
      <div className="brand-row"><BrandMark /><button className="icon-button sidebar-close" onClick={closeMobile} aria-label="Close menu"><X size={18} /></button></div>
      <div className="workspace-switch"><span className="workspace-avatar">V</span><span><b>Studio workspace</b><small>Owner account</small></span><ChevronDown size={14} /></div>
      <div className="nav-label">WORKSPACE</div>
      <nav className="main-nav">
        {nav.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-item ${page === id ? 'active' : ''}`} onClick={() => { setPage(id); closeMobile(); }}><Icon size={18} strokeWidth={1.8} /><span>{label}</span>{id === 'tasks' && activeTasks > 0 && <span className="nav-count">{activeTasks}</span>}</button>)}
      </nav>
      <div className="nav-label second">TOOLS</div>
      <a className="nav-item nav-link" href="https://platform.openai.com/docs/api-reference" target="_blank" rel="noreferrer"><BookOpen size={18} strokeWidth={1.8} /><span>API reference</span><ArrowUpRight size={13} /></a>
      <a className="nav-item nav-link" href="https://developers.cloudflare.com/workers/" target="_blank" rel="noreferrer"><Globe2 size={18} strokeWidth={1.8} /><span>Deployment guide</span><ArrowUpRight size={13} /></a>
      <div className="sidebar-spacer" />
      <div className="system-card"><div className="system-icon"><span /></div><div><b>System status</b><small>{systemHealthy ? 'All systems operational' : 'Degraded · models need attention'}</small></div><span className="live-dot" /></div>
      <div className="sidebar-footer"><div className="footer-crown">✦</div><strong>Build. Orchestrate. Succeed.</strong><span>Secure provider routing, built for you.</span></div>
      <button className="sidebar-logout" onClick={onLogout}><LogOut size={15} /> Sign out</button>
    </aside>
  </>;
}

function EndpointBar({ endpoint }: { endpoint: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { /* Clipboard can be blocked outside secure contexts. */ }
  };
  return <div className="endpoint-bar"><div className="endpoint-flash"><Zap size={21} fill="currentColor" /></div><div className="endpoint-copy"><small>Your Universal API Endpoint</small><strong>{endpoint}</strong></div><span className="endpoint-secure"><ShieldCheck size={14} /> HTTPS</span><button className="button copy-button" onClick={copy}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? 'Copied' : 'Copy'}</button></div>;
}

function MetricCard({ icon: Icon, label, value, detail, tone, delta, deltaDown = false }: { icon: typeof Home; label: string; value: string; detail: string; tone: string; delta?: string; deltaDown?: boolean }) {
  return <div className={`metric-card ${tone}`}><div className="metric-icon"><Icon size={22} /></div><div className="metric-copy"><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>{delta && <span className={`metric-delta ${deltaDown ? 'down' : ''}`}>{deltaDown ? <ArrowDownRight size={14} /> : <ArrowUpRight size={14} />}{delta}</span>}</div>;
}

function RouteDiagram({ providers }: { providers: Provider[] }) {
  const available = providers.filter((provider) => provider.enabled && provider.freeTier).slice(0, 4);
  return <section className="panel orchestration-panel">
    <div className="panel-heading"><div><span className="section-icon blue"><GitBranch size={17} /></span><h2>AI Orchestration Engine</h2><span className="live-badge"><i /> Live</span></div><span className="panel-subtitle">Automatic routing · failover · checkpoints</span></div>
    <div className="orchestration-flow">
      <div className="flow-node user-node"><div className="node-symbol"><TerminalSquare size={21} /></div><b>API Request</b><small>Fire Counsel & apps</small></div>
      <div className="flow-line"><span /></div>
      <div className="flow-node router-node"><div className="router-crown">♛</div><div><strong>Victorious AI Studio</strong><b>Router Engine</b></div><small>Smart routing · failover · optimization</small><span className="router-glow" /></div>
      <div className="provider-stack">{(available.length ? available : []).map((provider, index) => <div className="provider-chip" key={provider.id}><span className={`provider-symbol provider-${index % 5}`}>{provider.name.slice(0, 1)}</span><span>{provider.name}</span><small>{provider.models.filter((model) => model.enabled).length} model{provider.models.filter((model) => model.enabled).length === 1 ? '' : 's'}</small><i className={provider.health === 'healthy' ? 'green' : 'amber'} /></div>)}{!available.length && <div className="provider-empty-chip"><Plus size={13} /> Add your first provider</div>}</div>
      <div className="flow-line end"><span /></div>
      <div className="flow-node success-node"><div className="success-check"><Check size={18} /></div><b>Task complete</b><small>Safe handoff</small></div>
    </div>
    <div className="orchestration-foot"><span><i className="legend-dot green" /> Healthy connections</span><span><i className="legend-dot blue" /> Checkpointed relay</span><span><i className="legend-dot violet" /> Provider-agnostic API</span></div>
  </section>;
}

function ProviderStatus({ providers, onManage }: { providers: Provider[]; onManage: () => void }) {
  const active = providers.filter((provider) => provider.enabled && provider.freeTier);
  return <section className="panel provider-status-panel">
    <div className="panel-heading compact"><div><span className="section-icon cyan"><Share2Icon /></span><h2>Provider pool status</h2></div><button className="text-button" onClick={onManage}>Manage <ArrowRight size={14} /></button></div>
    {!active.length ? <div className="empty-state small"><div className="empty-icon"><Cpu size={19} /></div><strong>No providers connected</strong><span>Add a free-tier key to start routing.</span><button className="button small-button" onClick={onManage}><Plus size={14} /> Add provider</button></div> : <div className="provider-status-list">{active.slice(0, 5).map((provider, index) => {
      const enabledModels = provider.models.filter((model) => model.enabled);
      const failureText = provider.models.map((model) => model.lastError ?? '').join(' ').toLowerCase();
      const unreachable = /unable to reach|cannot reach|network connection lost|enotfound|econnrefused/iu.test(failureText);
      const status = provider.health === 'healthy'
        ? 'Healthy'
        : provider.health === 'invalid'
          ? 'Needs attention'
          : provider.health === 'cooldown'
            ? (unreachable ? 'Unreachable' : 'Cooling down')
            : 'Not tested';
      const fill = provider.health === 'healthy' ? 96 : provider.health === 'invalid' ? 22 : provider.health === 'cooldown' ? 48 : 70;
      return <div className="provider-health-row" key={provider.id}><div className="provider-row-top"><span className={`provider-symbol provider-${index % 5}`}>{provider.name.slice(0, 1)}</span><strong>{provider.name}</strong><span className={`health-label ${provider.health === 'healthy' ? 'healthy' : ''}`}>{status}</span></div><div className="health-progress"><span className={`progress-${index % 5}`} style={{ width: `${fill}%` }} /></div><div className="provider-row-meta"><span>{enabledModels.length} model{enabledModels.length === 1 ? '' : 's'} · {provider.adapter === 'gemini' ? 'Gemini API' : 'OpenAI-compatible'}</span><span>{provider.models.find((model) => model.lastLatencyMs)?.lastLatencyMs ? `${provider.models.find((model) => model.lastLatencyMs)?.lastLatencyMs} ms` : '—'}</span></div>{provider.models.filter((model) => model.enabled && modelIssue(model)).slice(0, 2).map((model) => <div className="provider-row-issue" key={model.id}><ModelIssueBadge model={model} /><span>{model.displayName || model.modelId}</span></div>)}</div>;
    })}</div>}
    <div className="provider-status-footer"><span><i className="live-dot" /> {active.length} active connection{active.length === 1 ? '' : 's'}</span><span>Free tier only</span></div>
  </section>;
}

function Share2Icon() { return <Network size={16} />; }

const playgroundModes = [
  { id: 'chat', label: 'Chat', icon: MessageIcon, hint: 'Write a prompt or task for your AI provider…', prefix: '' },
  { id: 'code', label: 'Code', icon: TerminalSquare, hint: 'Describe the code you want written, reviewed or fixed…', prefix: 'Write production-ready code for the following. Explain the key decisions briefly:\n\n' },
  { id: 'analysis', label: 'Analysis', icon: Eye, hint: 'Describe what should be analysed, compared or summarised…', prefix: 'Analyse the following carefully. Give a structured breakdown with clear conclusions:\n\n' },
] as const;

type PlaygroundMode = (typeof playgroundModes)[number]['id'];

function TaskPlayground({ providers, onCreated }: { providers: Provider[]; onCreated: (task: StudioTask) => void }) {
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<PlaygroundMode>('chat');
  const [note, setNote] = useState<{ text: string; kind: 'success' | 'error' } | null>(null);
  const models = providers.flatMap((provider) => provider.models
    .filter((item) => item.enabled)
    .map((item) => {
      const issue = modelIssue(item);
      return {
        id: `${provider.providerKey}/${item.modelId}`,
        label: `${provider.name} · ${item.displayName || item.modelId}${issue ? ` (${issue.label})` : ''}`,
        blocked: Boolean(issue),
      };
    }));
  const activeMode = playgroundModes.find((item) => item.id === mode) ?? playgroundModes[0];
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = prompt.trim();
    if (!text) return;
    setBusy(true);
    setNote(null);
    try {
      const task = await api<StudioTask>('/admin/tasks', {
        method: 'POST',
        body: JSON.stringify({ prompt: activeMode.prefix ? `${activeMode.prefix}${text}` : text, model, max_relay_hops: 2 }),
      });
      onCreated(task);
      setPrompt('');
      setNote({ text: 'Task queued. You can follow its checkpoints below.', kind: 'success' });
    } catch (error) {
      setNote({ text: loginMessage(error, 'The task could not be queued.'), kind: 'error' });
    } finally { setBusy(false); }
  };
  return <section className="panel playground-panel">
    <div className="panel-heading"><div><span className="section-icon violet"><Sparkles size={17} /></span><h2>Create new task</h2></div><button className="icon-button subtle" title="Tasks use checkpointed relay when a response is cut off"><CircleHelp size={16} /></button></div>
    <div className="task-tabs" role="tablist" aria-label="Task type">{playgroundModes.map((item) => <button key={item.id} type="button" role="tab" aria-selected={mode === item.id} className={mode === item.id ? 'selected' : ''} onClick={() => setMode(item.id)}><item.icon size={14} /> {item.label}</button>)}</div>
    <form onSubmit={submit}>
      <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={activeMode.hint} rows={4} maxLength={100_000} />
      <div className="playground-controls"><label className="select-control"><Cpu size={14} /><select value={model} onChange={(event) => setModel(event.target.value)}><option value="auto">Auto-select model</option>{models.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select><ChevronDown size={13} /></label><span className="relay-chip"><GitBranch size={13} /> Relay enabled</span></div>
      <button className="button run-button" type="submit" disabled={busy || !prompt.trim()}>{busy ? <LoaderCircle size={17} className="spin" /> : <Send size={16} />} Run task <ArrowRight size={15} /></button>
      {note && <div className={`form-note ${note.kind === 'error' ? 'error' : ''}`}>{note.text}</div>}
    </form>
  </section>;
}

type StudioChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider?: string;
  model?: string;
  finishReason?: string;
  fallbackCount?: number;
  attempted?: AdminChatCompletion['attempted_routes'];
};

const chatSuggestions = [
  'Explain a complex idea in simple terms',
  'Help me brainstorm a practical project',
  'Write a short Python utility and explain it',
];

function isCoolingDown(until: string | null): boolean {
  return Boolean(until && Date.parse(until) > Date.now());
}

function ChatPage({ providers, onManageProviders }: { providers: Provider[]; onManageProviders: () => void }) {
  const [messages, setMessages] = useState<StudioChatMessage[]>([]);
  const [model, setModel] = useState('auto');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const transcriptRef = useRef<HTMLDivElement>(null);
  const requestInFlight = useRef(false);
  const modelGroups = useMemo(() => providers
    .filter((provider) => provider.enabled && (provider.freeTier || provider.adapter === 'gemini')
      && provider.health !== 'invalid')
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      models: provider.models.filter((item) => item.enabled && !modelIssue(item)).map((item) => ({
        id: `${provider.providerKey}/${item.modelId}`,
        name: item.displayName || item.modelId,
      })),
    }))
    .filter((provider) => provider.models.length > 0), [providers]);
  const hasModels = modelGroups.length > 0;
  const blockedModels = useMemo(() => providers.flatMap((provider) => provider.models
    .filter((model) => model.enabled && modelIssue(model))
    .map((model) => ({ id: model.id, name: model.displayName || model.modelId, provider: provider.name, issue: modelIssue(model)!.label }))), [providers]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTo({ top: transcript.scrollHeight, behavior: 'smooth' });
  }, [messages, busy, error]);

  const requestAssistantReply = async (thread: StudioChatMessage[]): Promise<StudioChatMessage> => {
    const requestMessages: ChatRequestMessage[] = thread.map(({ role, content }) => ({ role, content }));
    const response = await api<AdminChatCompletion>('/admin/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model, messages: requestMessages }),
    });
    const choice = response.choices[0];
    if (!choice?.message?.content?.trim()) throw new Error('The selected model returned an empty response.');
    const attempted = response.attempted_routes ?? [];
    const failedRoutes = attempted.filter((route) => route.status === 'failed').length;
    return {
      id: `assistant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'assistant',
      content: choice.message.content,
      provider: response.provider,
      model: response.model,
      finishReason: choice.finish_reason,
      fallbackCount: response.fallback_count ?? failedRoutes,
      attempted,
    };
  };

  const runThread = async (thread: StudioChatMessage[]) => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const reply = await requestAssistantReply(thread);
      setMessages([...thread, reply]);
    } catch (value) {
      setError(value instanceof Error ? value.message : 'The model could not complete this reply.');
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !hasModels || busy || requestInFlight.current) return;
    const thread = [...messages, {
      id: `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user' as const,
      content,
    }];
    setMessages(thread);
    setDraft('');
    void runThread(thread);
  };

  const retryLastMessage = () => {
    if (!busy && messages.at(-1)?.role === 'user') void runThread(messages);
  };

  const startNewChat = () => {
    if (busy) return;
    setMessages([]);
    setDraft('');
    setError('');
  };

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };

  return <section className="panel chat-panel">
    <div className="chat-toolbar">
      <div className="chat-model-field">
        <label className="chat-model-caption" htmlFor="chat-model"><Cpu size={15} />Model</label>
        <select id="chat-model" className="form-select chat-model-select" value={model} onChange={(event) => setModel(event.target.value)} disabled={busy}>
          <option value="auto">Auto · any healthy free model</option>
          {modelGroups.map((group) => <optgroup key={group.id} label={group.name}>
            {group.models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>)}
        </select>
      </div>
      <div className="chat-toolbar-actions"><span><ShieldCheck size={14} />Private admin session</span><button className="button outline small-button" type="button" onClick={startNewChat} disabled={busy}><Plus size={14} />New chat</button></div>
    </div>

    {!hasModels && <div className="chat-provider-alert"><div><strong>{blockedModels.length ? 'Every model is currently unavailable.' : 'No healthy free-tier model is ready yet.'}</strong><span>{blockedModels.length ? `${blockedModels.slice(0, 3).map((model) => `${model.name}: ${model.issue}`).join(' · ')}${blockedModels.length > 3 ? ` · +${blockedModels.length - 3} more` : ''}` : 'Add OpenRouter or another provider, then test its connection to enable it here.'}</span></div><button className="button primary small-button" type="button" onClick={onManageProviders}><Plus size={14} />{blockedModels.length ? 'Fix providers' : 'Configure a model'}</button></div>}

    <div className="chat-transcript" ref={transcriptRef} role="log" aria-live="polite" aria-label="Chat messages">
      {!messages.length && hasModels && <div className="chat-empty-state">
        <div className="chat-empty-mark"><Sparkles size={22} /></div>
        <h2>What would you like to work on?</h2>
        <p>Chat with your configured models. Switch models at any time between conversations.</p>
        <div className="chat-suggestions">{chatSuggestions.map((suggestion) => <button key={suggestion} type="button" onClick={() => setDraft(suggestion)}>{suggestion}<ArrowRight size={14} /></button>)}</div>
      </div>}
      {messages.map((message) => <article className={`chat-message ${message.role}`} key={message.id}>
        <div className={`chat-avatar ${message.role}`}>{message.role === 'assistant' ? <Sparkles size={15} /> : <span>You</span>}</div>
        <div className="chat-message-body">
          <div className="chat-message-heading"><strong>{message.role === 'assistant' ? 'Assistant' : 'You'}</strong>{message.role === 'assistant' && message.provider && <span><Network size={11} /> {message.provider} · {message.model}{message.fallbackCount ? ` · ${message.fallbackCount} fallback${message.fallbackCount === 1 ? '' : 's'}` : ''}</span>}</div>
          <div className="chat-message-content">{message.content}</div>
          {message.role === 'assistant' && message.finishReason === 'length' && <div className="chat-truncated-note">This reply reached the model's output limit.</div>}
          {message.role === 'assistant' && Boolean(message.attempted?.length) && message.attempted!.some((route) => route.status === 'failed') && <details className="route-trace"><summary><GitBranch size={12} /> Routing trace · {message.attempted!.length} attempt{message.attempted!.length === 1 ? '' : 's'}</summary><ul>{message.attempted!.map((route, index) => <li key={`${route.providerKey}-${route.modelId}-${index}`} className={route.status}>{route.status === 'failed' ? <X size={11} /> : <Check size={11} />}<span>{route.providerName || route.providerKey} · {route.modelId}</span><small>{route.reason ? prettyStatus(route.reason) : 'Answered'} · {route.latencyMs}ms</small></li>)}</ul></details>}
        </div>
      </article>)}
      {busy && <article className="chat-message assistant"><div className="chat-avatar assistant"><Sparkles size={15} /></div><div className="chat-message-body"><div className="chat-message-heading"><strong>Assistant</strong><span>{model === 'auto' ? 'Auto routing' : 'Selected model'}</span></div><div className="chat-thinking"><LoaderCircle size={15} className="spin" />Thinking…</div></div></article>}
      {error && <div className="chat-error" role="alert"><TriangleAlert size={16} /><span>{error}</span>{messages.at(-1)?.role === 'user' && <button type="button" onClick={retryLastMessage} disabled={busy}>Retry</button>}</div>}
      <div className="chat-scroll-anchor" />
    </div>

    <form className="chat-composer" onSubmit={submit}>
      <div className="chat-input-wrap">
        <textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={handleComposerKeyDown} placeholder={hasModels ? 'Message your model…' : 'Connect and test a provider to start chatting'} rows={2} maxLength={100_000} disabled={!hasModels || busy} aria-label="Message" />
        <button className="chat-send-button" type="submit" disabled={!draft.trim() || !hasModels || busy} aria-label="Send message">{busy ? <LoaderCircle size={17} className="spin" /> : <Send size={17} />}</button>
      </div>
      <div className="chat-composer-footer"><span>Enter to send · Shift+Enter for a new line</span><span>{model === 'auto' ? 'Auto route' : 'Selected model'} · authorized free-tier routes</span></div>
    </form>
  </section>;
}

function MessageIcon() { return <Send size={14} />; }

function ActiveTasks({ tasks, onViewAll, onSelect }: { tasks: StudioTask[]; onViewAll: () => void; onSelect: (id: string) => void }) {
  return <section className="panel active-tasks-panel">
    <div className="panel-heading"><div><span className="section-icon cyan"><Activity size={17} /></span><h2>Active tasks</h2></div><button className="text-button" onClick={onViewAll}>View all <ArrowRight size={14} /></button></div>
    {tasks.length ? <div className="task-list">{tasks.slice(0, 5).map((task, index) => <button className="task-row" key={task.id} onClick={() => onSelect(task.id)}><span className={`task-orb orb-${index % 4}`}>{task.status === 'COMPLETED' ? <Check size={14} /> : task.status === 'FAILED' ? <X size={14} /> : <LoaderCircle size={14} />}</span><span className="task-primary"><strong>{task.id.slice(-10).toUpperCase()}</strong><small>{task.promptPreview || task.currentStage}</small></span><span className="task-duration">{task.attempts ? `${task.attempts} attempt${task.attempts === 1 ? '' : 's'}` : formatTime(task.updatedAt)}</span><StatusPill status={task.status} /></button>)}</div> : <div className="empty-state inline-empty"><span className="empty-icon"><Activity size={18} /></span><strong>No tasks yet</strong><span>Use the playground to start your first task.</span></div>}
    <div className="task-list-footer"><span><span className="live-dot" /> Refreshing in real time</span><span>{tasks.length} recent</span></div>
  </section>;
}

function AnalyticsPanel({ summary }: { summary: Summary | null }) {
  const requests = summary?.metrics.totalRequests ?? 0;
  const chartValues = summary?.requestTrend?.length === 24 ? summary.requestTrend : Array.from({ length: 24 }, () => 0);
  const peak = Math.max(1, ...chartValues);
  const chartPoints = chartValues.map((value, index) => `${(index * 325 / (chartValues.length - 1)).toFixed(1)},${112 - (value / peak) * 100}`);
  const points = chartPoints.join(' ');
  const yLabels = [peak, Math.round(peak * 2 / 3), Math.round(peak / 3), 0].map((value) => formatNumber(value));
  return <section className="panel analytics-panel">
    <div className="panel-heading"><div><span className="section-icon blue"><Gauge size={17} /></span><h2>Analytics</h2></div><span className="period-chip">24 hours <ChevronDown size={12} /></span></div>
    <div className="chart-wrap"><div className="chart-y-labels">{yLabels.map((label, index) => <span key={index}>{label}</span>)}</div><svg className="chart-svg" viewBox="0 0 325 118" preserveAspectRatio="none" role="img" aria-label="Request volume chart"><defs><linearGradient id="areaFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#2683ff" stopOpacity=".34" /><stop offset="100%" stopColor="#2683ff" stopOpacity="0" /></linearGradient></defs><path d={`M0,112 L${points.replaceAll(' ', ' L')} L325,112 Z`} fill="url(#areaFill)" /><polyline points={points} fill="none" stroke="#42b9ff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />{chartValues.map((value, index) => <circle key={index} cx={(index * 325) / (chartValues.length - 1)} cy={112 - (value / peak) * 100} r="2.1" fill="#54d6ff" stroke="#102840" strokeWidth="1.5" />)}</svg><div className="chart-callout">{formatNumber(requests)} req <small>Requests</small></div><div className="chart-x-labels"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>Now</span></div></div>
    <div className="analytics-stats"><div><small>Requests</small><strong>{formatNumber(requests)}</strong></div><div><small>Success rate</small><strong className="mint-text">{summary?.metrics.successRate ?? 100}%</strong></div><div><small>Avg latency</small><strong>{summary?.metrics.averageLatencyMs ? `${(summary.metrics.averageLatencyMs / 1000).toFixed(1)}s` : '—'}</strong></div></div>
  </section>;
}

function ActivityFeed({ events }: { events: StudioEvent[] }) {
  return <section className="panel activity-panel">
    <div className="panel-heading"><div><span className="section-icon blue"><Activity size={17} /></span><h2>Real-time activity</h2></div><span className="live-badge"><i /> Live feed</span></div>
    {events.length ? <div className="activity-list">{events.slice(0, 7).map((event) => <div className="activity-row" key={event.id}><span className={`activity-indicator ${event.eventType.includes('fail') ? 'red' : event.eventType.includes('success') || event.eventType.includes('completed') ? 'green' : 'blue'}`} /><time>{formatTime(event.createdAt)}</time><span className="activity-message">{event.message}</span><span className="activity-type">{prettyStatus(event.eventType)}</span></div>)}</div> : <div className="empty-state activity-empty"><span className="empty-icon"><Activity size={18} /></span><strong>Events will appear here</strong><span>Provider checks and task progress are recorded as they happen.</span></div>}
  </section>;
}

function CounselCard({ onApi }: { onApi: () => void }) {
  return <section className="counsel-card"><div className="counsel-glow" /><div className="counsel-header"><span className="flame-icon"><Flame size={21} fill="currentColor" /></span><div><strong>Powered for Fire Counsel</strong><small>One API for your applications</small></div></div><div className="counsel-visual"><div className="brain-orbit orbit-one" /><div className="brain-orbit orbit-two" /><div className="brain-core"><Sparkles size={26} /></div></div><p>Connect once. Route smartly. Keep your upstream keys private.</p><button className="button counsel-button" onClick={onApi}>View connection guide <ArrowRight size={14} /></button></section>;
}

function DashboardPage({ summary, onManage, onTaskCreated, onViewAll, onSelectTask, onApi }: { summary: Summary | null; onManage: () => void; onTaskCreated: (task: StudioTask) => void; onViewAll: () => void; onSelectTask: (id: string) => void; onApi: () => void }) {
  const metrics = summary?.metrics;
  return <>
    <div className="metrics-grid">
      <MetricCard icon={Rocket} label="Total requests" value={formatNumber(metrics?.totalRequests ?? 0)} detail="Last 24 hours" tone="metric-blue" delta="Live" />
      <MetricCard icon={CheckCircle2} label="Success rate" value={`${metrics?.successRate ?? 100}%`} detail="Completed API requests" tone="metric-green" delta={metrics?.successRate === 100 || metrics?.successRate === undefined ? 'Healthy' : 'Tracked'} />
      <MetricCard icon={Clock3} label="Avg response" value={metrics?.averageLatencyMs ? `${(metrics.averageLatencyMs / 1000).toFixed(1)}s` : '—'} detail="Request latency" tone="metric-purple" delta="24h" />
      <MetricCard icon={Database} label="Tokens used" value={formatNumber(metrics?.tokensToday ?? 0)} detail="Recorded today" tone="metric-amber" delta="Usage" />
    </div>
    <div className="dashboard-top-grid"><RouteDiagram providers={summary?.providers ?? []} /><ProviderStatus providers={summary?.providers ?? []} onManage={onManage} /></div>
    <div className="dashboard-middle-grid"><TaskPlayground providers={summary?.providers ?? []} onCreated={onTaskCreated} /><ActiveTasks tasks={summary?.tasks ?? []} onViewAll={onViewAll} onSelect={onSelectTask} /><AnalyticsPanel summary={summary} /></div>
    <div className="dashboard-bottom-grid"><ActivityFeed events={summary?.activity ?? []} /><CounselCard onApi={onApi} /></div>
  </>;
}

function PageHeader({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: React.ReactNode }) {
  return <div className="page-header"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div>{action}</div>;
}

type AutoTestResult = { success: boolean; message?: string; latencyMs?: number };

function ProviderPage({ providers, refresh, notify }: { providers: Provider[]; refresh: () => Promise<void>; notify: (message: string, kind?: 'success' | 'error') => void }) {
  const [showForm, setShowForm] = useState(false);
  const [rotateTarget, setRotateTarget] = useState<Provider | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({});
  const filtered = providers.filter((provider) => `${provider.name} ${provider.providerKey}`.toLowerCase().includes(query.toLowerCase()));

  const eligibleModels = providers
    .filter((provider) => provider.enabled && provider.freeTier)
    .flatMap((provider) => provider.models.filter((model) => model.enabled).map((model) => ({ provider, model })));
  const readyModels = eligibleModels.filter(({ model }) => !modelIssue(model));
  const exhausted = eligibleModels.length > 0 && readyModels.length === 0;

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try { await action(); }
    finally { setBusy(null); }
  };

  const toggle = (provider: Provider) => run(provider.id, async () => {
    try {
      await api(`/admin/providers/${provider.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !provider.enabled }) });
      await refresh();
      notify(`${provider.name} ${provider.enabled ? 'paused' : 'enabled'}.`);
    } catch (error) { notify(loginMessage(error, 'The provider could not be updated.'), 'error'); }
  });

  const test = (provider: Provider) => run(provider.id, async () => {
    try {
      const result = await api<{ success: boolean; message?: string; latencyMs?: number }>(`/admin/providers/${provider.id}/test`, { method: 'POST' });
      await refresh();
      notify(result.success ? `Connection healthy · ${result.latencyMs ?? 0} ms` : result.message ?? 'Provider test failed.', result.success ? 'success' : 'error');
    } catch (error) { notify(loginMessage(error, 'Provider test failed.'), 'error'); }
  });

  const toggleModel = async (model: ProviderModel) => {
    try {
      await api(`/admin/models/${model.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !model.enabled }) });
      await refresh();
    } catch (error) { notify(loginMessage(error, 'The model could not be updated.'), 'error'); }
  };

  const resetModel = (model: ProviderModel) => run(model.id, async () => {
    try {
      await api(`/admin/models/${model.id}`, { method: 'PATCH', body: JSON.stringify({ resetHealth: true }) });
      await refresh();
      notify(`${model.displayName || model.modelId} reset and ready to route again.`);
    } catch (error) { notify(loginMessage(error, 'The model health could not be reset.'), 'error'); }
  });

  const removeModel = (provider: Provider, model: ProviderModel) => run(model.id, async () => {
    try {
      await api(`/admin/models/${model.id}`, { method: 'DELETE' });
      await refresh();
      notify(`${model.displayName || model.modelId} removed from ${provider.name}.`);
    } catch (error) { notify(loginMessage(error, 'The model could not be removed.'), 'error'); }
  });

  const addModel = (provider: Provider) => {
    const modelId = (modelDrafts[provider.id] ?? '').trim();
    if (!modelId) return;
    return run(`add-${provider.id}`, async () => {
      try {
        await api(`/admin/providers/${provider.id}/models`, { method: 'POST', body: JSON.stringify({ modelId, priority: (provider.models.length + 1) * 10 }) });
        setModelDrafts((current) => ({ ...current, [provider.id]: '' }));
        await refresh();
        notify(`${modelId} added to ${provider.name} and ready to route.`);
      } catch (error) { notify(loginMessage(error, 'The model could not be added.'), 'error'); }
    });
  };

  const removeProvider = (provider: Provider) => run(`delete-${provider.id}`, async () => {
    try {
      await api(`/admin/providers/${provider.id}`, { method: 'DELETE' });
      await refresh();
      notify(`${provider.name} and its models were removed.`);
    } catch (error) { notify(loginMessage(error, 'The provider could not be removed.'), 'error'); }
  });

  return <>
    <PageHeader eyebrow="ROUTING INFRASTRUCTURE" title="Provider pool" description="Connect free-tier AI APIs and manage model health, priorities and failover." action={<button className="button primary" onClick={() => setShowForm(true)}><Plus size={16} /> Add provider</button>} />
    {exhausted && <div className="exhaustion-banner" role="status">
      <div><strong>All models are used up right now.</strong>
        <span>{readyModels.length === 0 ? `${eligibleModels.length} model${eligibleModels.length === 1 ? '' : 's'} are out of tokens, rate limited or temporarily failing — an alert email has been queued for the admin.` : ''} Add a model, reset a cooldown, or rotate a key to restore routing.</span>
        <ul className="exhaustion-list">{eligibleModels.slice(0, 4).map(({ provider, model }) => <li key={model.id}><b>{provider.name}</b> · {model.displayName || model.modelId} — {modelIssue(model)?.label ?? 'Unavailable'}</li>)}</ul>
      </div>
      <button className="button outline small-button" onClick={() => void refresh()}><RefreshCw size={14} /> Re-check</button>
    </div>}
    <div className="provider-toolbar"><div className="search-box"><Search size={16} /><input placeholder="Search providers or models" value={query} onChange={(event) => setQuery(event.target.value)} /></div><div className="toolbar-note"><ShieldCheck size={15} /> Credentials are encrypted at rest</div></div>
    {!filtered.length ? <div className="panel empty-page"><div className="empty-icon large"><Network size={24} /></div><h3>{providers.length ? 'No matching providers' : 'Your provider pool is empty'}</h3><p>Add an authorized provider key to make it available for automatic routing and failover.</p><button className="button primary" onClick={() => setShowForm(true)}><Plus size={16} /> Add a provider</button></div> : <div className="provider-grid">{filtered.map((provider, index) => {
      const enabledModels = provider.models.filter((model) => model.enabled);
      const readyCount = enabledModels.filter((model) => !modelIssue(model)).length;
      return <section className="panel provider-card" key={provider.id}>
        <div className="provider-card-top">
          <div className={`provider-symbol large provider-${index % 5}`}>{provider.name.slice(0, 1)}</div>
          <div className="provider-card-title"><strong>{provider.name}</strong><small>{provider.providerKey} · {provider.adapter}</small></div>
          <div className="provider-card-tools">
            <span className="model-ready-count" title="Models ready to route">{readyCount}/{enabledModels.length} ready</span>
            <button className="icon-button" onClick={() => void toggle(provider)} disabled={busy === provider.id} title={provider.enabled ? 'Pause provider' : 'Enable provider'}>{busy === provider.id ? <LoaderCircle className="spin" size={16} /> : <MoreHorizontal size={18} />}</button>
            <button className="icon-button danger" onClick={() => void removeProvider(provider)} disabled={busy === `delete-${provider.id}`} title="Delete provider">{busy === `delete-${provider.id}` ? <LoaderCircle className="spin" size={15} /> : <Trash2 size={15} />}</button>
          </div>
        </div>
        <div className="provider-card-meta"><StatusPill status={provider.health} /><span className={`tier-label ${provider.freeTier ? 'free' : 'paid'}`}>{provider.freeTier ? 'Free-tier route' : 'Paid route disabled'}</span>{provider.lastTestedAt && <span className="subtle-text">Tested {formatTime(provider.lastTestedAt)}</span>}</div>
        {provider.lastError && <div className="provider-error"><TriangleAlert size={14} />{provider.lastError}</div>}
        <div className="model-heading"><span>Models <b>{provider.models.length}</b></span><span>Health</span></div>
        <div className="model-list">{provider.models.map((model) => <div className={`model-row ${modelIssue(model) ? 'has-issue' : ''}`} key={model.id}>
          <button className={`toggle ${model.enabled ? 'on' : ''}`} onClick={() => void toggleModel(model)} aria-label={`Toggle ${model.modelId}`}><i /></button>
          <span className="model-name"><strong>{model.displayName || model.modelId}</strong><small>{model.modelId}{model.lastLatencyMs ? ` · ${model.lastLatencyMs}ms` : ''}</small></span>
          <ModelIssueBadge model={model} />
          <span className="model-row-actions">
            {modelIssue(model) && <button className="icon-button" title="Reset this model's health and cooldown" onClick={() => void resetModel(model)} disabled={busy === model.id}>{busy === model.id ? <LoaderCircle size={13} className="spin" /> : <RotateCcw size={13} />}</button>}
            <button className="icon-button danger" title="Remove this model" onClick={() => void removeModel(provider, model)} disabled={busy === model.id}><Trash2 size={13} /></button>
            <span className="priority-badge" title="Routing priority">{model.priority}</span>
          </span>
        </div>)}{!provider.models.length && <p className="muted-paragraph">No models yet. Add one below to start routing.</p>}</div>
        <div className="model-add-row">
          <input className="form-input" value={modelDrafts[provider.id] ?? ''} onChange={(event) => setModelDrafts((current) => ({ ...current, [provider.id]: event.target.value }))} placeholder="Add a model ID, e.g. gemini-2.5-flash" onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void addModel(provider); } }} />
          <button className="button outline small-button" onClick={() => void addModel(provider)} disabled={busy === `add-${provider.id}` || !(modelDrafts[provider.id] ?? '').trim()}>{busy === `add-${provider.id}` ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />} Add model</button>
        </div>
        <div className="provider-card-footer"><span><LockKeyhole size={13} /> Key encrypted</span><button className="button outline small-button" onClick={() => setRotateTarget(provider)}><KeyRound size={13} /> Rotate key</button><button className="button outline small-button" onClick={() => void test(provider)} disabled={busy === provider.id}>{busy === provider.id ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />} Test connection</button><button className={`provider-toggle ${provider.enabled ? 'enabled' : ''}`} onClick={() => void toggle(provider)} aria-label={provider.enabled ? 'Disable provider' : 'Enable provider'}><i /></button></div>
      </section>;
    })}</div>}
    {showForm && <AddProviderModal onClose={() => setShowForm(false)} onCreated={async () => { setShowForm(false); await refresh(); }} notify={notify} />}
    {rotateTarget && <RotateProviderKeyModal provider={rotateTarget} onClose={() => setRotateTarget(null)} onRotated={async () => { setRotateTarget(null); await refresh(); }} notify={notify} />}
  </>;
}

function RotateProviderKeyModal({ provider, onClose, onRotated, notify }: { provider: Provider; onClose: () => void; onRotated: () => Promise<void>; notify: (message: string, kind?: 'success' | 'error') => void }) {
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await api<{ autoTest?: AutoTestResult | null }>(`/admin/providers/${provider.id}/credential`, { method: 'PATCH', body: JSON.stringify({ apiKey }) });
      await onRotated();
      if (result.autoTest) {
        notify(result.autoTest.success
          ? `New key verified · ${result.autoTest.latencyMs ?? 0} ms`
          : result.autoTest.message ?? 'Key saved, but the live test call failed.', result.autoTest.success ? 'success' : 'error');
      } else {
        notify('New key saved.');
      }
    } catch (error) {
      notify(loginMessage(error, 'The provider key could not be rotated.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return <Modal title={`Rotate ${provider.name} key`} subtitle="The previous credential is replaced. The new key is encrypted and never returned." onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <label className="field-label">New provider API key<div className="secret-input"><input className="form-input" type={showKey ? 'text' : 'password'} value={apiKey} onChange={(event) => setApiKey(event.target.value)} autoComplete="new-password" placeholder="Paste the replacement key" required /><button type="button" className="icon-button" onClick={() => setShowKey((value) => !value)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label>
      <div className="key-reveal-warning"><TriangleAlert size={17} /><span>The new key is tested immediately. If the test fails, the provider stays out of rotation until it passes.</span></div>
      <div className="modal-actions"><button type="button" className="button outline" onClick={onClose}>Cancel</button><button className="button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <KeyRound size={15} />} Replace key</button></div>
    </form>
  </Modal>;
}

function AddProviderModal({ onClose, onCreated, notify }: { onClose: () => void; onCreated: () => Promise<void>; notify: (message: string, kind?: 'success' | 'error') => void }) {
  const [providerKey, setProviderKey] = useState('openrouter');
  const [name, setName] = useState('OpenRouter');
  const [adapter, setAdapter] = useState<'openai-compatible' | 'gemini'>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://openrouter.ai/api/v1');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState('openrouter/free');
  const [freeTier, setFreeTier] = useState(true);
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const presets: Record<string, { name: string; key: string; url: string; adapter: 'openai-compatible' | 'gemini'; model: string }> = {
    groq: { name: 'Groq', key: 'groq', url: 'https://api.groq.com/openai/v1', adapter: 'openai-compatible', model: 'llama-3.3-70b-versatile' },
    cerebras: { name: 'Cerebras', key: 'cerebras', url: 'https://api.cerebras.ai/v1', adapter: 'openai-compatible', model: 'llama-3.3-70b' },
    mistral: { name: 'Mistral', key: 'mistral', url: 'https://api.mistral.ai/v1', adapter: 'openai-compatible', model: 'mistral-small-latest' },
    openrouter: { name: 'OpenRouter', key: 'openrouter', url: 'https://openrouter.ai/api/v1', adapter: 'openai-compatible', model: 'openrouter/free' },
    nvidia: { name: 'NVIDIA NIM', key: 'nvidia', url: 'https://integrate.api.nvidia.com/v1', adapter: 'openai-compatible', model: 'meta/llama-3.3-70b-instruct' },
    sambanova: { name: 'SambaNova', key: 'sambanova', url: 'https://api.sambanova.ai/v1', adapter: 'openai-compatible', model: 'Meta-Llama-3.3-70B-Instruct' },
    gemini: { name: 'Google Gemini', key: 'gemini', url: '', adapter: 'gemini', model: 'gemini-2.5-flash' },
    custom: { name: 'Custom provider', key: 'custom', url: 'https://api.example.com/v1', adapter: 'openai-compatible', model: 'your-model-id' },
  };
  const choosePreset = (value: string) => {
    const preset = presets[value];
    setProviderKey(preset.key); setName(preset.name); setBaseUrl(preset.url); setAdapter(preset.adapter); setModels(preset.model);
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const modelList = models.split(/[\n,]+/u).map((entry) => entry.trim()).filter(Boolean).map((modelId, index) => ({ modelId, displayName: modelId, priority: (index + 1) * 10 }));
      const result = await api<{ autoTest?: AutoTestResult | null }>('/admin/providers', { method: 'POST', body: JSON.stringify({ providerKey, name, adapter, baseUrl, apiKey, freeTier, models: modelList }) });
      await onCreated();
      if (result.autoTest) {
        notify(result.autoTest.success
          ? `${name} added and verified · ${result.autoTest.latencyMs ?? 0} ms`
          : `${name} added, but its first test failed: ${result.autoTest.message ?? 'no response'}. It stays out of rotation until a test passes.`,
        result.autoTest.success ? 'success' : 'error');
      } else {
        notify(`${name} added to the provider pool.`);
      }
    } catch (error) { notify(loginMessage(error, 'Could not add the provider.'), 'error'); }
    finally { setBusy(false); }
  };
  return <Modal title="Connect a provider" subtitle="The key is encrypted before storage and never shown again. It is tested immediately — routing starts only if the test passes." onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <label className="field-label">Provider preset<select className="form-select" value={Object.keys(presets).find((key) => presets[key].key === providerKey && presets[key].name === name) ?? 'custom'} onChange={(event) => choosePreset(event.target.value)}>{Object.entries(presets).map(([key, preset]) => <option key={key} value={key}>{preset.name}</option>)}</select></label>
      <div className="form-grid two"><label className="field-label">Display name<input className="form-input" value={name} onChange={(event) => setName(event.target.value)} required /></label><label className="field-label">Provider slug<input className="form-input" value={providerKey} onChange={(event) => setProviderKey(event.target.value.toLowerCase().replace(/[^a-z0-9_-]/gu, '-'))} required /></label></div>
      <label className="field-label">Adapter<select className="form-select" value={adapter} onChange={(event) => setAdapter(event.target.value as 'openai-compatible' | 'gemini')}><option value="openai-compatible">OpenAI-compatible API</option><option value="gemini">Google Gemini API</option></select></label>
      {adapter === 'openai-compatible' && <label className="field-label">API base URL<input className="form-input" type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" required /><small>Use the provider's OpenAI-compatible base URL, without /chat/completions.</small></label>}
      {providerKey === 'openrouter' && <div className="provider-preset-note"><strong>OpenRouter free-model setup</strong><p>The default <code>openrouter/free</code> model selects from OpenRouter's currently available free models. For a fixed reasoning model, enter an exact <code>:free</code> ID from the catalog, such as <code>deepseek/deepseek-r1-0528:free</code> if it is still listed there. Rosters and limits change; do not add paid model fallbacks.</p><a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">Create an OpenRouter API key <ArrowUpRight size={13} /></a></div>}
      <label className="field-label">Provider API key<div className="secret-input"><input className="form-input" type={showKey ? 'text' : 'password'} value={apiKey} onChange={(event) => setApiKey(event.target.value)} autoComplete="new-password" placeholder="Paste provider key" required /><button type="button" className="icon-button" onClick={() => setShowKey((value) => !value)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label>
      <label className="field-label">Model IDs<textarea className="form-textarea" value={models} onChange={(event) => setModels(event.target.value)} rows={3} placeholder="One model per line" required /><small>Model availability and free quotas are controlled by each provider; verify their current terms.</small></label>
      <label className="checkbox-row"><input type="checkbox" checked={freeTier} onChange={(event) => setFreeTier(event.target.checked)} /><span><strong>Authorized free-tier connection</strong><small>Only checked free-tier providers are eligible for routing.</small></span></label>
      <div className="modal-actions"><button type="button" className="button outline" onClick={onClose}>Cancel</button><button className="button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />} Add securely</button></div>
    </form>
  </Modal>;
}

function TasksPage({ tasks, refresh, onSelect, notify }: { tasks: StudioTask[]; refresh: () => Promise<void>; onSelect: (id: string) => void; notify: (message: string, kind?: 'success' | 'error') => void }) {
  const [filter, setFilter] = useState('all');
  const visible = tasks.filter((task) => filter === 'all' || task.status.toLowerCase() === filter);
  const cancel = async (task: StudioTask) => {
    try { await api(`/admin/tasks/${task.id}/cancel`, { method: 'POST' }); await refresh(); notify('Task cancelled.'); }
    catch (error) { notify(error instanceof Error ? error.message : 'Could not cancel task.', 'error'); }
  };
  const resume = async (task: StudioTask) => {
    try { await api(`/admin/tasks/${task.id}/resume`, { method: 'POST' }); await refresh(); notify('Task resumed.'); }
    catch (error) { notify(error instanceof Error ? error.message : 'Could not resume task.', 'error'); }
  };
  return <>
    <PageHeader eyebrow="EXECUTION MONITOR" title="Tasks & relay" description="Inspect persistent task state, provider attempts and saved handoff checkpoints." action={<button className="button outline" onClick={() => void refresh()}><RefreshCw size={15} /> Refresh</button>} />
    <div className="filter-tabs">{['all', 'queued', 'running', 'completed', 'failed'].map((item) => <button className={filter === item ? 'active' : ''} key={item} onClick={() => setFilter(item)}>{prettyStatus(item)}<span>{item === 'all' ? tasks.length : tasks.filter((task) => task.status.toLowerCase() === item).length}</span></button>)}</div>
    <section className="panel data-panel"><div className="table-scroll"><table className="data-table"><thead><tr><th>Task</th><th>Model route</th><th>Status</th><th>Stage</th><th>Attempts</th><th>Updated</th><th /></tr></thead><tbody>{visible.map((task) => <tr key={task.id}><td><button className="table-task" onClick={() => onSelect(task.id)}><strong>{task.id.slice(-12).toUpperCase()}</strong><small>{task.promptPreview || 'No prompt preview'}</small></button></td><td><span className="mono-cell">{task.model}</span></td><td><StatusPill status={task.status} /></td><td>{prettyStatus(task.currentStage)}</td><td>{task.attempts}</td><td>{formatTime(task.updatedAt)}</td><td className="row-actions">{['FAILED', 'RETRY_WAIT'].includes(task.status) && <button className="text-button" onClick={() => void resume(task)}>Resume</button>}{!['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.status) && <button className="icon-button danger" title="Cancel task" onClick={() => void cancel(task)}><X size={15} /></button>}<button className="icon-button" title="View details" onClick={() => onSelect(task.id)}><ChevronRight size={16} /></button></td></tr>)}</tbody></table></div>{!visible.length && <div className="empty-state"><div className="empty-icon"><FolderKanban size={20} /></div><strong>No tasks in this view</strong><span>New requests are added when an API client submits work.</span></div>}</section>
  </>;
}

function ApiAccessPage({ clients, refresh, notify, endpoint }: { clients: ApiClient[]; refresh: () => Promise<void>; notify: (message: string, kind?: 'success' | 'error') => void; endpoint: string }) {
  const [name, setName] = useState('Fire Counsel');
  const [busy, setBusy] = useState(false);
  const [unlimited, setUnlimited] = useState(true);
  const [requestsPerMinute, setRequestsPerMinute] = useState(30);
  const [dailyTokenLimit, setDailyTokenLimit] = useState(100_000);
  const [monthlyTokenLimit, setMonthlyTokenLimit] = useState(3_000_000);
  const [newKey, setNewKey] = useState('');
  const [revealed, setRevealed] = useState(false);
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await api<{ key: string; client: ApiClient }>('/admin/clients', {
        method: 'POST',
        body: JSON.stringify(unlimited
          ? { name, unlimited: true }
          : { name, unlimited: false, requestsPerMinute, dailyTokenLimit, monthlyTokenLimit }),
      });
      setNewKey(result.key);
      setRevealed(true);
      setName('');
      await refresh();
      notify(`${result.client.name} connected${result.client.unlimited ? ' with unlimited calls' : ''}.`);
    } catch (error) { notify(loginMessage(error, 'The API key could not be created.'), 'error'); }
    finally { setBusy(false); }
  };
  const toggle = async (client: ApiClient) => {
    try {
      await api(`/admin/clients/${client.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !client.enabled }) });
      await refresh();
      notify(`API key ${client.enabled ? 'revoked' : 'activated'}.`);
    } catch (error) { notify(loginMessage(error, 'The API key could not be updated.'), 'error'); }
  };
  const toggleUnlimited = async (client: ApiClient) => {
    try {
      await api(`/admin/clients/${client.id}`, { method: 'PATCH', body: JSON.stringify({ unlimited: !client.unlimited }) });
      await refresh();
      notify(client.unlimited ? `${client.name} now uses custom limits.` : `${client.name} now has unlimited calls.`);
    } catch (error) { notify(loginMessage(error, 'The client limits could not be updated.'), 'error'); }
  };
  return <>
    <PageHeader eyebrow="APPLICATION CONNECTIONS" title="API access" description="Create and revoke Victorious client keys. Upstream provider credentials are never shared with applications." />
    <div className="api-page-grid">
      <section className="panel api-key-create">
        <div className="panel-heading"><div><span className="section-icon blue"><KeyRound size={17} /></span><h2>Create a client key</h2></div><span className="unlimited-badge"><Zap size={10} /> Unlimited by default</span></div>
        <p className="panel-description">Keys are hashed before storage and only shown once after creation. Keep the secret on your server.</p>
        <form className="modal-form" onSubmit={create}>
          <label className="field-label">Application name<input className="form-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Fire Counsel" required /></label>
          <label className="checkbox-row"><input type="checkbox" checked={unlimited} onChange={(event) => setUnlimited(event.target.checked)} /><span><strong>Unlimited calls &amp; tokens</strong><small>Personal router mode: no rate limit and no daily/monthly token cap. Fire Counsel projects are always unlimited.</small></span></label>
          {!unlimited && <div className="form-grid two">
            <label className="field-label">Requests per minute<input className="form-input" type="number" min={1} max={100_000} value={requestsPerMinute} onChange={(event) => setRequestsPerMinute(Number(event.target.value))} /></label>
            <label className="field-label">Daily token cap<input className="form-input" type="number" min={1000} max={10000000} step={1000} value={dailyTokenLimit} onChange={(event) => setDailyTokenLimit(Number(event.target.value))} /></label>
            <label className="field-label">Monthly token cap<input className="form-input" type="number" min={1000} max={100000000} step={10000} value={monthlyTokenLimit} onChange={(event) => setMonthlyTokenLimit(Number(event.target.value))} /></label>
          </div>}
          <button className="button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />} Generate API key</button>
        </form>
        <div className="key-security-note"><ShieldCheck size={16} /><span><strong>Client keys are separate from provider keys</strong><small>Revoke any key instantly without touching your upstream provider connections.</small></span></div>
      </section>
      <section className="panel connection-snippet">
        <div className="panel-heading"><div><span className="section-icon violet"><TerminalSquare size={17} /></span><h2>Fire Counsel connection</h2></div><span className="safe-label">Server-side only</span></div>
        <p className="panel-description">Set these environment variables in your application backend. Never put the key in browser code.</p>
        <pre className="code-block"><code><span className="code-purple">AI_BASE_URL</span>=<span className="code-green">"{endpoint.replace('/chat/completions', '')}"</span>{'\n'}<span className="code-purple">AI_API_KEY</span>=<span className="code-green">"$VICTORIOUS_API_KEY"</span>{'\n'}<span className="code-purple">AI_DEFAULT_MODEL</span>=<span className="code-green">"auto"</span></code></pre>
        <button className="button outline small-button" onClick={() => { void navigator.clipboard.writeText(`AI_BASE_URL="${endpoint.replace('/chat/completions', '')}"\nAI_API_KEY="$VICTORIOUS_API_KEY"\nAI_DEFAULT_MODEL="auto"`); notify('Environment snippet copied.'); }}><Copy size={14} /> Copy snippet</button>
      </section>
    </div>
    <section className="panel clients-panel">
      <div className="panel-heading"><div><span className="section-icon cyan"><FileKey2 size={17} /></span><h2>Client keys</h2></div><span className="subtle-text">{clients.length} total</span></div>
      {clients.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th>Application</th><th>Permissions</th><th>Limits</th><th>Last used</th><th>Status</th><th /></tr></thead><tbody>{clients.map((client) => <tr key={client.id}>
        <td><strong>{client.name}</strong><small className="block-muted">Created {formatTime(client.createdAt)}</small></td>
        <td><span className="permission-chip">chat</span><span className="permission-chip">tasks</span><span className="permission-chip">models</span></td>
        <td>{client.unlimited
          ? <span className="unlimited-badge"><Zap size={10} /> Unlimited</span>
          : <small className="block-muted">{client.requestsPerMinute} req/min · {formatNumber(client.dailyTokenLimit)} tokens/day · {formatNumber(client.monthlyTokenLimit)} tokens/month</small>}</td>
        <td>{formatTime(client.lastUsedAt)}</td>
        <td><StatusPill status={client.enabled ? 'active' : 'disabled'} /></td>
        <td className="row-actions">
          <button className="button outline small-button" onClick={() => void toggleUnlimited(client)}>{client.unlimited ? <Gauge size={13} /> : <Zap size={13} />}{client.unlimited ? 'Set limits' : 'Make unlimited'}</button>
          <button className="button outline small-button" onClick={() => void toggle(client)}>{client.enabled ? <Trash2 size={13} /> : <Check size={13} />}{client.enabled ? 'Revoke' : 'Enable'}</button>
        </td>
      </tr>)}</tbody></table></div> : <div className="empty-state compact-empty"><strong>No client keys yet</strong><span>Create a key for Fire Counsel or another trusted backend.</span></div>}
    </section>
    {revealed && <Modal title="Copy your new API key" subtitle="This key is shown once. Copy it now and store it in a server-side secret manager." onClose={() => { setRevealed(false); setNewKey(''); }}><div className="key-reveal-warning"><TriangleAlert size={18} /><span>Closing this window permanently hides the key. It cannot be retrieved later.</span></div><div className="revealed-key"><code>{newKey}</code><button className="icon-button" onClick={() => { void navigator.clipboard.writeText(newKey); notify('API key copied.'); }}><Copy size={16} /></button></div><div className="modal-actions"><button className="button primary" onClick={() => { void navigator.clipboard.writeText(newKey); notify('API key copied.'); }}>Copy key</button><button className="button outline" onClick={() => { setRevealed(false); setNewKey(''); }}>Done</button></div></Modal>}
  </>;
}

function SettingsPage({ configured, endpoint, onLogout, alertEmail, timeoutSeconds, alerts, onTestAlert, onRefreshAlerts }: {
  configured: Record<string, boolean>;
  endpoint: string;
  onLogout: () => void;
  alertEmail: string;
  timeoutSeconds: number;
  alerts: AdminAlertRecord[];
  onTestAlert: () => Promise<void>;
  onRefreshAlerts: () => Promise<void>;
}) {
  const [testing, setTesting] = useState(false);
  const statuses: [string, string, boolean][] = [
    ['Neon PostgreSQL', 'Database and durable task storage', configured.database],
    ['Provider key vault', 'AES-256-GCM encryption configured', configured.encryptionKey],
    ['Admin session signing', 'HTTP-only dashboard session configured', configured.sessionSecret],
    ['Admin password', 'Required to sign in to this console', configured.adminPassword],
    ['Task queue', 'Cloudflare Queue binding', configured.taskQueue],
    ['Email alerts', 'Resend, Brevo or webhook delivery configured', configured.emailAlerts],
  ];
  const sendTest = async () => {
    setTesting(true);
    try { await onTestAlert(); }
    finally { setTesting(false); }
  };
  return <>
    <PageHeader eyebrow="SYSTEM CONFIGURATION" title="Settings" description="Deployment secrets, environment health and client connection details." action={<button className="button outline" onClick={onLogout}><LogOut size={15} /> Sign out</button>} />
    <section className="panel settings-panel"><div className="panel-heading"><div><span className="section-icon blue"><Settings size={17} /></span><h2>Environment status</h2></div><span className="subtle-text">Values are never displayed</span></div><div className="settings-list">{statuses.map(([name, description, enabled]) => <div className="settings-row" key={name}><span className={`settings-check ${enabled ? 'ok' : 'missing'}`}>{enabled ? <Check size={15} /> : <TriangleAlert size={15} />}</span><span><strong>{name}</strong><small>{description}</small></span><StatusPill status={enabled ? 'healthy' : 'needs_setup'} /></div>)}</div><div className="settings-callout"><ShieldCheck size={18} /><div><strong>Never commit secrets or expose upstream API keys</strong><p>Set all secrets in your hosting provider's secret manager. The dashboard only receives a boolean configuration status.</p></div></div></section>
    <section className="panel settings-panel alert-settings-panel">
      <div className="panel-heading"><div><span className="section-icon green"><Mail size={17} /></span><h2>Exhaustion alerts</h2></div><span className={`live-badge ${configured.emailAlerts ? '' : 'muted-badge'}`}><i />{configured.emailAlerts ? 'Email configured' : 'Email not configured'}</span></div>
      <div className="alert-config-grid">
        <div className="alert-config-row"><span><small>Alert recipient</small><strong>{alertEmail}</strong></span><span><small>Model timeout</small><strong>{timeoutSeconds}s per attempt</strong></span><span><small>Delivery</small><strong>{configured.emailAlerts ? 'Resend → Brevo → Webhook' : 'Needs RESEND_API_KEY / BREVO_API_KEY / ALERT_WEBHOOK_URL'}</strong></span></div>
        <p className="panel-description">When every eligible model is out of tokens, rate limited or failing, the router emails the recipient above with the per-model breakdown. Repeat alerts are deduplicated for 30 minutes so an outage cannot spam the inbox.</p>
        <div className="alert-actions">
          <button className="button primary small-button" onClick={() => void sendTest()} disabled={testing}>{testing ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />} Send test alert</button>
          <button className="button outline small-button" onClick={() => void onRefreshAlerts()}><RefreshCw size={14} /> Refresh log</button>
        </div>
        {alerts.length ? <div className="alert-log-list">{alerts.slice(0, 8).map((alert) => <div className="alert-log-row" key={alert.id}><span><strong>{alert.subject}</strong><small>{alert.channel} · {alert.recipientEmail} · {formatTime(alert.createdAt)}</small>{alert.error && <small className="alert-error">{alert.error}</small>}</span><StatusPill status={alert.status === 'sent' ? 'healthy' : alert.status} /></div>)}</div> : <div className="empty-state compact-empty"><strong>No alerts sent yet</strong><span>Alerts are recorded here whenever the model pool runs dry.</span></div>}
      </div>
    </section>
    <section className="panel endpoint-settings"><div className="panel-heading"><div><span className="section-icon cyan"><Zap size={17} /></span><h2>Universal endpoint</h2></div></div><div className="endpoint-inline"><code>{endpoint}</code><button className="button outline small-button" onClick={() => void navigator.clipboard.writeText(endpoint)}><Copy size={14} /> Copy</button></div><p className="panel-description">Compatible with OpenAI-style chat completions. Authenticate with a Victorious client key using the <code>Authorization: Bearer</code> header. Every response also returns <code>X-Routed-Provider</code>, <code>X-Routed-Model</code> and <code>X-Fallback-Count</code>.</p></section>
  </>;
}

function Modal({ title, subtitle, onClose, children }: { title: string; subtitle: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal-card"><div className="modal-header"><div><h2>{title}</h2><p>{subtitle}</p></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={18} /></button></div>{children}</section></div>;
}

function TaskDetailsModal({ details, busy, onClose, onAction }: { details: TaskDetails; busy: boolean; onClose: () => void; onAction: (action: 'resume' | 'cancel') => void }) {
  const task = details.task;
  return <Modal title="Task details" subtitle={`${task.id} · ${task.model}`} onClose={onClose}><div className="task-detail-top"><StatusPill status={task.status} /><span>{prettyStatus(task.currentStage)}</span><span>{task.attempts} execution{task.attempts === 1 ? '' : 's'}</span></div><div className="detail-section"><h3>Prompt</h3><p className="detail-output">{task.payload.messages.map((message) => message.content).join('\n\n')}</p></div>{task.output && <div className="detail-section"><h3>Current output / checkpoint</h3><pre className="detail-output pre-wrap">{task.output}</pre></div>}{task.error && <div className="provider-error"><TriangleAlert size={14} />{task.error}</div>}<div className="detail-section"><h3>Provider attempts</h3>{details.attempts.length ? <div className="attempt-list">{details.attempts.map((attempt) => <div className="attempt-row" key={attempt.id}><span className={`activity-indicator ${attempt.status === 'completed' ? 'green' : 'red'}`} /><span><strong>{attempt.providerKey} · {attempt.modelId}</strong><small>{attempt.error || `Finish: ${attempt.finishReason ?? 'stop'}`}</small></span><span>{attempt.latencyMs ? `${attempt.latencyMs}ms` : '—'}</span></div>)}</div> : <p className="muted-paragraph">No provider attempts recorded yet.</p>}</div><div className="detail-section"><h3>Checkpoint / activity log</h3>{details.events.length ? <div className="detail-events">{details.events.slice(0, 12).map((event) => <div key={event.id}><time>{formatTime(event.createdAt)}</time><span>{event.message}</span></div>)}</div> : <p className="muted-paragraph">No task events recorded yet.</p>}</div><div className="modal-actions task-actions">{['FAILED', 'RETRY_WAIT'].includes(task.status) && <button className="button primary" disabled={busy} onClick={() => onAction('resume')}>{busy ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />} Resume task</button>}{!['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.status) && <button className="button danger-button" disabled={busy} onClick={() => onAction('cancel')}><X size={15} /> Cancel task</button>}<button className="button outline" onClick={onClose}>Close</button></div></Modal>;
}

function Toast({ text, kind, onDismiss }: { text: string; kind: 'success' | 'error'; onDismiss: () => void }) {
  return <div className={`toast ${kind}`}><span>{kind === 'success' ? <CheckCircle2 size={17} /> : <TriangleAlert size={17} />}</span>{text}<button className="icon-button" onClick={onDismiss}><X size={14} /></button></div>;
}

function App() {
  const [auth, setAuth] = useState<'loading' | 'signed-out' | 'signed-in'>('loading');
  const [page, setPage] = useState<Page>('dashboard');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [clients, setClients] = useState<ApiClient[]>([]);
  const [allTasks, setAllTasks] = useState<StudioTask[]>([]);
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [alerts, setAlerts] = useState<AdminAlertRecord[]>([]);
  const [endpoint, setEndpoint] = useState('/v1/chat/completions');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [selectedTask, setSelectedTask] = useState<TaskDetails | null>(null);
  const [taskBusy, setTaskBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; kind: 'success' | 'error' } | null>(null);
  const [loading, setLoading] = useState(false);
  const providers = summary?.providers ?? [];
  const tasks = summary?.tasks ?? [];
  const notify = useCallback((text: string, kind: 'success' | 'error' = 'success') => {
    setToast({ text, kind });
    window.setTimeout(() => setToast((current) => current?.text === text ? null : current), 4200);
  }, []);

  const refreshSummary = useCallback(async () => {
    const result = await api<Summary>('/admin/summary');
    setSummary(result);
    if (result.endpoint) setEndpoint(result.endpoint);
  }, []);
  const refreshClients = useCallback(async () => {
    const result = await api<{ clients: ApiClient[] }>('/admin/clients');
    setClients(result.clients);
  }, []);
  const refreshTasks = useCallback(async () => {
    const result = await api<{ tasks: StudioTask[] }>('/admin/tasks?limit=100');
    setAllTasks(result.tasks);
  }, []);
  const refreshSettings = useCallback(async () => {
    const result = await api<SettingsResponse>('/admin/settings');
    setEndpoint(result.endpoint);
    setSettings(result);
  }, []);
  const refreshAlerts = useCallback(async () => {
    const result = await api<{ alerts: AdminAlertRecord[] }>('/admin/alerts');
    setAlerts(result.alerts);
  }, []);
  const refreshAll = useCallback(async () => {
    setLoading(true);
    try { await Promise.all([refreshSummary(), refreshClients(), refreshSettings(), refreshTasks(), refreshAlerts()]); }
    catch (error) { if (error instanceof ApiError && error.status === 401) setAuth('signed-out'); else notify(loginMessage(error, 'Unable to load the dashboard.'), 'error'); }
    finally { setLoading(false); }
  }, [refreshAlerts, refreshClients, refreshSettings, refreshSummary, refreshTasks, notify]);

  useEffect(() => {
    void api<{ authenticated: boolean }>('/admin/me').then((result) => setAuth(result.authenticated ? 'signed-in' : 'signed-out')).catch(() => setAuth('signed-out'));
  }, []);
  useEffect(() => { if (auth === 'signed-in') void refreshAll(); }, [auth, refreshAll]);
  useEffect(() => {
    if (auth !== 'signed-in' || page !== 'tasks') return;
    void refreshTasks().catch(() => undefined);
    const timer = window.setInterval(() => { void refreshTasks().catch(() => undefined); }, 5000);
    return () => window.clearInterval(timer);
  }, [auth, page, refreshTasks]);
  useEffect(() => {
    if (auth !== 'signed-in') return;
    const active = tasks.some((task) => ['QUEUED', 'RUNNING', 'CHECKPOINTED', 'RETRY_WAIT'].includes(task.status));
    const timer = window.setInterval(() => { void refreshSummary().catch(() => undefined); }, active ? 3500 : 15000);
    return () => window.clearInterval(timer);
  }, [auth, tasks, refreshSummary]);

  const openTask = async (id: string) => {
    try { const result = await api<TaskDetails>(`/admin/tasks/${id}`); setSelectedTask(result); }
    catch (error) { notify(error instanceof Error ? error.message : 'Could not load task details.', 'error'); }
  };
  const handleTaskAction = async (action: 'resume' | 'cancel') => {
    if (!selectedTask) return;
    setTaskBusy(true);
    try { await api(`/admin/tasks/${selectedTask.task.id}/${action}`, { method: 'POST' }); await refreshSummary(); await openTask(selectedTask.task.id); notify(action === 'resume' ? 'Task resumed.' : 'Task cancelled.'); }
    catch (error) { notify(error instanceof Error ? error.message : `Could not ${action} task.`, 'error'); }
    finally { setTaskBusy(false); }
  };
  const testAlert = async () => {
    try {
      const result = await api<{ sent: boolean; deduplicated: boolean; channel: string; recipientEmail: string; error?: string }>('/admin/alerts/test', { method: 'POST' });
      await refreshAlerts();
      if (result.sent) notify(`Test alert delivered to ${result.recipientEmail} via ${result.channel}.`);
      else notify(`Alert logged but not emailed: ${result.error ?? 'no email provider configured.'}`, 'error');
    } catch (error) {
      notify(loginMessage(error, 'The test alert could not be sent.'), 'error');
    }
  };
  const logout = async () => {
    await api('/admin/logout', { method: 'POST' }).catch(() => undefined);
    setAuth('signed-out'); setSummary(null); setClients([]); setAlerts([]); setSettings(null);
  };

  if (auth === 'loading') return <div className="boot-screen"><div className="boot-mark">V</div><LoaderCircle className="spin" size={22} /></div>;
  if (auth === 'signed-out') return <LoginScreen onLogin={() => setAuth('signed-in')} />;

  const activeTaskCount = summary?.metrics.activeTasks
    ?? tasks.filter((task) => ['QUEUED', 'RUNNING', 'CHECKPOINTED', 'RETRY_WAIT'].includes(task.status)).length;
  const readyModelCount = providers
    .filter((provider) => provider.enabled && provider.freeTier)
    .flatMap((provider) => provider.models.filter((model) => model.enabled))
    .filter((model) => !modelIssue(model)).length;
  const eligibleModelCount = providers
    .filter((provider) => provider.enabled && provider.freeTier)
    .flatMap((provider) => provider.models.filter((model) => model.enabled)).length;
  const outage = describeOutage(providers);

  const pageNames: Record<Page, { title: string; subtitle: string }> = {
    dashboard: { title: 'Your AI command center', subtitle: 'Monitor routing, tasks and provider health in one place.' },
    chat: { title: 'Chat with models', subtitle: 'A private, multi-turn chat using your configured free-tier models.' },
    providers: { title: 'Provider pool', subtitle: 'Connect and manage authorized free-tier providers.' },
    tasks: { title: 'Tasks & relay', subtitle: 'Persistent execution, checkpoints and safe model handoffs.' },
    api: { title: 'API access', subtitle: 'Secure app credentials and integration details.' },
    settings: { title: 'Settings', subtitle: 'Infrastructure status and security configuration.' },
  };
  return <div className="app-shell">
    <Sidebar page={page} setPage={setPage} mobileOpen={mobileOpen} closeMobile={() => setMobileOpen(false)} onLogout={() => void logout()} activeTasks={activeTaskCount} systemHealthy={readyModelCount > 0} />
    <main className="main-shell">
      <header className="topbar"><button className="icon-button menu-button" onClick={() => setMobileOpen(true)} aria-label="Open menu"><Menu size={19} /></button><div className="breadcrumb"><span>Workspace</span><ChevronRight size={13} /><strong>{pageNames[page].title}</strong></div><div className="topbar-actions"><span className="topbar-plan"><Gift size={16} /><span>{eligibleModelCount ? `${readyModelCount}/${eligibleModelCount} models ready` : 'Free-tier routing'}</span></span><button className="icon-button notification-button" title="System notifications"><Bell size={18} /><i /></button><div className="user-profile"><div className="user-avatar">V</div><span><strong>Studio Admin</strong><small>Owner</small></span><ChevronDown size={14} /></div><button className="icon-button refresh-top" title="Refresh" onClick={() => void refreshAll()}>{loading ? <LoaderCircle size={17} className="spin" /> : <RefreshCw size={16} />}</button></div></header>
      <div className="content-scroll"><div className="content-wrap">
        <div className="welcome-row"><div><span className="eyebrow">{page === 'dashboard' ? `${new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(new Date()).toUpperCase()} · YOUR STUDIO` : 'VICTORIOUS AI STUDIO'}</span><h1>{pageNames[page].title}</h1><p>{pageNames[page].subtitle}</p></div>{page === 'dashboard' && <div className="live-indicator"><i /> System live <span>·</span> {providers.length} providers</div>}</div>
        {page === 'dashboard' && <>{(eligibleModelCount > 0 && readyModelCount === 0) && <div className={`exhaustion-banner ${outage.tone}`} role="status"><div><strong>{outage.title}</strong><span>{outage.body}</span></div><button className="button outline small-button" onClick={() => setPage('providers')}><Network size={14} /> Open provider pool</button></div>}<EndpointBar endpoint={endpoint} /><DashboardPage summary={summary} onManage={() => setPage('providers')} onTaskCreated={async () => { await refreshSummary(); notify('Task queued for execution.'); }} onViewAll={() => setPage('tasks')} onSelectTask={(id) => void openTask(id)} onApi={() => setPage('api')} /></>}
        {page === 'chat' && <ChatPage providers={providers} onManageProviders={() => setPage('providers')} />}
        {page === 'providers' && <ProviderPage providers={providers} refresh={refreshSummary} notify={notify} />}
        {page === 'tasks' && <TasksPage tasks={allTasks} refresh={async () => { await Promise.all([refreshTasks(), refreshSummary()]); }} onSelect={(id) => void openTask(id)} notify={notify} />}
        {page === 'api' && <ApiAccessPage clients={clients} refresh={refreshClients} notify={notify} endpoint={endpoint} />}
        {page === 'settings' && <SettingsPage
          configured={settings?.configured ?? {}}
          endpoint={endpoint}
          onLogout={() => void logout()}
          alertEmail={settings?.adminAlertEmail ?? 'hillarymmaka@gmail.com'}
          timeoutSeconds={settings?.modelTimeoutSeconds ?? 30}
          alerts={alerts}
          onTestAlert={testAlert}
          onRefreshAlerts={refreshAlerts}
        />}
        <footer className="main-footer"><span>Victorious AI Studio <i>v0.1</i></span><span><ShieldCheck size={13} /> Private by design · provider keys stay server-side</span><button className="footer-refresh" onClick={() => void refreshAll()}><RefreshCw size={12} /> Last sync {loading ? 'syncing…' : 'now'}</button></footer>
      </div></div>
    </main>
    {selectedTask && <TaskDetailsModal details={selectedTask} busy={taskBusy} onClose={() => setSelectedTask(null)} onAction={(action) => void handleTaskAction(action)} />}
    {toast && <Toast text={toast.text} kind={toast.kind} onDismiss={() => setToast(null)} />}
  </div>;
}

export default App;
