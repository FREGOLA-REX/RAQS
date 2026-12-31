// A conversation before its first message (platform design §152): the Research Assistant, as the character it is
// everywhere else, what it can do, and three starting questions. Choosing one fills the composer for the user to change
// or send; it never sends and never replaces a draft already being written.
import { Icon } from "../ui/icons.tsx";
import { STARTERS } from "../ui/starters.ts";
import { WorkFigure } from "./WorkFigure.tsx";
import { conversation } from "../i18n/conversation.ts";
import "./conversation-start.css";

const copy = conversation.start;

export function ConversationStart({ agent, compact, draft, onChoose }: { agent?: string; compact: boolean; draft: string; onChoose(question: string): void }) {
  if (agent === "forge") return <div className="empty" style={{ paddingTop: compact ? 24 : 80 }}>
    <h3>{copy.forgeTitle}</h3>
    <div>{copy.forgeIntro}</div>
  </div>;
  if (compact) return <div className="empty" style={{ paddingTop: 24 }}>
    <h3>{copy.title}</h3>
    <div>{copy.intro}</div>
  </div>;
  return <section className="conversation-start" aria-labelledby="conversation-start-title">
    <span className="conversation-start-figure" aria-hidden="true"><WorkFigure identity="research-assistant" kind="agent" state="done" /></span>
    <h2 id="conversation-start-title">{copy.title}</h2>
    <p>{copy.intro}</p>
    {draft.trim() ? null : <div className="conversation-start-choices" aria-label={copy.startingQuestions}>
      {STARTERS.map((starter) => (
        <button key={starter.kind} type="button" className={`conversation-start-choice ${starter.kind}`} onClick={() => onChoose(starter.question)}>
          <span className="conversation-start-icon"><Icon name={starter.icon} size={16} /></span>
          <span className="conversation-start-copy"><span className="conversation-start-name">{starter.title}</span><span className="conversation-start-detail">{starter.detail}</span></span>
        </button>
      ))}
    </div>}
  </section>;
}
