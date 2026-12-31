// Pure zero-DOM DAG edge routing, unified rounded-corner orthogonal workflow connectors, graceful collector->trunk->distributor
// merge rails, port spreading, mobile stack suppression, and upstream/downstream path highlight (UX-RQ-DAG-IA-01 / UX-RQ-DAG-IA-02 / UX-W3-RAQS-V7-01).
// Shared across Main Plan (TaskDagCanvas), Sub-Plan (SubPlanDagCanvas), and Team (TeamDagCanvas) so geometry is
// consistent everywhere and directly unit-testable without a browser DOM.

export type DagBox = {
  left: number;
  top: number;
  width: number;
  height: number;
  bottom: number;
  right: number;
};

export type DagEdgeSpec = {
  from: string;
  to: string;
  cls?: string;
};

export type ComputedEdge = {
  key: string;
  from: string;
  to: string;
  d: string;
  cls: string;
  kind: "orthogonal" | "barrier-in" | "barrier-out";
  railKey?: string;
  /** Straight-line endpoints recorded for geometric crossing audits in tests. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type ComputedBarrierRail = {
  key: string;
  x1: number;
  x2: number;
  y: number;
  trunkX: number;
  yCollect: number;
  yDistribute: number;
  /** Centered vertical sync trunk connecting collector rail to distributor rail (UX-RQ-DAG-IA-02). */
  d: string;
  cls: string;
  fromIds: string[];
  toIds: string[];
  junctions: { x: number; y: number }[];
};

export type DagGeometry = {
  edges: ComputedEdge[];
  rails: ComputedBarrierRail[];
};

const r1 = (n: number): number => Math.round(n * 10) / 10;

const EDGE_CLS_PRIORITY = (classes: readonly string[]): string => {
  if (classes.some((c) => c === "flowing")) return "flowing";
  if (classes.length > 0 && classes.every((c) => c === "delivered")) return "delivered";
  if (classes.length > 0 && classes.every((c) => c === "planned")) return "planned";
  return "";
};

const spreadPortX = (box: DagBox, originLeft: number, index: number, total: number): number => {
  if (total <= 1) return box.left + box.width / 2 - originLeft;
  const start = 0.28;
  const end = 0.72;
  const ratio = start + ((end - start) * index) / (total - 1);
  return box.left + box.width * ratio - originLeft;
};

/** Detect when nodes in the same parallel layer are stacked vertically (mobile single-column layout; UX-W3-RAQS-V7-01). */
export function isLayerStackedVertically(layer: readonly string[], boxes: ReadonlyMap<string, DagBox>): boolean {
  const placed = layer
    .map((id) => boxes.get(id))
    .filter((b): b is DagBox => Boolean(b))
    .sort((a, b) => a.top - b.top);
  if (placed.length < 2) return false;
  for (let i = 0; i < placed.length - 1; i++) {
    const upper = placed[i]!;
    const lower = placed[i + 1]!;
    // Two nodes in the same logical parallel layer stacked one below the other
    if (lower.top >= upper.bottom - 2) return true;
  }
  return false;
}

/**
 * Unified modern workflow connector (GitHub Actions / Dagster / Airflow / LangGraph style; UX-RQ-DAG-IA-02):
 * vertical stem -> soft rounded corner (r=10-12px) -> horizontal segment -> soft rounded corner -> vertical drop.
 */
export function roundedOrthogonalPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  yMid?: number,
  maxRadius = 11,
): string {
  const ax1 = r1(x1);
  const ay1 = r1(y1);
  const ax2 = r1(x2);
  const ay2 = r1(y2);
  const dx = ax2 - ax1;
  const dy = ay2 - ay1;
  if (Math.abs(dx) <= 1.5 || dy <= 4) {
    return `M ${ax1} ${ay1} L ${ax2} ${ay2}`;
  }
  const mid = r1(yMid ?? (ay1 + ay2) / 2);
  const topSeg = Math.max(0, mid - ay1);
  const botSeg = Math.max(0, ay2 - mid);
  const r = r1(Math.max(2, Math.min(maxRadius, Math.abs(dx) / 2, topSeg * 0.85, botSeg * 0.85)));
  const sgn = dx > 0 ? 1 : -1;
  return (
    `M ${ax1} ${ay1} ` +
    `L ${ax1} ${r1(mid - r)} ` +
    `Q ${ax1} ${mid} ${r1(ax1 + sgn * r)} ${mid} ` +
    `L ${r1(ax2 - sgn * r)} ${mid} ` +
    `Q ${ax2} ${mid} ${ax2} ${r1(mid + r)} ` +
    `L ${ax2} ${ay2}`
  );
}

/** Rounded collector branch curving smoothly from upstream `(x, y1)` into centered `(trunkX, yCollect)` (|___ style). */
function roundedCollectorBranch(x: number, y1: number, trunkX: number, yCollect: number, maxRadius = 11): string {
  const ax = r1(x);
  const ay1 = r1(y1);
  const tx = r1(trunkX);
  const yc = r1(yCollect);
  const dx = tx - ax;
  const dy = yc - ay1;
  if (Math.abs(dx) <= 1.5 || dy <= 2) {
    return `M ${ax} ${ay1} L ${tx} ${yc}`;
  }
  const r = r1(Math.max(2, Math.min(maxRadius, Math.abs(dx) * 0.85, dy * 0.85)));
  const sgn = dx > 0 ? 1 : -1;
  return `M ${ax} ${ay1} L ${ax} ${r1(yc - r)} Q ${ax} ${yc} ${r1(ax + sgn * r)} ${yc} L ${tx} ${yc}`;
}

/** Rounded distributor branch curving smoothly from centered `(trunkX, yDistribute)` out and down into `(x, y2)` (----- style). */
function roundedDistributorBranch(trunkX: number, yDistribute: number, x: number, y2: number, maxRadius = 11): string {
  const tx = r1(trunkX);
  const yd = r1(yDistribute);
  const ax = r1(x);
  const ay2 = r1(y2);
  const dx = ax - tx;
  const dy = ay2 - yd;
  if (Math.abs(dx) <= 1.5 || dy <= 2) {
    return `M ${tx} ${yd} L ${ax} ${ay2}`;
  }
  const r = r1(Math.max(2, Math.min(maxRadius, Math.abs(dx) * 0.85, dy * 0.85)));
  const sgn = dx > 0 ? 1 : -1;
  return `M ${tx} ${yd} L ${r1(ax - sgn * r)} ${yd} Q ${ax} ${yd} ${ax} ${r1(yd + r)} L ${ax} ${ay2}`;
}

/** Compute full upstream ancestor chain + downstream descendant chain for a selected or hovered node. */
export function connectedSubgraph(
  focusId: string | undefined,
  edges: readonly { from: string; to: string }[],
): { activeNodes: Set<string>; activeEdgeKeys: Set<string>; upstream: Set<string>; downstream: Set<string> } {
  const activeNodes = new Set<string>();
  const activeEdgeKeys = new Set<string>();
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  if (!focusId) return { activeNodes, activeEdgeKeys, upstream, downstream };

  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  for (const e of edges) {
    const inc = incoming.get(e.to);
    if (inc) inc.push(e.from);
    else incoming.set(e.to, [e.from]);
    const out = outgoing.get(e.from);
    if (out) out.push(e.to);
    else outgoing.set(e.from, [e.to]);
  }

  activeNodes.add(focusId);

  const upQueue = [focusId];
  while (upQueue.length) {
    const cur = upQueue.shift()!;
    for (const prev of incoming.get(cur) ?? []) {
      activeEdgeKeys.add(`${prev}>${cur}`);
      if (!upstream.has(prev)) {
        upstream.add(prev);
        activeNodes.add(prev);
        upQueue.push(prev);
      }
    }
  }

  const downQueue = [focusId];
  while (downQueue.length) {
    const cur = downQueue.shift()!;
    for (const next of outgoing.get(cur) ?? []) {
      activeEdgeKeys.add(`${cur}>${next}`);
      if (!downstream.has(next)) {
        downstream.add(next);
        activeNodes.add(next);
        downQueue.push(next);
      }
    }
  }

  return { activeNodes, activeEdgeKeys, upstream, downstream };
}

/**
 * Compute unified layered DAG SVG geometry (UX-RQ-DAG-IA-01 / UX-RQ-DAG-IA-02 / UX-W3-RAQS-V7-01):
 * 1. Suppresses SVG edges & rails completely when any parallel layer stacks vertically (mobile <=440px column mode)
 *    so SVG stems never pierce stacked card text or stage headers.
 * 2. Adjacent layer pairs with >=2 upstream and >=2 downstream cross-connected nodes route through a graceful
 *    rounded collector rail (|___|) -> short centered vertical trunk (|) -> rounded distributor rail (-----) -> vertical drops,
 *    eliminating diagonal X-crossings and bulky junction dots.
 * 3. All remaining edges (2->1, 1->2, 1->1, skip-layer) use the EXACT SAME soft rounded-corner orthogonal polyline language
 *    (r = 10-12px) with port spreading across [28%..72%] of card width ordered by partner X coordinate.
 */
export function computeDagGeometry(
  layers: readonly (readonly string[])[],
  edgeSpecs: readonly DagEdgeSpec[],
  boxes: ReadonlyMap<string, DagBox>,
  origin: { left: number; top: number },
): DagGeometry {
  // UX-W3-RAQS-V7-01: In vertically stacked single-column mobile mode, suppress cross-card SVG stems completely.
  if (layers.some((layer) => isLayerStackedVertically(layer, boxes))) {
    return { edges: [], rails: [] };
  }

  const edges: ComputedEdge[] = [];
  const rails: ComputedBarrierRail[] = [];
  const handled = new Set<string>();

  // 1. Detect adjacent-layer many-to-many components (>=2 upstream -> >=2 downstream with cross-connections).
  for (let depth = 0; depth < layers.length - 1; depth++) {
    const upSet = new Set(layers[depth]!);
    const downSet = new Set(layers[depth + 1]!);
    const pairEdges = edgeSpecs.filter((e) => upSet.has(e.from) && downSet.has(e.to) && boxes.has(e.from) && boxes.has(e.to));
    if (pairEdges.length < 4) continue;

    const upAdj = new Map<string, Set<string>>();
    const downAdj = new Map<string, Set<string>>();
    for (const e of pairEdges) {
      if (!upAdj.has(e.from)) upAdj.set(e.from, new Set());
      upAdj.get(e.from)!.add(e.to);
      if (!downAdj.has(e.to)) downAdj.set(e.to, new Set());
      downAdj.get(e.to)!.add(e.from);
    }

    const visitedUp = new Set<string>();
    let compIdx = 0;
    for (const startUp of upAdj.keys()) {
      if (visitedUp.has(startUp)) continue;
      const compUp = new Set<string>();
      const compDown = new Set<string>();
      const queue: { side: "up" | "down"; id: string }[] = [{ side: "up", id: startUp }];
      visitedUp.add(startUp);
      compUp.add(startUp);
      while (queue.length) {
        const cur = queue.shift()!;
        if (cur.side === "up") {
          for (const d of upAdj.get(cur.id) ?? []) {
            if (!compDown.has(d)) {
              compDown.add(d);
              queue.push({ side: "down", id: d });
            }
          }
        } else {
          for (const u of downAdj.get(cur.id) ?? []) {
            if (!visitedUp.has(u)) {
              visitedUp.add(u);
              compUp.add(u);
              queue.push({ side: "up", id: u });
            }
          }
        }
      }

      if (compUp.size < 2 || compDown.size < 2) continue;

      const compEdges = pairEdges.filter((e) => compUp.has(e.from) && compDown.has(e.to));
      const completeBipartite = compEdges.length === compUp.size * compDown.size;

      let hasCrossing = false;
      if (!completeBipartite) {
        const centerX = (id: string) => {
          const b = boxes.get(id)!;
          return b.left + b.width / 2;
        };
        for (let i = 0; i < compEdges.length && !hasCrossing; i++) {
          for (let j = i + 1; j < compEdges.length; j++) {
            const e1 = compEdges[i]!;
            const e2 = compEdges[j]!;
            if (e1.from === e2.from || e1.to === e2.to) continue;
            const dxFrom = centerX(e1.from) - centerX(e2.from);
            const dxTo = centerX(e1.to) - centerX(e2.to);
            if (dxFrom * dxTo < 0) {
              hasCrossing = true;
              break;
            }
          }
        }
      }
      if (!completeBipartite && !hasCrossing) continue;

      const fromIds = [...compUp].sort((a, b) => boxes.get(a)!.left - boxes.get(b)!.left);
      const toIds = [...compDown].sort((a, b) => boxes.get(a)!.left - boxes.get(b)!.left);

      const bottomMax = Math.max(...fromIds.map((id) => boxes.get(id)!.bottom - origin.top));
      const topMin = Math.min(...toIds.map((id) => boxes.get(id)!.top - origin.top));
      if (topMin <= bottomMax + 12) continue;

      const fromXs = fromIds.map((id) => r1(boxes.get(id)!.left + boxes.get(id)!.width / 2 - origin.left));
      const toXs = toIds.map((id) => r1(boxes.get(id)!.left + boxes.get(id)!.width / 2 - origin.left));
      const allXs = [...fromXs, ...toXs].sort((a, b) => a - b);
      const minX = allXs[0]!;
      const maxX = allXs[allXs.length - 1]!;
      // Guard against degenerate zero-width horizontal span (stacked layout)
      if (maxX - minX < 8) continue;

      const trunkX = r1((minX + maxX) / 2);
      const gap = topMin - bottomMax;
      const yMid = r1((bottomMax + topMin) / 2);
      // Graceful collector -> short centered trunk -> distributor proportions (UX-RQ-DAG-IA-02)
      const trunkHalf = r1(Math.min(9, Math.max(4, gap * 0.12)));
      const yCollect = r1(yMid - trunkHalf);
      const yDistribute = r1(yMid + trunkHalf);
      const railKey = `rail:${depth}:${compIdx++}`;
      const railCls = EDGE_CLS_PRIORITY(compEdges.map((e) => e.cls ?? ""));

      for (let i = 0; i < fromIds.length; i++) {
        const u = fromIds[i]!;
        const x = fromXs[i]!;
        const a = boxes.get(u)!;
        const y1 = r1(a.bottom - origin.top);
        const uCls = EDGE_CLS_PRIORITY(compEdges.filter((e) => e.from === u).map((e) => e.cls ?? ""));
        edges.push({
          key: `${railKey}:in:${u}`,
          from: u,
          to: railKey,
          d: roundedCollectorBranch(x, y1, trunkX, yCollect, 11),
          cls: uCls,
          kind: "barrier-in",
          railKey,
          x1: x,
          y1,
          x2: trunkX,
          y2: yCollect,
        });
      }

      for (let i = 0; i < toIds.length; i++) {
        const v = toIds[i]!;
        const x = toXs[i]!;
        const b = boxes.get(v)!;
        const y2 = r1(b.top - origin.top - 3);
        const vCls = EDGE_CLS_PRIORITY(compEdges.filter((e) => e.to === v).map((e) => e.cls ?? ""));
        edges.push({
          key: `${railKey}:out:${v}`,
          from: railKey,
          to: v,
          d: roundedDistributorBranch(trunkX, yDistribute, x, y2, 11),
          cls: vCls,
          kind: "barrier-out",
          railKey,
          x1: trunkX,
          y1: yDistribute,
          x2: x,
          y2,
        });
      }

      rails.push({
        key: railKey,
        x1: minX,
        x2: maxX,
        y: yMid,
        trunkX,
        yCollect,
        yDistribute,
        d: `M ${trunkX} ${yCollect} L ${trunkX} ${yDistribute}`,
        cls: railCls,
        fromIds,
        toIds,
        junctions: [],
      });

      for (const e of compEdges) handled.add(`${e.from}>${e.to}`);
    }
  }

  // 2. Route all remaining edges (2->1, 1->2, 1->1) in the EXACT SAME unified rounded-corner orthogonal polyline language!
  const remaining = edgeSpecs.filter((e) => !handled.has(`${e.from}>${e.to}`) && boxes.has(e.from) && boxes.has(e.to));

  const outByFrom = new Map<string, DagEdgeSpec[]>();
  const inByTo = new Map<string, DagEdgeSpec[]>();
  for (const e of remaining) {
    const out = outByFrom.get(e.from);
    if (out) out.push(e);
    else outByFrom.set(e.from, [e]);
    const inc = inByTo.get(e.to);
    if (inc) inc.push(e);
    else inByTo.set(e.to, [e]);
  }

  const centerX = (id: string) => {
    const b = boxes.get(id)!;
    return b.left + b.width / 2;
  };
  for (const list of outByFrom.values()) list.sort((a, b) => centerX(a.to) - centerX(b.to));
  for (const list of inByTo.values()) list.sort((a, b) => centerX(a.from) - centerX(b.from));

  for (const e of remaining) {
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    const outList = outByFrom.get(e.from)!;
    const inList = inByTo.get(e.to)!;
    const outIdx = outList.indexOf(e);
    const inIdx = inList.indexOf(e);

    const x1 = r1(spreadPortX(a, origin.left, outIdx, outList.length));
    const y1 = r1(a.bottom - origin.top);
    const x2 = r1(spreadPortX(b, origin.left, inIdx, inList.length));
    const y2 = r1(b.top - origin.top - 3);
    const yMid = r1((y1 + y2) / 2);

    edges.push({
      key: `${e.from}>${e.to}`,
      from: e.from,
      to: e.to,
      d: roundedOrthogonalPath(x1, y1, x2, y2, yMid, 11),
      cls: e.cls ?? "",
      kind: "orthogonal",
      x1,
      y1,
      x2,
      y2,
    });
  }

  return { edges, rails };
}

/** Count proper interior segment intersections across computed edges (used by tests to assert 0 diagonal crossings). */
export function countEdgeCrossings(edges: readonly ComputedEdge[]): number {
  const ccw = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (cy - ay) * (bx - ax) - (by - ay) * (cx - ax);
  const strictlyIntersects = (e1: ComputedEdge, e2: ComputedEdge): boolean => {
    if (e1.from === e2.from || e1.to === e2.to || e1.from === e2.to || e1.to === e2.from) return false;
    // Barrier collector/distributor stems meet cleanly at trunkX without crossing each other
    if (e1.railKey && e1.railKey === e2.railKey) return false;
    const d1 = ccw(e1.x1, e1.y1, e1.x2, e1.y2, e2.x1, e2.y1);
    const d2 = ccw(e1.x1, e1.y1, e1.x2, e1.y2, e2.x2, e2.y2);
    const d3 = ccw(e2.x1, e2.y1, e2.x2, e2.y2, e1.x1, e1.y1);
    const d4 = ccw(e2.x1, e2.y1, e2.x2, e2.y2, e1.x2, e1.y2);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  };
  let count = 0;
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      if (strictlyIntersects(edges[i]!, edges[j]!)) count++;
    }
  }
  return count;
}
