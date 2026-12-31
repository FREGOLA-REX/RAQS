// A method is checked code for a strategy layer. Read its canonical asset/version; never execute it in the browser.
import { useLayoutEffect, useRef } from "react";
import { get } from "../api.ts";
import { CopyText } from "../ui/CopyText.tsx";
import { Details, ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { type Lineage } from "./Lineage.tsx";
import { Versions } from "./Versions.tsx";
import { versionToRead } from "./content.ts";
import { assets } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";

const copy = assets.method;

export type MethodDefinition = { name: string; layer: string; description: string; code: string; parameters?: Record<string, unknown> };
const LAYERS: Record<string, string> = copy.layers;

export function MethodContent({ method, identity, preview = false }: { method: MethodDefinition; identity: string; preview?: boolean }) {
  const [position, setPosition] = useViewState(`method-code-position:${identity}`, () => ({ top: 0, left: 0 }));
  const code = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (code.current) { code.current.scrollTop = position.top; code.current.scrollLeft = position.left; }
  }, [identity]);
  return <section className="method-definition" aria-label={copy.aria(method.name)}>
    <div className="method-definition-heading"><h3>{method.name}</h3><span className="badge">{copy.badge}</span><span className="faint">{LAYERS[method.layer] ?? method.layer}</span></div>
    <p className="muted">{method.description}</p>
    <p className="faint">{preview ? copy.previewNote : copy.checksNote}</p>
    {method.parameters !== undefined ? Object.keys(method.parameters).length ? <div className="method-parameters"><span className="faint">{copy.parameters}</span><pre className="code-block">{JSON.stringify(method.parameters, null, 2)}</pre></div> : null : preview ? <p className="faint">{copy.noParameters}</p> : null}
    <div className="row between"><span className="faint">{copy.code}</span><CopyText text={method.code} label={copy.copyCode(method.name)} /></div>
    <pre ref={code} className="method-code" role="region" aria-label={copy.codeAria(method.name)} tabIndex={0} onScroll={(event) => setPosition({ top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft })}><code>{method.code}</code></pre>
  </section>;
}

/** Plugin contents and retired history share the existing version owner; no per-method activation or rollback. */
export function MethodView({ id }: { id: string }) {
  const read = useLoad(get<Lineage>(`/api/assets/${id}/lineage`), [id]);
  const [history, setHistory] = useViewState(`method-history:${id}`, () => false);
  const mismatch = read.value && (read.value.id !== id || read.value.kind !== "custom_method");
  const version = read.value && !mismatch ? versionToRead(read.value) : undefined;
  const definition = (asset: { name?: string; content: Record<string, any> }) => ({ name: asset.name ?? read.value?.name ?? copy.fallbackName, layer: String(asset.content.layer ?? ""), description: String(asset.content.description ?? ""), code: String(asset.content.code ?? ""), ...(asset.content.parameters && typeof asset.content.parameters === "object" ? { parameters: asset.content.parameters as Record<string, unknown> } : {}) });
  return <div className="method-reader stack" data-method={id}>
    <ErrorNote error={read.error} />
    {mismatch ? <div className="stack"><p className="faint">{copy.unidentified}</p><button className="button secondary small" disabled={read.loading} onClick={read.reload}>{copy.retry}</button></div> : null}
    {read.error ? <div className="row wrap"><span className="faint">{version ? copy.lastLoaded : copy.unreadable}</span><button className="button secondary small" disabled={read.loading} onClick={read.reload}>{read.loading ? common.actions.retrying : copy.retry}</button></div> : null}
    {!version && read.loading ? <div className="row faint" role="status"><Spinner />{copy.reading}</div> : null}
    {version ? <>
      <div className="faint">{read.value?.active ? copy.saved : copy.retiredSaved} · {when(version.created)}</div>
      <MethodContent identity={`${id}:${version.version}`} method={definition(version.asset)} />
      <Details title={assets.lineage.versionHistory} open={history} onOpenChange={setHistory}><Versions id={id} readOnly content={(saved) => saved.asset ? <MethodContent identity={`${id}:${saved.version}`} method={definition(saved.asset)} /> : <p className="faint">{copy.noContent}</p>} /></Details>
    </> : !read.loading && !read.error && !mismatch ? <p className="faint">{copy.noVersion}</p> : null}
  </div>;
}
