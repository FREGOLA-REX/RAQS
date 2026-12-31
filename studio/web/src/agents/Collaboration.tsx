// How agents work together in the organization (platform design §40). Who gets which work is each member's role, what
// goes along is each line's handoff, and how a kind of work is done is a method (§55.2); the page shows what learned
// changes did, one sentence each, and you change it by telling the agent in a conversation. Rules a coordinator was
// given earlier as text can be restated where each belongs, as a learning study you start here. Each reporting line has a handoff,
// what the agent above hands over with the work and what comes back, which you edit here. A change is a new
// organization version in force from the next turn; work already running keeps what it started with.

import { type ComponentProps, useState } from "react";
import { request } from "../api.ts";
import { when } from "../ui/kit.tsx";
import { TextEditor } from "../ui/TextEditor.tsx";
import type { OrganizationApi, Shown } from "./Organization.tsx";
import { learning } from "../i18n/learning.ts";

const copy = learning.collaboration;

export function Collaboration({ node, org }: { node: Shown; org: OrganizationApi }) {
  // Rules set earlier are restated where each now belongs (platform design §55.2): a learning study you start, whose
  // result waits for you under Proposed changes.
  const [restating, setRestating] = useState<"idle" | "busy" | "started" | string>("idle");
  const restate = async () => {
    setRestating("busy");
    try {
      await request("POST", `/api/organization/nodes/${encodeURIComponent(node.id)}/restate`);
      setRestating("started");
    } catch (error) {
      setRestating(error instanceof Error ? error.message : String(error));
    }
  };
  // Each handoff on the line to its manager is edited in place; a draft survives leaving the page.
  const field = (name: "brief" | "returns", props: Omit<ComponentProps<typeof TextEditor>, "scope" | "busy">) => {
    const key = `${node.parent ?? "none"}/${node.id}/${name}`;
    return <TextEditor key={key} scope={`organization:${key}`} {...props} busy={org.busy} />;
  };
  // Work is handed to the agents on the roster; the built-in Agent Builder builds agents and takes none.
  const parent = node.built_in || !node.in_structure ? undefined : org.value!.nodes.find((other) => other.id === node.parent);
  const handoff = node.handoff ?? { brief: "", returns: "" };
  if (!node.hands_work && !parent?.hands_work) return null;
  return (
    <div className="stack" style={{ gap: 14 }}>
      {node.hands_work ? (
        <div className="stack" style={{ gap: 6 }}>
          <span className="inspector-label">{copy.handsOut}</span>
          {node.decisions.length ? (
            <ul className="inspector-decisions">
              {node.decisions.map((item) => (
                <li key={`${item.at}-${item.effect}`}>
                  {item.effect} <span className="faint">{copy.learned(when(item.at, true))}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="faint">{node.routes ? copy.hasRules : copy.nothingSet}</div>
          )}
          {node.routes ? (
            <div className="stack" style={{ gap: 4 }}>
              <div className="faint">{copy.moveRules}</div>
              {restating === "started" ? (
                <div className="faint">{copy.started}</div>
              ) : (
                <div>
                  <button className="button secondary small" disabled={restating === "busy"} onClick={() => void restate()}>
                    {restating === "busy" ? copy.starting : copy.restate}
                  </button>
                  {restating !== "idle" && restating !== "busy" ? <div className="faint">{restating}</div> : null}
                </div>
              )}
            </div>
          ) : null}
          <div className="faint">{copy.adjust}</div>
        </div>
      ) : null}
      {parent?.hands_work ? (
        <>
          {field("brief", {
            label: copy.handsIt(parent.name), value: handoff.brief, limit: 1000,
            empty: copy.briefEmpty,
            placeholder: copy.briefPlaceholder,
            onSave: (text) => org.setHandoff(node.id, { ...handoff, brief: text }),
          })}
          {field("returns", {
            label: copy.handsBack(parent.name), value: handoff.returns, limit: 1000,
            empty: copy.returnsEmpty,
            placeholder: copy.returnsPlaceholder,
            onSave: (text) => org.setHandoff(node.id, { ...handoff, returns: text }),
          })}
        </>
      ) : null}
    </div>
  );
}
