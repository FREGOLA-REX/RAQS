import { moduleReader } from "./modules.ts";

export const reportModule = moduleReader("Report", () => import("../pages/Report.tsx"));
export const agentPagesModule = moduleReader("AgentPages", () => import("../agents/AgentPages.tsx"));
export const projectsModule = moduleReader("Projects", () => import("../pages/Projects.tsx"));
export const libraryModule = moduleReader("Library", () => import("../pages/Library.tsx"));
export const factorsModule = moduleReader("Factors", () => import("../pages/Factors.tsx"));
export const noteModule = moduleReader("Note", () => import("../pages/Note.tsx"));
export const settingsModule = moduleReader("Settings", () => import("../pages/Settings.tsx"));
export const strategyModule = moduleReader("Strategy", () => import("../strategies/Strategy.tsx"));
export const artifactsModule = moduleReader("Artifacts", () => import("../pages/Artifacts.tsx"));
export const documentsModule = moduleReader("Documents", () => import("../pages/Documents.tsx"));
export const schedulesModule = moduleReader("Schedules", () => import("../pages/Schedules.tsx"));
export const marketModule = moduleReader("Market", () => import("../market/Market.tsx"));
export const conversationModule = moduleReader("Conversation", () => import("../chat/Conversation.tsx"));
export const taskPageModule = moduleReader("TaskPage", () => import("../chat/TaskPage.tsx"));
export const tasksOverviewModule = moduleReader("TasksOverview", () => import("../chat/TasksOverview.tsx"));
