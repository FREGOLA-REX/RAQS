// Dragging a project's item onto one of its folders, in its page's Contents or in the sidebar, either to the other
// (§194.6). The item carries its own chip under the pointer; a folder it can go to lights up and says "Move here", the
// one it is already in says "Already here", and the project root is a target of its own while something is dragged.
import { type DragEvent, type ReactNode, useSyncExternalStore } from "react";
import { failed } from "./changes.ts";
import { moveTo, type Placed } from "../pages/projectOps.ts";
import { ui } from "../i18n/ui.ts";

export type Dragged = Placed & { project: string; folder: string | null };
/** Where a drop lands: a folder's path, or the project root. */
export type DropAt = string | null;

let dragged: Dragged | undefined;
let over: { at: DropAt; zone: string } | undefined;
let starting: number | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const useDragged = () => useSyncExternalStore(subscribe, () => dragged);
const useOver = () => useSyncExternalStore(subscribe, () => over);

/** Which state a target is in while something is dragged over it: a code value, compared by callers. Show it with
 * `dropText`, in the page's language. */
export function dropLabel(item: Pick<Dragged, "folder">, at: DropAt): "Move here" | "Already here" {
  return item.folder === at ? "Already here" : "Move here";
}

/** What a target says while something is dragged over it, in the page's language. */
export const dropText = (label: ReturnType<typeof dropLabel>) => (label === "Already here" ? ui.drop.alreadyHere : ui.drop.moveHere);

/** The chip under the pointer: the item's title, drawn once per drag and removed when it ends. */
function chip(title: string) {
  const element = document.createElement("div");
  element.className = "drag-chip";
  element.textContent = title;
  document.body.append(element);
  window.setTimeout(() => element.remove(), 0);
  return element;
}

/** A row that can be dragged to another folder. */
export function draggable(item: Dragged) {
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.title);
      event.dataTransfer.setDragImage(chip(item.title), 14, 14);
      // Chrome ends a drag at once if the page changes under the pointer during dragstart, so what a drag shows on the
      // page (the targets, the faded row) comes in the next task.
      starting = window.setTimeout(() => { dragged = item; emit(); }, 0);
    },
    onDragEnd: () => { window.clearTimeout(starting); dragged = undefined; over = undefined; emit(); },
  };
}

/** A folder (or the project root) an item of `project` can be dropped on; `zone` tells the Contents from the sidebar,
 * so only the target under the pointer lights up. */
export function useDropTarget(project: string, at: DropAt, zone: string) {
  const item = useDragged();
  const hovered = useOver();
  const mine = item?.project === project;
  const lit = mine && hovered?.at === at && hovered.zone === zone;
  return {
    label: lit && item ? dropLabel(item, at) : undefined,
    props: {
      onDragOver: (event: DragEvent) => {
        if (!mine) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = item.folder === at ? "none" : "move";
        if (over?.at !== at || over.zone !== zone) { over = { at, zone }; emit(); }
      },
      onDragLeave: (event: DragEvent) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        if (over?.at === at && over.zone === zone) { over = undefined; emit(); }
      },
      onDrop: (event: DragEvent) => {
        if (!mine || !item) return;
        event.preventDefault();
        event.stopPropagation();
        dragged = undefined;
        over = undefined;
        emit();
        if (item.folder !== at) void moveTo(project, item, item.folder, at).catch((failure) => failed(ui.memberMenu.couldNotMove, failure));
      },
      "data-over": lit ? (item!.folder === at ? "same" : "move") : undefined,
    },
  };
}

/** A moved row remounts in its new folder, so keyboard focus follows it there instead of falling to the page. It takes
 * focus only if nothing else has, and gives up if the row never shows (a closed folder). */
export function followRow(from: HTMLElement | null, member: Pick<Placed, "kind" | "ref">) {
  const surface = from?.closest<HTMLElement>(".nav-project, .project-contents");
  if (!surface) return;
  const key = `${member.kind}:${member.ref}`;
  const find = () => Array.from(surface.querySelectorAll<HTMLElement>("[data-member]")).find((row) => row.dataset.member === key);
  const before = find();
  const observer = new MutationObserver(() => {
    const row = find();
    if (!row || row === before) return;
    observer.disconnect();
    window.clearTimeout(timer);
    if (document.activeElement === document.body || document.activeElement === from) row.querySelector("a")?.focus();
  });
  const timer = window.setTimeout(() => observer.disconnect(), 5000);
  observer.observe(surface, { childList: true, subtree: true });
}

type Target = ReturnType<typeof useDropTarget>;
/** `useDropTarget` for a target drawn inside a list (a folder of a tree). */
export function DropTarget({ project, at, zone, children }: { project: string; at: DropAt; zone: string; children(props: Target["props"], label: Target["label"]): ReactNode }) {
  const target = useDropTarget(project, at, zone);
  return children(target.props, target.label);
}
