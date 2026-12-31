// Models and sign-in. Credentials stay on this machine in pi's auth.json.

import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { get, type ModelChoice, patchQuery, peek, type Provider, request } from "../api.ts";
import { effortName, modelLabel } from "../ui/names.ts";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Radio } from "@base-ui/react/radio";
import { ACCENTS, type Appearance, appearance, type Material, MATERIALS, type Preset, PRESETS, restyle, type Shape, SHAPES, type Theme, type UpDown } from "../ui/appearance.ts";
import { Card, Details, ErrorNote, Page, Segmented, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { GuideCard } from "../ui/Guide.tsx";
import "./settings.css";
import { settings as text } from "../i18n/settings.ts";
import { common } from "../i18n/common.ts";
import { LOCALE_NAMES, LOCALES, locale, type Locale, setLocale } from "../i18n/locale.ts";
import { wave3 } from "../i18n/wave3.ts";

type LoginState = {
  status: "running" | "done" | "failed" | "cancelled";
  events: { type: string; url?: string; message?: string; userCode?: string; verificationUri?: string }[];
  prompt?: { id: number; type: string; message: string; placeholder?: string; options?: { id: string; label: string }[] };
  error?: string;
};

const THINKING = ["low", "medium", "high", "xhigh"];
const THINKING_LABEL: Record<string, string> = text.thinking;
const ACCESS: Record<string, string> = { openai: text.access.openai, anthropic: text.access.anthropic, openrouter: text.access.openrouter, codex: text.access.codex };

function LoginProgress({ state, answer, onAnswer, onReply, onCancel, busy, unread }: { state: LoginState; answer: string; onAnswer(value: string): void; onReply(): void; onCancel(): void; busy: boolean; unread: boolean }) {
  const field = useId();
  if (state.status === "failed") return <div className="error" style={{ marginBottom: 12 }}>{text.login.failed(state.error ?? "")}</div>;
  if (state.status !== "running") return null;
  return (
    <div className="stack" style={{ paddingBottom: 12 }}>
      {state.events.map((event, index) =>
        event.type === "auth_url" ? (
          <a key={index} href={event.url} target="_blank" rel="noreferrer" className="button secondary small" style={{ alignSelf: "flex-start" }}>
            {text.login.continueInBrowser}
          </a>
        ) : event.type === "device_code" ? (
          <div key={index}>
            {text.login.enterCode} <code>{event.userCode}</code>{text.login.at}<a href={event.verificationUri} target="_blank" rel="noreferrer">{event.verificationUri}</a>
          </div>
        ) : event.message ? (
          <div key={index} className="faint">
            {event.message}
          </div>
        ) : null,
      )}
      {state.prompt ? (
        <div className="field auth-prompt">
          <label htmlFor={field}>{state.prompt.message}</label>
          <div className="row">
            {state.prompt.type === "select" ? <select id={field} className="input" aria-label={state.prompt.message} disabled={busy || unread} value={answer} onChange={(event) => onAnswer(event.target.value)}>
              <option value="" disabled>{text.login.chooseOption}</option>
              {(state.prompt.options ?? []).map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select> : <input
              id={field}
              className="input"
              aria-label={state.prompt.message}
              disabled={busy || unread}
              type={state.prompt.type === "secret" ? "password" : "text"}
              placeholder={state.prompt.placeholder ?? state.prompt.message}
              value={answer}
              onChange={(event) => onAnswer(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter" && !isImeComposing(event)) { event.preventDefault(); onReply(); } }}
            />}
            <button className="button small" disabled={busy || unread || state.prompt.type === "select" && !state.prompt.options?.some((option) => option.id === answer)} onClick={onReply}>
              {common.actions.ok}
            </button>
          </div>
        </div>
      ) : (
        <div className="row faint">
          <Spinner /> {text.login.waiting}
        </div>
      )}
      <button className="button quiet small" disabled={busy} style={{ alignSelf: "flex-start" }} onClick={onCancel}>{text.login.cancel}</button>
    </div>
  );
}

/** The models the product runs on, by what each does. */
type ModelRole = "main" | "documents" | "evaluator" | "fallback";
const ROLE_NAMES: Record<ModelRole, string> = { main: text.roles.main, documents: text.roles.documents, evaluator: text.roles.evaluator, fallback: text.roles.fallback };

export function Settings() {
  const authQuery = get<{ providers: Provider[]; model: ModelChoice; documents: ModelChoice; evaluator: ModelChoice; fallback: ModelChoice | null }>("/api/auth");
  const auth = useLoad(authQuery, []);
  const [saving, setSaving] = useViewState<{ role?: ModelRole; error?: unknown; notice?: string }>("model-settings", () => ({}));
  const [authView, setAuthView] = useViewState<{ busy: boolean; login?: { provider: string; state: LoginState }; error?: unknown }>("settings-auth-progress", () => ({ busy: false }));
  const { login, busy: authBusy, error } = authView;
  const setLogin = (login?: { provider: string; state: LoginState }) => setAuthView((previous) => ({ ...previous, login }));
  const setError = (error: unknown) => setAuthView((previous) => ({ ...previous, error }));
  const authPending = useRef(false), modelPending = useRef(false);
  const promptKey = login?.state.prompt ? `${login.provider}/${login.state.prompt.id}` : "none";
  const [input, setInput] = useState({ key: promptKey, value: "" });
  const answer = input.key === promptKey ? input.value : "";
  const setAnswer = (change: string | ((current: string) => string)) => setInput((previous) => {
    const current = previous.key === promptKey ? previous.value : "";
    if (typeof change === "function" && previous.key !== promptKey) return previous;
    return { key: promptKey, value: typeof change === "function" ? change(current) : change };
  });
  const loginRunning = login?.state.status === "running";
  // Login progress has one host owner. Keep no shared/cached copy of its prompts; useLoad cancels reads on a write,
  // provider change or unmount. The answer above stays local and is never part of cross-page view state.
  const status = useLoad<LoginState | undefined>(loginRunning && !authBusy ? () => request<LoginState>("GET", `/api/auth/${login.provider}`) : async () => undefined, [login?.provider, loginRunning, authBusy]);
  useEffect(() => { setInput((previous) => previous.key === promptKey ? previous : { key: promptKey, value: "" }); }, [promptKey]);

  useEffect(() => {
    if (!login || !loginRunning || authBusy || !status.value) return;
    setLogin({ provider: login.provider, state: status.value });
    if (status.value.status !== "running") auth.reload();
  }, [status.value, login?.provider, loginRunning, authBusy]);
  useEffect(() => {
    if (!loginRunning || authBusy || status.error || status.loading) return;
    const timer = setTimeout(status.reload, 1000);
    return () => clearTimeout(timer);
  }, [login?.provider, loginRunning, authBusy, status.error, status.loading, status.value]);

  const beginAuth = () => {
    if (authBusy || authPending.current || saving.role) return false;
    authPending.current = true;
    // Invalidate an older prompt read at the user action, before React commits the busy state.
    status.set(undefined);
    setAuthView((previous) => ({ ...previous, busy: true, error: undefined }));
    return true;
  };
  const endAuth = () => { authPending.current = false; setAuthView((previous) => ({ ...previous, busy: false })); };

  const start = async (provider: Provider, type: "oauth" | "api_key") => {
    if (loginRunning || !beginAuth()) return;
    setInput({ key: "none", value: "" });
    try {
      setLogin({ provider: provider.id, state: await request<LoginState>("POST", `/api/auth/${provider.id}/login`, { type }) });
    } catch (failure) {
      setError(failure);
    } finally {
      endAuth();
    }
  };
  const reply = async () => {
    if (!login?.state.prompt || status.error || !beginAuth()) return;
    const submitted = answer;
    try {
      setLogin({ provider: login.provider, state: await request<LoginState>("POST", `/api/auth/${login.provider}/answer`, { prompt: login.state.prompt.id, value: submitted }) });
      setAnswer((current) => current === submitted ? "" : current);
    } catch (failure) {
      setError(failure);
    } finally {
      endAuth();
    }
  };
  const cancel = async () => {
    if (!login || !beginAuth()) return;
    try {
      await request("POST", `/api/auth/${login.provider}/cancel`);
      setLogin(undefined);
      setAnswer("");
      auth.reload();
    } catch (failure) { setError(failure); }
    finally { endAuth(); }
  };
  const logout = async (provider: string) => {
    if (loginRunning || !beginAuth()) return;
    try { await request("POST", `/api/auth/${provider}/logout`); auth.reload(); }
    catch (failure) { setError(failure); }
    finally { endAuth(); }
  };
  const choose = async (model: ModelChoice, role: ModelRole = "main") => {
    if (saving.role || modelPending.current || authBusy || auth.error || !auth.value) return;
    modelPending.current = true;
    setSaving({ role });
    try {
      const saved = await request<{ model: ModelChoice }>("PUT", "/api/settings/model", { ...model, role });
      patchQuery(authQuery, (current) => ({ ...current, [role === "main" ? "model" : role]: saved.model }));
      const committed = peek(authQuery);
      if (committed) auth.set(committed);
      setSaving((previous) => ({ ...previous, notice: text.roles.saved(ROLE_NAMES[role]) }));
      auth.reload();
    } catch (error) {
      setSaving((previous) => ({ ...previous, error }));
      auth.reload();
    } finally {
      modelPending.current = false;
      setSaving((previous) => ({ ...previous, role: undefined }));
    }
  };

  const model = auth.value?.model;
  return (
    <Page title={common.pages.settings} subtitle={text.subtitle}>
      {saving.error ? <div className="stack"><span className="faint">{text.notConfirmed}</span><ErrorNote error={saving.error} /></div> : null}
      <ErrorNote error={error} />
      {auth.error ? <div className="stack"><ErrorNote error={auth.error} /><div className="row"><span className="faint">{auth.value ? text.lastLoaded : text.unreadable}</span><button className="button secondary small" disabled={auth.loading} onClick={auth.reload}>{auth.loading ? common.actions.retrying : text.retryAccounts}</button></div></div> : null}
      {!auth.value && auth.loading ? <Spinner /> : null}
      {saving.role ? <div className="faint" role="status" style={{ marginBottom: 10 }}>{text.roles.updating[saving.role]}</div> : null}
      {!saving.role && saving.notice ? <div className="faint" role="status" style={{ marginBottom: 10 }}>{saving.notice}</div> : null}
      {authBusy ? <div className="faint" role="status" style={{ marginBottom: 10 }}>{text.updatingAccount}</div> : null}
      {auth.value ? (
        <Card title={text.accounts} id="model-accounts">
          {/* Each account as a card: who it is, how it connects, whether it is ready (platform design §164). */}
          <div className="account-grid">
          {auth.value.providers.map((provider) => (
            <div key={provider.id} className={`account-card${provider.signedIn ? " ready" : ""}${login?.provider === provider.id ? " signing" : ""}`}>
              <div className="account-card-main">
                <span className="account-mark" aria-hidden="true">{provider.name.slice(0, 1)}</span>
                <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <span className="list-title">{provider.name}</span>
                  <span className="faint">{ACCESS[provider.id] ?? (provider.oauth ? text.access.oauth : text.access.key)}</span>
                </div>
                {provider.signedIn ? (
                  <div className="row account-card-state">
                    {provider.login ? (
                      <>
                        <span className="account-ready"><span className="dot" />{text.signedIn}{provider.source ? ` · ${provider.source}` : ""}</span>
                        <button className="button quiet small" disabled={Boolean(saving.role || authBusy || loginRunning || auth.error)} onClick={() => logout(provider.id)}>
                          {text.signOut}
                        </button>
                      </>
                    ) : (
                      <span className="account-ready"><span className="dot" />{text.available}</span>
                    )}
                  </div>
                ) : !provider.login ? (
                  <span
                    className="faint"
                    data-provider-diagnostic={provider.diagnostic?.reason ?? "unavailable"}
                    title={
                      provider.id === "codex" && provider.diagnostic?.reason === "auth_missing"
                        ? wave3.settings.codexAuthMissing(provider.diagnostic.authPath)
                        : provider.id === "codex" && provider.diagnostic?.reason === "binary_missing"
                          ? wave3.settings.codexBinaryMissing
                          : undefined
                    }
                  >
                    {provider.id === "codex" && provider.diagnostic?.reason === "auth_missing"
                      ? wave3.settings.codexAuthMissing(provider.diagnostic.authPath)
                      : provider.id === "codex" && provider.diagnostic?.reason === "binary_missing"
                        ? wave3.settings.codexBinaryMissing
                        : text.notFound}
                  </span>
                ) : (
                  <button className="button secondary small" disabled={Boolean(saving.role || authBusy || loginRunning || auth.error)} onClick={() => start(provider, provider.oauth ? "oauth" : "api_key")}>
                    {provider.oauth ? text.signIn : text.enterKey}
                  </button>
                )}
              </div>
              {login?.provider === provider.id ? <>
                {status.error ? <div className="stack"><ErrorNote error={status.error} /><span className="faint">{text.statusUnreadable}</span><button className="button secondary small" style={{ alignSelf: "flex-start" }} disabled={status.loading || authBusy} onClick={status.reload}>{status.loading ? common.actions.retrying : text.retryStatus}</button></div> : null}
                <LoginProgress state={login.state} answer={answer} onAnswer={setAnswer} onReply={reply} onCancel={cancel} busy={authBusy || Boolean(saving.role)} unread={Boolean(status.error)} />
              </> : null}
            </div>
          ))}
          </div>
        </Card>
      ) : null}
      {model && auth.value ? (
        <>
          <RoleCard title={text.cards.main} icon="chat" model={model} providers={auth.value.providers} disabled={Boolean(saving.role || authBusy || auth.error)} onChoose={(next) => choose(next)} note={text.cards.mainNote} />
          <Details title={wave3.settings.secondaryRoles}>
            <div className="stack" style={{ gap: 12, marginTop: 10 }}>
              <RoleCard title={text.cards.documents} icon="file" model={auth.value.documents} providers={auth.value.providers} disabled={Boolean(saving.role || authBusy || auth.error)} onChoose={(next) => choose(next, "documents")} note={text.cards.documentsNote} />
              <RoleCard title={text.cards.evaluator} icon="flask" model={auth.value.evaluator} providers={auth.value.providers} disabled={Boolean(saving.role || authBusy || auth.error)} onChoose={(next) => choose(next, "evaluator")} note={text.cards.evaluatorNote} />
              <FallbackCard
                model={auth.value.fallback}
                providers={auth.value.providers}
                disabled={Boolean(saving.role || authBusy || auth.error)}
                onChoose={(next) => choose(next, "fallback")}
                onNone={async () => {
                  if (saving.role || modelPending.current || authBusy || auth.error) return;
                  modelPending.current = true;
                  setSaving({ role: "fallback" });
                  try {
                    await request("DELETE", "/api/settings/model/fallback");
                    patchQuery(authQuery, (current) => ({ ...current, fallback: null }));
                    const committed = peek(authQuery);
                    if (committed) auth.set(committed);
                    setSaving((previous) => ({ ...previous, notice: text.roles.saved(ROLE_NAMES.fallback) }));
                    auth.reload();
                  } catch (failure) {
                    setSaving((previous) => ({ ...previous, error: failure }));
                    auth.reload();
                  } finally {
                    modelPending.current = false;
                    setSaving((previous) => ({ ...previous, role: undefined }));
                  }
                }}
              />
            </div>
          </Details>
        </>
      ) : null}
      <UnifiedUsageCard />
      <ModelLimitsCard />
      <RuntimeGovernanceCard />
      <WebSearchStatusCard />
      <LanguageCard />
      <AppearanceCard />
      <GuideCard />
    </Page>
  );
}

/** Unified ModelBudgets + completeSimple + 14-day work/compute telemetry card (GAP-R-06). */
function UnifiedUsageCard() {
  const loaded = useLoad(
    get<{
      workspaceBudget: { calls: number; reported_tokens: number; unknown_token_calls: number; charged_usd_micros: number | null; reserved_usd_micros: number; bound_violations: number } | null;
      learningRuns: { used?: number; cap?: number; reserved?: number } | null;
      work: { nodes?: Record<string, { requests: number; units: number }> } | null;
    }>("/api/usage"),
    [],
  );
  const val = loaded.value;
  const budget = val?.workspaceBudget;
  const totalRequests = Object.values(val?.work?.nodes ?? {}).reduce((sum, n) => sum + (n.requests ?? 0), 0);
  const totalUnits = Object.values(val?.work?.nodes ?? {}).reduce((sum, n) => sum + (n.units ?? 0), 0);
  return (
    <Card
      title={roleTitle(wave3.settings.unifiedUsageTitle, "chart")}
      id="unified-usage-card"
      actions={
        <button type="button" className="button quiet small" disabled={loaded.loading} onClick={loaded.reload}>
          {wave3.settings.refresh}
        </button>
      }
    >
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!val && loaded.loading ? <Spinner /> : null}
      {val ? (
        <dl className="facts" style={{ margin: 0, fontSize: "0.8125rem" }} data-unified-usage="true">
          <dt>{wave3.settings.totalCalls}</dt>
          <dd>{budget ? budget.calls.toLocaleString() : "—"}</dd>
          <dt>{wave3.settings.reportedTokens}</dt>
          <dd>{budget ? budget.reported_tokens.toLocaleString() : "—"}</dd>
          <dt>{wave3.settings.chargedReserved}</dt>
          <dd>
            {budget
              ? `$${((budget.charged_usd_micros ?? 0) / 1_000_000).toFixed(4)} / $${(budget.reserved_usd_micros / 1_000_000).toFixed(4)}`
              : "—"}
          </dd>
          <dt>{wave3.settings.learningRuns}</dt>
          <dd>{val.learningRuns ? `${val.learningRuns.used ?? 0} / ${val.learningRuns.cap ?? "—"}` : "—"}</dd>
          <dt>{wave3.settings.workRequestsUnits}</dt>
          <dd>{totalRequests} / {totalUnits}</dd>
        </dl>
      ) : null}
    </Card>
  );
}

/** Progressive-disclosure runtime switches, privacy/memory recall toggles, rollback, cache revoke, and PIT audit (GAP-R-09 / UX-W3-RAQS-V2-01). */
function RuntimeGovernanceCard() {
  const rt = useLoad(
    get<{ revision: number; values?: Record<string, string>; entries?: { name: string; value: string; effective?: string }[] }>("/api/runtime"),
    [],
  );
  const hist = useLoad(get<{ history: { revision: number; at: number; actor: string; reason: string }[] }>("/api/runtime/history"), []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<unknown>();
  const [pitAudit, setPitAudit] = useState<{ total_runs?: number; affected_runs?: unknown[]; count?: number } | null>(null);

  const toggles: { key: string; label: string; on: string; off: string }[] = [
    { key: "memory_recall", label: wave3.settings.switchMemoryRecall, on: "on", off: "off" },
    { key: "memory_backfill", label: wave3.settings.switchMemoryBackfill, on: "on", off: "off" },
    { key: "plan_review", label: wave3.settings.switchPlanReview, on: "on", off: "off" },
    { key: "auto_followups", label: wave3.settings.switchAutoFollowups, on: "on", off: "off" },
  ];

  const toggleSwitch = async (key: string, label: string, nextValue: string, onValue: string) => {
    if (!rt.value || busy) return;
    setBusy(true);
    setErr(undefined);
    setNotice(undefined);
    try {
      await request("PUT", "/api/runtime", {
        changes: { [key]: nextValue },
        expected_revision: rt.value.revision,
        reason: `Settings UI switched ${key} to ${nextValue}`,
      });
      setNotice(wave3.settings.switchUpdated(label, nextValue === onValue));
      rt.reload();
      hist.reload();
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };
  const rollbackRuntime = async (to: number) => {
    if (!rt.value || busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      await request("POST", "/api/runtime/rollback", {
        to,
        expected_revision: rt.value.revision,
        reason: `Rolled back runtime to revision ${to} from Settings UI`,
      });
      setNotice(wave3.settings.runtimeRolledBack(to));
      rt.reload();
      hist.reload();
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };
  const revokeCache = async () => {
    if (busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      await request("POST", "/api/cache/revoke", { scope: "all" });
      setNotice(wave3.settings.cacheRevoked);
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };
  const runPitAudit = async () => {
    if (busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      const res = await request<{ total_runs?: number; affected_runs?: unknown[]; count?: number }>("GET", "/api/audit/non-pit-industry");
      setPitAudit(res);
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };
  // UX-W3-RAQS-V2-01: GET /api/runtime returns `{ revision, entries: [{ name, value, effective }] }`.
  // Prefer `entries` while keeping backwards compatibility with legacy `values`.
  const vals: Record<string, string> = rt.value?.entries?.length
    ? Object.fromEntries(rt.value.entries.map((entry) => [entry.name, entry.effective ?? entry.value]))
    : (rt.value?.values ?? {});

  return (
    <Card title={roleTitle(wave3.settings.runtimeGovTitle, "lock")} id="runtime-governance-card">
      <Details title={wave3.settings.runtimeGovSummary}>
        <div className="stack" style={{ gap: 10, marginTop: 10 }} data-runtime-governance="true">
          {err ? <ErrorNote error={err} /> : null}
          {notice ? <div className="faint" role="status">{notice}</div> : null}
          {rt.value ? (
            <div className="stack" style={{ gap: 6 }}>
              <span className="faint" style={{ fontSize: "0.75rem" }}>
                {wave3.settings.activeRevision(rt.value.revision)}
              </span>
              {toggles.map((item) => {
                const active = vals[item.key] !== item.off;
                return (
                  <label key={item.key} className="row between wrap" style={{ gap: 8, fontSize: "0.8125rem" }}>
                    <span>{item.label}</span>
                    <button
                      type="button"
                      className="button secondary small"
                      data-runtime-switch={item.key}
                      data-runtime-state={active ? "on" : "off"}
                      disabled={busy}
                      onClick={() => void toggleSwitch(item.key, item.label, active ? item.off : item.on, item.on)}
                    >
                      {active ? wave3.settings.switchOn : wave3.settings.switchOff}
                    </button>
                  </label>
                );
              })}
            </div>
          ) : rt.loading ? <Spinner /> : null}
          <div className="row wrap" style={{ gap: 8 }}>
            <button type="button" className="button secondary small" disabled={busy} onClick={() => void revokeCache()}>
              {wave3.settings.revokeCache}
            </button>
            <button type="button" className="button secondary small" disabled={busy} onClick={() => void runPitAudit()}>
              {wave3.settings.runPitAudit}
            </button>
          </div>
          {pitAudit ? (
            <div className="note" role="status" data-pit-audit-result="true">
              {wave3.settings.pitAuditSummary(pitAudit.total_runs ?? 0, pitAudit.count ?? pitAudit.affected_runs?.length ?? 0)}
            </div>
          ) : null}
          {hist.value?.history?.length ? (
            <div className="stack" style={{ gap: 4 }}>
              <span className="faint" style={{ fontSize: "0.75rem" }}>{wave3.settings.recentRevisions}</span>
              {hist.value.history.slice(-5).reverse().map((entry) => (
                <div key={entry.revision} className="row between wrap" style={{ gap: 8, fontSize: "0.75rem" }}>
                  <span>{wave3.settings.revisionTag(entry.revision)} · {wave3.settings.formatHistoryReason(entry.reason)}</span>
                  {rt.value && entry.revision < rt.value.revision ? (
                    <button type="button" className="button quiet small" disabled={busy} onClick={() => void rollbackRuntime(entry.revision)}>
                      {wave3.settings.rollback}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Details>
    </Card>
  );
}

/** Web search health & Docker-free fallback status card (RAQS-WEB-01). */
function WebSearchStatusCard() {
  const loaded = useLoad(
    get<{
      ok: boolean;
      mode: "primary" | "fallback" | "unavailable";
      active_provider: string | null;
      primary: { provider: string; url: string; reachable: boolean; error: string | null };
      fallback: { enabled: boolean; provider: string; keyed: boolean; scope: string };
      reader: { provider: string; api_key_set: boolean };
      setup_hint: string;
    }>("/api/web/status"),
    [],
  );
  const w = text.webSearch;
  const val = loaded.value;
  const badge = !val
    ? null
    : val.mode === "primary"
      ? { label: w.available, tone: "good" }
      : val.mode === "fallback"
        ? { label: val.fallback.scope === "general_web" ? w.fallbackGeneral : w.fallbackReference, tone: "warn" }
        : { label: w.unavailable, tone: "" };
  const summary = !val
    ? ""
    : val.mode === "primary"
      ? w.primarySummary
      : val.mode === "fallback"
        ? val.fallback.scope === "general_web" ? w.fallbackGeneralSummary : w.fallbackReferenceSummary
        : w.unavailableSummary;

  return (
    <Card
      title={roleTitle(w.title, "search")}
      id="web-search-status"
      actions={
        <div className="row" style={{ gap: 8 }}>
          {badge ? <span className={`badge ${badge.tone}`} data-web-status={val?.mode}>{badge.label}</span> : null}
          <button type="button" className="button quiet small" disabled={loaded.loading} onClick={loaded.reload}>
            {w.recheck}
          </button>
        </div>
      }
    >
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!val && loaded.loading ? <div className="row faint"><Spinner /> {w.loading}</div> : null}
      {val ? (
        <div className="stack" style={{ gap: 8 }}>
          <p className="muted" style={{ margin: 0 }}>{summary}</p>
          <Details title={w.details}>
            <dl className="facts" style={{ margin: 0, fontSize: "0.78125rem" }}>
              <dt>{w.primaryLabel}</dt>
              <dd>{val.primary.provider} ({val.primary.url}) · {val.primary.reachable ? w.reachable : `${w.unreachable}${val.primary.error ? ` (${val.primary.error})` : ""}`}</dd>
              <dt>{w.fallbackLabel}</dt>
              <dd>{val.fallback.enabled ? `${w.enabled} · ${val.fallback.provider} (${val.fallback.scope})` : w.disabled}</dd>
              <dt>{w.readerLabel}</dt>
              <dd>{val.reader.provider} · {val.reader.api_key_set ? w.keyConfigured : w.anonymousMode}</dd>
            </dl>
          </Details>
        </div>
      ) : null}
    </Card>
  );
}

/** One role's model: any model of a signed-in provider, and its thinking level. */
/** The model work continues on when its own model's service is busy, unreachable or out of its usage (§78); none by
 * default. Switching is said in the conversation, and the next message of yours goes back to the conversation's model. */
function FallbackCard({ model, providers, onChoose, onNone, disabled }: { model: ModelChoice | null; providers: Provider[]; onChoose(model: ModelChoice): void; onNone(): void; disabled: boolean }) {
  const options = providers
    .filter((provider) => provider.signedIn)
    .flatMap((provider) => provider.models.map((item) => ({ value: `${provider.id}/${item.id}`, label: modelLabel({ provider: provider.id, modelId: item.id }) })));
  const value = model ? `${model.provider}/${model.modelId}` : "";
  if (model && !options.some((option) => option.value === value)) options.unshift({ value, label: modelLabel({ provider: model.provider, modelId: model.modelId }) });
  return (
    <Card title={roleTitle(text.cards.fallback, "restart")}>
      <select
        className="model-picker"
        aria-label={text.cards.fallbackModel}
        disabled={disabled}
        value={value}
        onChange={(event) => {
          if (!event.target.value) return void onNone();
          const [provider, ...rest] = event.target.value.split("/");
          onChoose({ provider: provider!, modelId: rest.join("/"), thinking: model?.thinking ?? "high" });
        }}
      >
        <option value="">{text.cards.none}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <p className="faint">{text.cards.fallbackNote}</p>
    </Card>
  );
}

/** A role's title with the mark of what it does, as each model card reads (§164). */
const roleTitle = (title: string, icon: string) => <span className="settings-role-title"><span className="settings-role-icon" aria-hidden="true"><Icon name={icon} size={15} /></span>{title}</span>;

function RoleCard({ title, icon, model, providers, onChoose, note, disabled }: { title: string; icon: string; model: ModelChoice; providers: Provider[]; onChoose(model: ModelChoice): void; note: string; disabled: boolean }) {
  const options = providers
    .filter((provider) => provider.signedIn)
    .flatMap((provider) => provider.models.map((item) => ({ value: `${provider.id}/${item.id}`, label: modelLabel({ provider: provider.id, modelId: item.id }) })));
  const value = `${model.provider}/${model.modelId}`;
  if (!options.some((option) => option.value === value)) options.unshift({ value, label: modelLabel({ provider: model.provider, modelId: model.modelId }) });
  return (
    <Card title={roleTitle(title, icon)}>
      <div className="row between wrap">
        <select
          className="model-picker"
          aria-label={text.cards.model(title)}
          disabled={disabled}
          value={value}
          onChange={(event) => {
            const [provider, ...rest] = event.target.value.split("/");
            onChoose({ provider: provider!, modelId: rest.join("/"), thinking: model.thinking });
          }}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <div className="segmented" role="group" aria-label={text.cards.effort(title)}>
          {THINKING.map((level) => (
            <button key={level} disabled={disabled} aria-pressed={model.thinking === level} className={model.thinking === level ? "active" : ""} onClick={() => onChoose({ ...model, thinking: level })}>
              {THINKING_LABEL[level]}
            </button>
          ))}
        </div>
      </div>
      {!THINKING.includes(model.thinking) ? <span className="faint">{text.cards.currentReasoning(effortName(model.thinking))}</span> : null}
      <div className="faint" style={{ marginTop: 8 }}>{note}</div>
    </Card>
  );
}

/** User-owned model usage & budget limits (GET / PUT /api/settings/model-limits). */
type LimitScope = "request" | "campaign" | "day";
type ModelBudgetLimit = { tokens?: number | null; usd_micros?: number | null };
type ModelBudgetLimits = Partial<Record<LimitScope, ModelBudgetLimit>>;
type LimitDraft = Record<LimitScope, { tokens: string; usd: string }>;

const LIMIT_SCOPES: { key: LimitScope; label: string; help: string }[] = [
  { key: "request", label: text.limits.request, help: text.limits.requestHelp },
  { key: "campaign", label: text.limits.campaign, help: text.limits.campaignHelp },
  { key: "day", label: text.limits.day, help: text.limits.dayHelp },
];

function limitsToDraft(limits: ModelBudgetLimits | undefined): LimitDraft {
  const fmtTokens = (v: number | null | undefined) => (typeof v === "number" ? String(v) : "");
  const fmtUsd = (v: number | null | undefined) => (typeof v === "number" ? Number((v / 1_000_000).toFixed(4)).toString() : "");
  return {
    request: { tokens: fmtTokens(limits?.request?.tokens), usd: fmtUsd(limits?.request?.usd_micros) },
    campaign: { tokens: fmtTokens(limits?.campaign?.tokens), usd: fmtUsd(limits?.campaign?.usd_micros) },
    day: { tokens: fmtTokens(limits?.day?.tokens), usd: fmtUsd(limits?.day?.usd_micros) },
  };
}

function parseDraftToLimits(draft: LimitDraft): { limits?: ModelBudgetLimits; error?: string } {
  const out: ModelBudgetLimits = {};
  for (const { key, label } of LIMIT_SCOPES) {
    const rawTok = draft[key].tokens.trim().replace(/,/g, "");
    const rawUsd = draft[key].usd.trim().replace(/[$,]/g, "");
    let tokens: number | null = null;
    let usd_micros: number | null = null;
    if (rawTok) {
      if (!/^\d+$/.test(rawTok)) return { error: text.limits.tokensWhole(label) };
      const parsed = Number(rawTok);
      if (!Number.isSafeInteger(parsed) || parsed < 0) return { error: text.limits.tokensRange(label) };
      tokens = parsed;
    }
    if (rawUsd) {
      if (!/^\d+(\.\d{1,6})?$/.test(rawUsd)) return { error: text.limits.usdAmount(label) };
      const micros = Math.round(Number(rawUsd) * 1_000_000);
      if (!Number.isSafeInteger(micros) || micros < 0) return { error: text.limits.usdRange(label) };
      usd_micros = micros;
    }
    out[key] = { tokens, usd_micros };
  }
  return { limits: out };
}

function ModelLimitsCard() {
  const query = get<{ limits: ModelBudgetLimits }>("/api/settings/model-limits");
  const loaded = useLoad(query, []);
  const [draft, setDraft] = useState<LimitDraft>(() => limitsToDraft(loaded.value?.limits));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<unknown>();
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    if (loaded.value && !dirty) setDraft(limitsToDraft(loaded.value.limits));
  }, [loaded.value, dirty]);

  const updateField = (scope: LimitScope, field: "tokens" | "usd", value: string) => {
    setDraft((prev) => ({ ...prev, [scope]: { ...prev[scope], [field]: value } }));
    setDirty(true);
    setNotice(undefined);
    setSaveErr(undefined);
  };

  const reset = () => {
    setDraft(limitsToDraft(loaded.value?.limits));
    setDirty(false);
    setSaveErr(undefined);
    setNotice(undefined);
  };

  const save = async () => {
    if (saving) return;
    const parsed = parseDraftToLimits(draft);
    if (parsed.error || !parsed.limits) {
      setSaveErr(new Error(parsed.error ?? text.limits.invalid));
      return;
    }
    setSaving(true);
    setSaveErr(undefined);
    setNotice(undefined);
    try {
      const saved = await request<{ limits: ModelBudgetLimits }>("PUT", "/api/settings/model-limits", { limits: parsed.limits });
      patchQuery(query, () => saved);
      loaded.set(saved);
      setDraft(limitsToDraft(saved.limits));
      setDirty(false);
      setNotice(text.limits.saved);
    } catch (failure) {
      setSaveErr(failure);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title={roleTitle(text.limits.title, "gear")}>
      {loaded.error ? (
        <div className="stack" style={{ marginBottom: 10 }}>
          <ErrorNote error={loaded.error} />
          <div className="row">
            <span className="faint">{text.limits.unreadable}</span>
            <button type="button" className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>
              {loaded.loading ? common.actions.retrying : common.actions.retry}
            </button>
          </div>
        </div>
      ) : null}
      {!loaded.value && loaded.loading ? <Spinner /> : (
        <form
          className="stack"
          style={{ gap: 12 }}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="limits-grid">
            {LIMIT_SCOPES.map(({ key, label, help }) => (
              <div key={key} className="limits-row">
                <div className="limits-scope">
                  <span className="limits-scope-name">{label}</span>
                  <span className="faint" style={{ fontSize: "0.75rem" }}>{help}</span>
                </div>
                <div className="limits-field">
                  <label htmlFor={`limit-${key}-tokens`}>{text.limits.maxTokens}</label>
                  <input
                    id={`limit-${key}-tokens`}
                    className="input"
                    inputMode="numeric"
                    placeholder={text.limits.noLimit}
                    disabled={saving}
                    value={draft[key].tokens}
                    onChange={(event) => updateField(key, "tokens", event.target.value)}
                  />
                </div>
                <div className="limits-field">
                  <label htmlFor={`limit-${key}-usd`}>{text.limits.maxSpend}</label>
                  <input
                    id={`limit-${key}-usd`}
                    className="input"
                    inputMode="decimal"
                    placeholder={text.limits.noLimit}
                    disabled={saving}
                    value={draft[key].usd}
                    onChange={(event) => updateField(key, "usd", event.target.value)}
                  />
                </div>
              </div>
            ))}
          </div>
          {saveErr ? <ErrorNote error={saveErr} /> : null}
          <div className="row between wrap" style={{ gap: 10 }}>
            <span className="faint" style={{ fontSize: "0.78125rem" }}>
              {text.limits.blankHint}
            </span>
            <div className="row" style={{ gap: 8 }}>
              {notice ? <span className="faint" role="status" style={{ fontSize: "0.78125rem" }}>{notice}</span> : null}
              {dirty ? (
                <button type="button" className="button quiet small" disabled={saving} onClick={reset}>
                  {common.actions.reset}
                </button>
              ) : null}
              <button type="submit" className="button small" disabled={saving || (!dirty && !loaded.error)}>
                {saving ? common.actions.saving : text.limits.save}
              </button>
            </div>
          </div>
        </form>
      )}
    </Card>
  );
}

/** Which language the workbench speaks (§239): both names stay readable whichever is chosen; choosing reloads the page. */
function LanguageCard() {
  return (
    <Card title={text.language.title}>
      <Segmented label={text.language.title} value={locale} options={LOCALES.map((value) => ({ value, label: LOCALE_NAMES[value] }))} onChange={(value: Locale) => setLocale(value)} />
      <div className="faint" style={{ marginTop: 8 }}>{text.language.note}</div>
    </Card>
  );
}

/** How the product looks for this viewer: the theme preset and its accent, the material and shape of surfaces, light or
 *  dark, and which color means a rise (A-share readers often read red up). Delivered, needs-you and blocked colors are the
 *  same in every preset (§235). A change spreads from where it was chosen: the pointer, or the focused control. */
function AppearanceCard() {
  const [chosen, setChosen] = useState(appearance());
  const pointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const choose = (change: Partial<Appearance>) => {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.getBoundingClientRect() : undefined;
    restyle(change, pointer.current ?? (focused ? { x: focused.left + focused.width / 2, y: focused.top + focused.height / 2 } : undefined));
    pointer.current = undefined;
    setChosen({ ...chosen, ...change });
  };
  return (
    <Card title={text.appearance.title}>
      <div onPointerDownCapture={(event) => { pointer.current = { x: event.clientX, y: event.clientY }; }}>
      <div className="appearance-group">
        <span className="appearance-label" id="appearance-preset">{text.appearance.theme}</span>
        <RadioGroup aria-labelledby="appearance-preset" className="preset-grid" value={chosen.preset} onValueChange={(value) => choose({ preset: value as Preset, accent: "" })}>
          {PRESETS.map((preset) => (
            <Radio.Root key={preset.value} value={preset.value} className="preset-option" style={{ "--preset": preset.accent } as CSSProperties}>
              <span className="preset-swatch" aria-hidden="true"><i /><i /><i /></span>
              <span className="preset-name">{preset.label}<Radio.Indicator className="preset-check"><Icon name="check" size={14} /></Radio.Indicator></span>
            </Radio.Root>
          ))}
        </RadioGroup>
      </div>
      <div className="appearance-group">
        <span className="appearance-label" id="appearance-accent">{text.appearance.accent}</span>
        <RadioGroup aria-labelledby="appearance-accent" className="accent-row" value={chosen.accent} onValueChange={(value) => choose({ accent: value as string })}>
          <Radio.Root value="" className="accent-option accent-default" aria-label={text.appearance.themeOwn} title={text.appearance.themeOwn} />
          {ACCENTS.map((accent) => (
            <Radio.Root key={accent.value} value={accent.value} className="accent-option" aria-label={accent.label} title={accent.label} style={{ "--swatch": accent.value } as CSSProperties} />
          ))}
        </RadioGroup>
      </div>
      <div className="appearance-group">
        <span className="appearance-label" id="appearance-material">{text.appearance.material}</span>
        <RadioGroup aria-labelledby="appearance-material" className="material-grid" value={chosen.material} onValueChange={(value) => choose({ material: value as Material })}>
          {MATERIALS.map((material) => (
            <Radio.Root key={material.value} value={material.value} className="material-option" data-look={material.value}>
              <span className="material-swatch" aria-hidden="true"><i /></span>
              <span className="material-name">{material.label}<Radio.Indicator className="preset-check"><Icon name="check" size={14} /></Radio.Indicator></span>
              <span className="material-note">{material.note}</span>
            </Radio.Root>
          ))}
        </RadioGroup>
      </div>
      <div className="appearance-group">
        <span className="appearance-label" id="appearance-shape">{text.appearance.shape}</span>
        <RadioGroup aria-labelledby="appearance-shape" className="shape-row" value={chosen.shape} onValueChange={(value) => choose({ shape: value as Shape })}>
          {SHAPES.map((shape) => (
            <Radio.Root key={shape.value} value={shape.value} className="shape-option" data-look={shape.value}>
              <span className="shape-swatch" aria-hidden="true" />
              {shape.label}
            </Radio.Root>
          ))}
        </RadioGroup>
      </div>
      <div className="row wrap" style={{ gap: 24 }}>
        <fieldset className="appearance-choice">
          <legend>{text.appearance.mode}</legend>
          <Segmented label={text.appearance.mode} value={chosen.theme} options={[{ value: "system", label: text.appearance.system }, { value: "light", label: text.appearance.light }, { value: "dark", label: text.appearance.dark }]} onChange={(value) => choose({ theme: value as Theme })} />
        </fieldset>
        <fieldset className="appearance-choice">
          <legend>{text.appearance.updown}</legend>
          <span className="updown-preview" aria-hidden="true"><span className="rise">+2.31%</span><span className="fall">−1.20%</span></span>
          <Segmented label={text.appearance.updown} value={chosen.updown} options={[{ value: "green-up", label: text.appearance.greenUp }, { value: "red-up", label: text.appearance.redUp }]} onChange={(value) => choose({ updown: value as UpDown })} />
        </fieldset>
      </div>
      <div className="faint" style={{ marginTop: 8 }}>{text.appearance.note}</div>
      </div>
    </Card>
  );
}
