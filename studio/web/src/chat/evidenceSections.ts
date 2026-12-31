// Navigation projects the bounded directory the canonical evidence reader already returned.
import { work } from "../i18n/work.ts";

const pointerPart = (value: string) => value.replaceAll("~", "~0").replaceAll("/", "~1");
const pathLabel = (value: string) => value.startsWith("/") ? value.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")).join(" › ") : value;

export function evidenceSections(roots: readonly string[], nested: Record<string, readonly string[]> = {}, selected = "overview") {
  const options = new Map<string, string>([["overview", work.evidenceOverview]]);
  for (const root of roots) {
    const path = `/${pointerPart(root)}`;
    options.set(selected === root && root !== "overview" && root !== "all" ? root : path, root);
    for (const child of Object.hasOwn(nested, root) ? nested[root]! : []) options.set(`${path}/${pointerPart(child)}`, `${root} › ${child}`);
  }
  if (!options.has(selected)) options.set(selected, pathLabel(selected));
  return [...options].map(([value, label]) => ({ value, label }));
}
