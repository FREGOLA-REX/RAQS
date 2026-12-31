// One loading boundary for the two existing Agent routes and their shared capability workbench.
import { Agents } from "../pages/Agents.tsx";
import { AgentWorkbench } from "./Workbench.tsx";

export function AgentPages({ id, tab, skill, onConversations }: { id?: string; tab?: string; skill?: string; onConversations(): void }) {
  return id ? <AgentWorkbench id={id} onConversations={onConversations} /> : <Agents tab={tab} skill={skill} onConversations={onConversations} />;
}
