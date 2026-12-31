// Unified All-Tasks view (/tasks across conversations) and Conversation Tasks & Files view (/c/:id/tasks) (§231.8).

import { useEffect, useMemo, useState } from "react";
import { ApiError, type ConversationSummary, fetchQuery, get, type Unit } from "../api.ts";
import { navigate, navigatePath, pageLink, taskLink, taskUrl } from "../router.ts";
import { urlOf } from "../../../src/shared/pages.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, Page, Segmented, Spinner, useLoad, when } from "../ui/kit.tsx";
import { localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { wave3 } from "../i18n/wave3.ts";
import type { ConversationOutput } from "../ui/outputs.tsx";
import { Faces, useWorkspaceNames } from "./Work.tsx";
import { TaskSegments, TaskStatusBadge } from "./TaskCard.tsx";
import {
  BUCKET_ORDER,
  estimateWorkedMs,
  formatDuration,
  reviewBlockerPresentation,
  singleStudyAttachment,
  sortTasks,
  statusOfTask,
  TASK_STATUS_META,
  type TaskRecord,
  type TaskStatusVisual,
} from "./taskModel.ts";
import type { TaskStatus } from "../../../src/shared/task.ts";
import "./task.css";
import { common } from "../i18n/common.ts";
import { tasks as copy } from "../i18n/tasks.ts";

type OverviewApiItem = {
  conversation: string;
  conversationTitle?: string;
  conversation_title?: string;
  title?: string;
  task?: TaskRecord;
  plan?: TaskRecord;
  units?: Unit[];
  status?: TaskStatus;
  task_status?: TaskStatus;
  updated?: number;
};

type TaskRow = {
  conversation: string;
  conversationTitle: string;
  task: TaskRecord;
  units: Unit[];
  status: TaskStatus;
  updated: number;
};

type FilterBucket = "all" | TaskStatusVisual["bucket"];

function rowsFromOverview(items: readonly OverviewApiItem[]): TaskRow[] {
  const out: TaskRow[] = [];
  for (const item of items) {
    const task = item.task ?? item.plan ?? (item as unknown as TaskRecord);
    if (!task?.id || !Array.isArray(task.steps)) continue;
    const units = item.units ?? [];
    const status = item.task_status ?? item.status ?? statusOfTask(task, units);
    out.push({
      conversation: item.conversation,
      conversationTitle: item.conversationTitle ?? item.conversation_title ?? item.title ?? common.pages.conversation,
      task,
      units,
      status,
      updated: item.updated ?? task.ended_at ?? task.started_at ?? 0,
    });
  }
  return sortTasks(out);
}

function ConversationFilesCard({ conversation, rows }: { conversation: string; rows: readonly TaskRow[] }) {
  const [filter, setFilter] = useState<"all" | "made" | "yours">("all");
  const outputsRead = useLoad(get<{ outputs: ConversationOutput[] }>(`/api/conversations/${conversation}/outputs`, 5_000), [conversation]);
  const writtenRead = useLoad(
    get<{ files: { path: string; modified: number; submitted: boolean; plan?: string; step?: string; unit?: string }[] }>(`/api/conversations/${conversation}/files`, 10_000),
    [conversation],
  );
  const eventsRead = useLoad(
    get<{ entries?: { id: number; view?: { page: string; params: Record<string, string> }; data?: { view?: { page: string; params: Record<string, string> }; at?: number }; created?: number }[] }>(`/api/conversations/${conversation}/events?snapshot=1`, 10_000),
    [conversation],
  );
  const workspaceNameMap = useWorkspaceNames();

  const fileRows = useMemo(() => {
    const taskById = new Map(rows.map((r) => [r.task.id, r.task]));
    const unitToTask = new Map<string, { task: TaskRecord; step?: string }>();
    for (const r of rows) {
      for (const u of r.units) unitToTask.set(u.name, { task: r.task, ...(u.step ? { step: u.step } : {}) });
    }
    type Item = { key: string; name: string; fromLabel: string; fromHref?: string; version: string; at: number; href: string; mine: boolean };
    const list: Item[] = [];
    const seenPaths = new Set<string>();

    for (const output of outputsRead.value?.outputs ?? []) {
      const unitInfo = typeof output.source.unit === "string" ? unitToTask.get(output.source.unit) : undefined;
      const planId = typeof output.source.plan === "string" ? output.source.plan : unitInfo?.task.id;
      const task = planId ? taskById.get(planId) : undefined;
      const stepId = typeof output.source.step === "string" ? output.source.step : unitInfo?.step;
      const kept = task ? task.steps.filter((s) => s.status !== "dropped") : [];
      const stepIdx = stepId ? kept.findIndex((s) => s.id === stepId) : -1;
      const stepObj = stepIdx >= 0 ? kept[stepIdx] : undefined;
      const rev = stepObj?.delivery?.revision ?? stepObj?.revision ?? task?.revision;
      const fromLabel = task ? [task.goal, stepObj ? localizePlanStepTitle(stepObj) : ""].filter(Boolean).join(" › ") : output.agent ?? copy.doer.assistant;
      const fromHref = task ? taskUrl({ kind: "task", conversation, task: task.id, ...(stepId ? { step: stepId } : {}) }) : undefined;

      for (const att of output.attachments) {
        if (att.kind === "file") seenPaths.add(att.id);
      }
      const leadingStudy = singleStudyAttachment(output);
      list.push({
        key: `out:${output.id}`,
        name: leadingStudy?.title || output.title,
        fromLabel,
        ...(fromHref ? { fromHref } : {}),
        version: rev && rev > 1 ? wave3.task.round(rev) : copy.overview.files.deliverable,
        at: output.updated,
        href: leadingStudy
          ? urlOf({ page: "study", params: { id: leadingStudy.id } })
          : urlOf({ page: "artifact", params: { id: output.id } }),
        mine: false,
      });
    }

    for (const f of writtenRead.value?.files ?? []) {
      if (f.submitted || seenPaths.has(f.path)) continue;
      seenPaths.add(f.path);
      const unitInfo = f.unit ? unitToTask.get(f.unit) : undefined;
      const task = f.plan ? taskById.get(f.plan) : unitInfo?.task;
      const stepId = f.step ?? unitInfo?.step;
      const kept = task ? task.steps.filter((s) => s.status !== "dropped") : [];
      const stepObj = stepId ? kept.find((s) => s.id === stepId) : undefined;
      list.push({
        key: `file:${f.path}`,
        name: f.path.split("/").at(-1) ?? f.path,
        fromLabel: task ? [task.goal, stepObj ? localizePlanStepTitle(stepObj) : ""].filter(Boolean).join(" › ") : copy.overview.files.workingDraft,
        ...(task ? { fromHref: taskUrl({ kind: "task", conversation, task: task.id, ...(stepId ? { step: stepId } : {}) }) } : {}),
        version: copy.overview.files.working,
        at: f.modified / 1000,
        href: urlOf({ page: "note", params: { path: f.path } }),
        mine: false,
      });
    }

    for (const entry of eventsRead.value?.entries ?? []) {
      const view = entry.view ?? entry.data?.view;
      if (view?.page === "resource" && view.params?.id) {
        const resId = view.params.id;
        const ts = entry.created ?? entry.data?.at ?? 0;
        list.push({
          key: `up:${entry.id}:${resId}`,
          name: workspaceNameMap?.get(resId) ?? resId,
          fromLabel: copy.overview.files.broughtIn,
          version: copy.overview.files.source,
          at: ts ? (ts > 1e12 ? ts / 1000 : ts) : 0,
          href: urlOf({ page: "resource", params: { id: resId } }),
          mine: true,
        });
      }
    }

    return list.sort((a, b) => b.at - a.at);
  }, [outputsRead.value, writtenRead.value, eventsRead.value, workspaceNameMap, rows, conversation]);

  const madeCount = fileRows.filter((r) => !r.mine).length;
  const yoursCount = fileRows.filter((r) => r.mine).length;
  const shownRows = fileRows.filter((r) => filter === "all" || (filter === "made" ? !r.mine : r.mine));

  return (
    <section className="tasks-conv-files-card" aria-label={copy.overview.files.region}>
      <div className="tasks-conv-files-head">
        <strong style={{ fontSize: "0.90625rem" }}>{copy.overview.files.heading(fileRows.length)}</strong>
        <Segmented<"all" | "made" | "yours">
          label={copy.overview.files.filter}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: copy.overview.files.all(fileRows.length) },
            { value: "made", label: copy.overview.files.made(madeCount) },
            ...(yoursCount > 0 ? [{ value: "yours" as const, label: copy.overview.files.yours(yoursCount) }] : []),
          ]}
        />
      </div>
      {outputsRead.loading && !outputsRead.value ? (
        <div className="row faint" style={{ padding: 16 }} role="status"><Spinner /> {copy.overview.files.reading}</div>
      ) : shownRows.length === 0 ? (
        <div className="faint" style={{ padding: 16, fontSize: "0.8125rem" }}>
          {filter === "yours" ? copy.overview.files.noUploads : copy.overview.files.none}
        </div>
      ) : (
        <div className="tasks-conv-files-table" role="table" aria-label={copy.overview.files.table}>
          <div role="rowgroup" style={{ display: "contents" }}>
            <div role="row" style={{ display: "contents" }}>
              <span role="columnheader" className="tasks-conv-files-th">{copy.overview.files.file}</span>
              <span role="columnheader" className="tasks-conv-files-th">{copy.overview.files.role}</span>
              <span role="columnheader" className="tasks-conv-files-th">{copy.overview.files.at}</span>
            </div>
          </div>
          <div role="rowgroup" style={{ display: "contents" }}>
          {shownRows.map((item) => (
            <div role="row" key={item.key} style={{ display: "contents" }}>
              <span role="cell" className="tasks-conv-files-td primary">
                <a
                  className="link-button tasks-conv-files-name"
                  href={item.href}
                  onClick={(e) => {
                    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigatePath(item.href);
                  }}
                  title={item.name}
                >
                  {item.name}
                </a>
                {item.fromHref ? (
                  <a
                    className="link-button tasks-conv-files-from"
                    href={item.fromHref}
                    title={item.fromLabel}
                    onClick={(e) => {
                      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      navigatePath(item.fromHref!);
                    }}
                  >
                    {copy.overview.files.from(item.fromLabel)}
                  </a>
                ) : (
                  <span className="tasks-conv-files-from" title={item.fromLabel}>{item.fromLabel}</span>
                )}
              </span>
              <span role="cell" className="tasks-conv-files-td">
                <span className={`task-role-tag ${item.version === copy.overview.files.working ? "process" : "deliverable"}`}>{item.version}</span>
              </span>
              <span role="cell" className="tasks-conv-files-td faint" style={{ fontVariantNumeric: "tabular-nums", fontSize: "0.71875rem" }}>
                {item.at ? when(item.at, true) : "—"}
              </span>
            </div>
          ))}
          </div>
        </div>
      )}
    </section>
  );
}

export function TasksOverview({ conversation }: { conversation?: string }) {
  const [bucket, setBucket] = useState<FilterBucket>("all");
  const [query, setQuery] = useState("");
  const convs = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations", 5_000), []);
  const [rows, setRows] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    let live = true;
    const load = async () => {
      setLoading(true);
      setError(undefined);
      try {
        // 1. Prefer the single-request backend aggregate endpoint GET /api/tasks/overview (zero N+1 fan-out).
        const overviewUrl = conversation
          ? `/api/tasks/overview?conversation=${encodeURIComponent(conversation)}`
          : "/api/tasks/overview";
        try {
          const aggregate = await fetchQuery(get<{ tasks?: OverviewApiItem[]; items?: OverviewApiItem[] }>(overviewUrl, 3_000));
          const list = aggregate.tasks ?? aggregate.items;
          if (Array.isArray(list)) {
            if (live) setRows(rowsFromOverview(list));
            return;
          }
        } catch (overviewErr) {
          // Only fall back to legacy per-conversation reads while backend /api/tasks/overview is not yet deployed (404).
          if (!(overviewErr instanceof ApiError && overviewErr.status === 404)) throw overviewErr;
        }

        // 2. Fallback for older server builds without /api/tasks/overview: single /work for scoped view, or bounded batches.
        if (conversation) {
          const work = await fetchQuery(get<{ units: Unit[]; plans: TaskRecord[] }>(`/api/conversations/${conversation}/work`));
          if (!live) return;
          const title = convs.value?.conversations.find((c) => c.id === conversation)?.title ?? common.pages.conversation;
          setRows(sortTasks((work.plans ?? []).map((task) => {
            const own = (work.units ?? []).filter((u) => u.plan === task.id);
            return { conversation, conversationTitle: title, task, units: own, status: statusOfTask(task, own), updated: task.ended_at ?? task.started_at ?? Date.now() };
          })));
          return;
        }
        const targets = convs.value?.conversations ?? [];
        const collected: TaskRow[] = [];
        const BATCH = 8;
        for (let i = 0; i < targets.length; i += BATCH) {
          const slice = targets.slice(i, i + BATCH);
          await Promise.all(
            slice.map(async (entry) => {
              try {
                const work = await fetchQuery(get<{ units: Unit[]; plans: TaskRecord[] }>(`/api/conversations/${entry.id}/work`, 5_000));
                for (const task of work.plans ?? []) {
                  const own = (work.units ?? []).filter((u) => u.plan === task.id);
                  collected.push({
                    conversation: entry.id,
                    conversationTitle: entry.title,
                    task,
                    units: own,
                    status: statusOfTask(task, own),
                    updated: entry.updated,
                  });
                }
              } catch {
                // Skip unreadable conversation without blocking the rest of the overview.
              }
            }),
          );
        }
        if (live) setRows(sortTasks(collected));
      } catch (failure) {
        if (live) setError(failure);
      } finally {
        if (live) setLoading(false);
      }
    };
    if (conversation || convs.value) void load();
    return () => { live = false; };
  }, [conversation, convs.value]);

  const counts = useMemo(() => {
    const map = new Map<TaskStatusVisual["bucket"], number>();
    for (const r of rows) {
      const b = TASK_STATUS_META[r.status].bucket;
      map.set(b, (map.get(b) ?? 0) + 1);
    }
    return map;
  }, [rows]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (bucket !== "all" && TASK_STATUS_META[r.status].bucket !== bucket) return false;
      if (q && !r.task.goal.toLowerCase().includes(q) && !r.conversationTitle.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, bucket, query]);

  const convTitle = conversation ? convs.value?.conversations.find((c) => c.id === conversation)?.title : undefined;
  const now = Date.now();

  return (
    <Page
      title={conversation ? (convTitle ?? common.pages.conversation) : copy.shared.tasks}
      actions={
        conversation ? (
          <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: conversation } })}>
            <Icon name="chat" size={14} /> {copy.shared.backToConversation}
          </a>
        ) : undefined
      }
    >
      <ErrorNote error={error ?? convs.error} />
      <div className="row between wrap" style={{ gap: 10, marginBottom: 14 }}>
        <Segmented<FilterBucket>
          label={copy.overview.filterByState}
          value={bucket}
          onChange={setBucket}
          options={[
            { value: "all", label: copy.overview.all(rows.length) },
            ...BUCKET_ORDER.filter((b) => (counts.get(b.bucket) ?? 0) > 0).map((b) => ({
              value: b.bucket,
              label: copy.overview.bucket(b.label, counts.get(b.bucket) ?? 0),
            })),
          ]}
        />
        {rows.length > 3 ? (
          <input
            type="search"
            className="input"
            aria-label={copy.overview.filter}
            placeholder={copy.overview.search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 220, height: 32, fontSize: "0.8125rem" }}
          />
        ) : null}
      </div>

      {loading && !rows.length ? (
        <div className="row faint" role="status"><Spinner /> {copy.overview.reading}</div>
      ) : visible.length === 0 && !conversation ? (
        <Card>
          <Empty title={bucket === "all" ? copy.overview.noTasks : copy.overview.noneInState}>
            {bucket === "all"
              ? copy.overview.appearHere
              : copy.overview.tryAnother}
          </Empty>
        </Card>
      ) : (
        <div className={conversation ? "tasks-conv-split" : undefined}>
          <div className="tasks-overview-list">
            {visible.length === 0 ? (
              <Card>
                <Empty title={bucket === "all" ? copy.overview.noTasks : copy.overview.noneInState}>
                  {copy.overview.switchFilter}
                </Empty>
              </Card>
            ) : visible.map(({ conversation: convId, conversationTitle, task, units, status, updated }) => {
              const kept = task.steps.filter((s) => s.status !== "dropped");
              const done = kept.filter((s) => s.status === "delivered").length;
              const worked = estimateWorkedMs(task, units, now);
              return (
                <div
                  key={`${convId}:${task.id}`}
                  className="tasks-overview-row"
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("a, button")) return;
                    navigatePath(taskUrl({ kind: "task", conversation: convId, task: task.id }));
                  }}
                >
                  <div className="stack" style={{ gap: 6, flex: 1, minWidth: 0 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <a className="tasks-overview-goal-link" {...taskLink({ kind: "task", conversation: convId, task: task.id })}>
                        <strong style={{ fontSize: "0.875rem" }}>{task.goal}</strong>
                      </a>
                      <TaskStatusBadge status={status} />
                    </div>
                    <div style={{ maxWidth: 320 }}>
                      <TaskSegments steps={kept} units={units} taskStatus={status} reviewBlocker={task.review_blocker} />
                    </div>
                    {task.review_blocker ? (() => {
                      const pres = reviewBlockerPresentation(task.review_blocker, kept);
                      return (
                        <div className="task-overview-review-line" data-review-blocker-state={pres.state}>
                          <Icon name={pres.state === "pending" ? "clock" : "alert"} size={12} />
                          <span>{pres.title} · {pres.reviewerLabel}</span>
                        </div>
                      );
                    })() : task.reviewConcerns?.length ? (
                      <div className="task-overview-review-line concerns">
                        <Icon name="alert" size={12} />
                        <span>{copy.reviewBlocker.concernsTitle(task.reviewConcerns.length)}</span>
                      </div>
                    ) : null}
                    <div className="row wrap faint" style={{ gap: 10, fontSize: "0.75rem", fontVariantNumeric: "tabular-nums" }}>
                      <span>{copy.shared.deliveredOf(done, kept.length)}</span>
                      {!conversation ? (
                        <button
                          type="button"
                          className="link-button"
                          style={{ fontSize: "0.75rem" }}
                          title={copy.overview.openConversation(conversationTitle)}
                          onClick={() => navigate({ page: "conversation", params: { id: convId } })}
                        >
                          <Icon name="chat" size={11} /> {conversationTitle}
                        </button>
                      ) : null}
                      {worked.ms > 0 ? <span>· {formatDuration(worked.ms)}</span> : null}
                      {updated ? <span>· {when(updated)}</span> : null}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 10, flex: "none" }}>
                    {units.length ? <Faces units={units} owner={convId} /> : null}
                    <a className="icon-button small" aria-label={task.goal} {...taskLink({ kind: "task", conversation: convId, task: task.id })}>
                      <Icon name="chevron" size={14} />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
          {conversation ? <ConversationFilesCard conversation={conversation} rows={rows} /> : null}
        </div>
      )}
    </Page>
  );
}
