import { createContext } from "react";
import { type ConversationViewState, createConversationViewState } from "./model.ts";

/** The shell's view state of each conversation (its draft, reading place), shared by every place it is shown. */
export const ConversationViews = createContext<(id: string) => ConversationViewState>(() => createConversationViewState());
