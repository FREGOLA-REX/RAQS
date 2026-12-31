// Browser-only ownership of a conversation's project/model/decision setting change. Never an execution or permission state.
import { useViewState } from "./viewState.ts";

type SettingsView = { pending?: "project" | "model" | "decisions"; error?: unknown };
type ComposerView = { sending: boolean; uploading: boolean; error?: unknown };

export function useConversationSettings(id: string | undefined) {
  return useViewState<SettingsView>(`conversation-settings:${id ?? "new"}`, () => ({}));
}

/** The shell's stable view object also follows a newly assigned id and a move into the side panel. */
export function useConversationComposer(view: object) {
  return useViewState<ComposerView>(view, () => ({ sending: false, uploading: false }));
}
