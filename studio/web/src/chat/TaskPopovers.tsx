// Conversation header Task state counts + Tasks popover (§231.8). The popover is Base UI's (§235): it moves focus in and
// back to its button, closes on Escape and on a press outside, and sits in a portal so the header never clips it.

import { Popover } from "@base-ui/react/popover";
import { useState } from "react";
import { get, type Unit } from "../api.ts";
import { taskLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { useLoad } from "../ui/kit.tsx";
import { RunningRing, TaskStatusBadge } from "./TaskCard.tsx";
import {
  estimateWorkedMs,
  formatDuration,
  sortTasks,
  statusOfTask,
  taskCountSummary,
  type TaskRecord,
} from "./taskModel.ts";
import { tasks as copy } from "../i18n/tasks.ts";
import { wave3 } from "../i18n/wave3.ts";
import "./task.css";

/** Renders non-zero Task status counts (Needs you > Blocked > Working > Paused > Done > Stopped)
 *  and the Tasks popover button in the Conversation header. */
export function ConversationTaskHeader({ conversation }: { conversation: string }) {
  const loaded = useLoad(
    get<{ units: Unit[]; plans: TaskRecord[] }>(`/api/conversations/${conversation}/work`, 3_000),
    [conversation],
  );
  const [open, setOpen] = useState(false);

  const tasks = loaded.value?.plans ?? [];
  const units = loaded.value?.units ?? [];
  if (!tasks.length) return null;

  const counts = taskCountSummary(tasks, units);
  const now = Date.now();
  const rows = sortTasks(
    tasks.map((task) => {
      const own = units.filter((u) => u.plan === task.id);
      const status = statusOfTask(task, own);
      const kept = task.steps.filter((s) => s.status !== "dropped");
      const done = kept.filter((s) => s.status === "delivered").length;
      const worked = estimateWorkedMs(task, own, now);
      return { task, status, done, total: kept.length, worked };
    }),
  );

  return (
    <div className="row" style={{ gap: 6 }}>
      <div className="header-task-counts" aria-label={copy.popover.summary}>
        {counts.map((item) => (
          <button
            key={item.bucket}
            type="button"
            className={`task-badge ${item.tone}`}
            style={{ border: 0, cursor: "pointer" }}
            onClick={() => setOpen(true)}
            title={copy.popover.countTitle(item.count, item.label)}
          >
            {item.bucket === "working" ? <RunningRing size={11} /> : null}
            <span>{copy.popover.count(item.count, item.label)}</span>
          </button>
        ))}
      </div>

      <Popover.Root open={open} onOpenChange={(next) => setOpen(next)}>
        <Popover.Trigger className={`button quiet small${open ? " pressed" : ""}`} title={copy.popover.trigger}>
          <Icon name="plan" size={14} /> {copy.popover.button(tasks.length)}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner className="popover-positioner" side="bottom" align="end" sideOffset={6} collisionPadding={12}>
          <Popover.Popup className="header-popover">
            <div className="header-popover-head">
              <Popover.Title className="header-popover-title">{copy.popover.title}</Popover.Title>
              <a
                className="link-button"
                style={{ fontSize: "0.75rem" }}
                {...taskLink({ kind: "conversation-tasks", conversation })}
                onClick={(e) => {
                  taskLink({ kind: "conversation-tasks", conversation }).onClick(e);
                  setOpen(false);
                }}
              >
                {copy.popover.openAll}
              </a>
            </div>
            {rows.map(({ task, status, done, total, worked }) => (
              <a
                key={task.id}
                className="popover-task-row"
                {...taskLink({ kind: "task", conversation, task: task.id })}
                onClick={(e) => {
                  taskLink({ kind: "task", conversation, task: task.id }).onClick(e);
                  setOpen(false);
                }}
              >
                <span className="popover-task-copy">
                  <span className="popover-task-goal">{task.goal}</span>
                  <span className="popover-task-meta">
                    {task.revision > 1 ? `${wave3.task.round(task.revision)} · ` : ""}{copy.popover.steps(done, total)}
                    {worked.ms > 0 ? ` · ${formatDuration(worked.ms)}` : ""}
                  </span>
                </span>
                <TaskStatusBadge status={status} compact />
              </a>
            ))}
          </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
