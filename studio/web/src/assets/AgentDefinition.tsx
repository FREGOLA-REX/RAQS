// A definition is data: keep role, boundaries and instructions readable without assembling or changing an agent.
import { Markdown } from "../chat/Markdown.tsx";
import { CopyText } from "../ui/CopyText.tsx";
import { Details } from "../ui/kit.tsx";
import { modelLabel } from "../ui/names.ts";
import { CAPABILITY } from "./content.ts";
import { assets } from "../i18n/assets.ts";

const copy = assets.definition;

export function AgentDefinition({ content, name, showSummary = true }: {
  content: Record<string, any>;
  name: string;
  showSummary?: boolean;
}) {
  const owns: string[] = content.role?.owns ?? [];
  const boundaries: string[] = content.role?.notOwns ?? [];
  const capabilities: string[] = content.capabilities ?? [];
  const examples: string[] = content.samples ?? [];
  const stored = JSON.stringify(content, null, 2);
  return <div className="agent-definition stack" role="region" aria-label={copy.aria(name)}>
    {showSummary && content.card?.summary ? <p className="muted agent-definition-summary">{content.card.summary}</p> : null}
    {owns.length || boundaries.length ? (
      <div className="grid two">
        {owns.length ? <section>
          <h3 className="agent-definition-label">{copy.responsibilities}</h3>
          <ul>{owns.map((text, index) => <li key={index}>{text}</li>)}</ul>
        </section> : null}
        {boundaries.length ? <section>
          <h3 className="agent-definition-label">{copy.leaves}</h3>
          <ul>{boundaries.map((text, index) => <li key={index}>{text}</li>)}</ul>
        </section> : null}
      </div>
    ) : null}
    <dl className="facts compact">
      <dt>{copy.capabilities}</dt>
      <dd className="row wrap">
        {capabilities.length ? capabilities.map((item) => (
          <span className="badge" key={item}>{CAPABILITY[item] ?? item}</span>
        )) : copy.reasoningOnly}
      </dd>
      <dt>{copy.model}</dt>
      <dd>{content.model ? modelLabel(content.model) : copy.defaultModel}</dd>
    </dl>
    {content.instructions ? <Details title={copy.instructions}>
      <div className="agent-definition-instructions"><Markdown text={String(content.instructions)} /></div>
    </Details> : null}
    {examples.length ? <section>
      <h3 className="agent-definition-label">{copy.examples}</h3>
      <ul>{examples.map((text, index) => <li key={index}>{text}</li>)}</ul>
    </section> : null}
    {content.assets?.length ? <div className="faint">
      {copy.references(content.assets.length)}
    </div> : null}
    <details className="more agent-definition-source">
      <summary>{copy.stored}</summary>
      <div className="row">
        <span className="faint">{copy.complete}</span>
        <CopyText text={stored} label={copy.copy(name)} />
      </div>
      <pre className="code-block">{stored}</pre>
    </details>
  </div>;
}

/** A plugin's agent (platform design §209): what its package declares and how it runs here. It is not a member of the
 * organization; the Research Assistant hands it work, and it works as the Research Assistant, never beyond. */
export function PluginAgentDefinition({ content, name }: { content: Record<string, any>; name: string }) {
  const capabilities: string[] | undefined = content.capabilities;
  const tools: string[] = content.tools ?? [];
  const notRun: string[] = content.not_run_tools ?? [];
  return <div className="agent-definition stack" role="region" aria-label={copy.aria(name)}>
    <p className="faint">{copy.notMember}</p>
    <dl className="facts compact">
      <dt>{copy.capabilitiesHere}</dt>
      <dd className="row wrap">
        {!capabilities ? copy.asHandedBy : capabilities.length ? capabilities.map((item) => (
          <span className="badge" key={item}>{CAPABILITY[item] ?? item}</span>
        )) : copy.reasoningOnly}
      </dd>
      {tools.length ? <><dt>{copy.tools}</dt><dd className="row wrap">{tools.map((item) => <code className="badge" key={item}>{item}</code>)}</dd></> : null}
      {notRun.length ? <><dt>{copy.notRun}</dt><dd>{notRun.join(assets.sep.list)}</dd></> : null}
      {content.model ? <><dt>{copy.packageModel}</dt><dd>{copy.runsOnSettings(String(content.model))}</dd></> : null}
    </dl>
    {content.instructions ? <Details title={copy.instructions}>
      <div className="agent-definition-instructions"><Markdown text={String(content.instructions)} /></div>
    </Details> : null}
  </div>;
}
