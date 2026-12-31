// Connector sign-in stays in Plugins; only this browser surface receives the authorization link.
import { useEffect, useState } from "react";
import { get, request } from "../api.ts";
import { ErrorNote, useLoad } from "../ui/kit.tsx";
import { learning } from "../i18n/learning.ts";

const copy = learning.signIn;

type Status = { connector: string; state: "not_required" | "signed_out" | "pending" | "signed_in"; authorization_url?: string };

export function ConnectorSignIn({ connector }: { connector: string }) {
  const path = `/api/connectors/${encodeURIComponent(connector)}`;
  const status = useLoad(get<Status>(`${path}/authorization`), [connector]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") status.reload(); };
    window.addEventListener("focus", refresh);
    const timer = status.value?.state === "pending" && !status.error ? window.setInterval(refresh, 2000) : undefined;
    return () => { window.removeEventListener("focus", refresh); if (timer !== undefined) window.clearInterval(timer); };
    // Reload is a stable action on this connector's query, captured afresh when the sign-in state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connector, status.value?.state, status.error]);
  const act = async (action: "authorize" | "sign-out") => {
    setPending(true); setError(undefined);
    try { status.set(await request<Status>("POST", `${path}/${action}`, {})); }
    catch (failure) { setError(failure); }
    finally { setPending(false); }
  };
  const value = status.value;
  return <div className="stack" aria-label={copy.label}>
    <ErrorNote error={error ?? status.error} />
    <div className="row wrap">
      <span>{value?.state === "signed_in" ? copy.signedIn : value?.state === "pending" ? value.authorization_url ? copy.needsAuthorization : copy.completing : value?.state === "not_required" ? copy.notRequired : status.loading ? copy.reading : copy.notSignedIn}</span>
      {value?.state === "pending" && value.authorization_url ? <a className="button" href={value.authorization_url} target="_blank" rel="noopener noreferrer">{copy.continue}</a> : null}
      {value?.state === "signed_in" ? <button className="button small" disabled={pending} onClick={() => void act("sign-out")}>{pending ? copy.signingOut : copy.signOut}</button>
        : value?.state !== "not_required" ? <button className="button small" disabled={pending || status.loading} onClick={() => void act("authorize")}>{pending ? copy.preparing : value?.state === "pending" ? copy.restart : copy.connect}</button> : null}
      <button className="button small" disabled={pending} onClick={() => status.reload()}>{copy.refresh}</button>
    </div>
  </div>;
}
