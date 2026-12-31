// Page code loads at its existing route; the workspace and its unsent drafts stay mounted during recovery.
import type { ComponentType } from "react";
import { ErrorNote, useLoad } from "./kit.tsx";
import { SkeletonPage } from "./Skeleton.tsx";
import { ui } from "../i18n/ui.ts";

export function deferredView<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  return function DeferredView(props: P) {
    const result = useLoad(load, []);
    const View = result.value;
    return View ? <View {...props} /> : <div className="page">
      {result.loading ? <SkeletonPage label={ui.deferredView.opening} /> : <div className="stack">
        <p className="muted" role="alert">{ui.deferredView.failed}</p>
        <div><button className="button secondary" onClick={result.reload}>{ui.deferredView.retry}</button></div>
        <details className="more"><summary>{ui.deferredView.errorDetails}</summary><ErrorNote error={result.error} /></details>
      </div>}
    </div>;
  };
}
