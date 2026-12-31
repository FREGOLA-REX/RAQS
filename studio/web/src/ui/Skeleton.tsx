// Placeholders in the shape of what is loading (platform design §163): the page holds its layout while it reads, then
// the content fades in where the placeholder stood. One status per placeholder carries the words a screen reader hears.
import type { CSSProperties, ReactNode } from "react";
import "./skeleton.css";

const Bone = ({ w = "100%", h = 12, r, style }: { w?: number | string; h?: number; r?: number; style?: CSSProperties }) => (
  <span className="bone" style={{ width: w, height: h, ...(r !== undefined ? { borderRadius: r } : {}), ...style }} />
);

function Frame({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return <div className={`skeleton${className ? ` ${className}` : ""}`} role="status">
    <span className="sr-only">{label}</span>
    <div aria-hidden="true">{children}</div>
  </div>;
}

/** A list of objects: a tile and two lines each. */
export function SkeletonRows({ label, count = 4 }: { label: string; count?: number }) {
  return <Frame label={label} className="skeleton-rows">
    {Array.from({ length: count }, (_, index) => (
      <div key={index} className="skeleton-row">
        <Bone w={34} h={34} r={10} />
        <span className="skeleton-lines"><Bone w={`${58 - (index % 3) * 9}%`} h={13} /><Bone w={`${34 + (index % 2) * 12}%`} h={10} /></span>
      </div>
    ))}
  </Frame>;
}

/** Cards in a grid or a column: a title and two lines each. */
export function SkeletonCards({ label, count = 3, grid = false }: { label: string; count?: number; grid?: boolean }) {
  return <Frame label={label} className={grid ? "skeleton-cards grid" : "skeleton-cards"}>
    {Array.from({ length: count }, (_, index) => (
      <div key={index} className="skeleton-card">
        <span className="skeleton-card-head"><Bone w={40} h={40} r={12} /><span className="skeleton-lines"><Bone w={`${52 - (index % 3) * 8}%`} h={16} /><Bone w="28%" h={10} /></span></span>
        <Bone h={62} r={12} />
        <span className="skeleton-metrics">{Array.from({ length: 5 }, (_, metric) => <span key={metric} className="skeleton-lines"><Bone w="70%" h={10} /><Bone w="52%" h={16} /></span>)}</span>
      </div>
    ))}
  </Frame>;
}

/** A chart with the table under it, as a strategy's record reads. */
export function SkeletonChart({ label, height = 300, rows = 3 }: { label: string; height?: number; rows?: number }) {
  return <Frame label={label} className="skeleton-chart">
    <Bone h={height} r={12} />
    {Array.from({ length: rows }, (_, index) => <span key={index} className="skeleton-table-row"><Bone w="30%" h={12} /><Bone w="12%" h={12} /><Bone w="12%" h={12} /><Bone w="10%" h={12} /><Bone w="10%" h={12} /></span>)}
  </Frame>;
}

/** A research report: its conclusion, the figures beside the curve, then paragraphs. */
export function SkeletonReport({ label }: { label: string }) {
  return <Frame label={label} className="skeleton-report">
    <Bone w="22%" h={18} />
    <span className="skeleton-lines"><Bone w="92%" h={13} /><Bone w="86%" h={13} /><Bone w="60%" h={13} /></span>
    <div className="skeleton-hero">
      <span className="skeleton-metrics">{Array.from({ length: 3 }, (_, index) => <span key={index} className="skeleton-lines"><Bone w="64%" h={28} /><Bone w="48%" h={10} /></span>)}</span>
      <Bone h={70} r={10} />
    </div>
    <Bone w="18%" h={18} />
    <span className="skeleton-lines">{Array.from({ length: 5 }, (_, index) => <Bone key={index} w={`${96 - (index % 3) * 14}%`} h={12} />)}</span>
  </Frame>;
}

/** A conversation: the user's words on the right, an answer on the left. */
export function SkeletonConversation({ label }: { label: string }) {
  return <Frame label={label} className="skeleton-conversation">
    <span className="skeleton-question"><Bone w="100%" h={44} r={14} /></span>
    <span className="skeleton-lines"><Bone w="38%" h={20} r={10} /><Bone w="94%" h={13} /><Bone w="88%" h={13} /><Bone w="72%" h={13} /></span>
  </Frame>;
}

/** A strategy card's figures while its record is read: the ribbon and the five figures. Silent unless labelled, so a
 * list of cards announces its reading once. */
export function SkeletonFigures({ label }: { label?: string }) {
  const shapes = <>
    <Bone h={84} r={12} />
    <Bone w="34%" h={10} />
    <span className="skeleton-metrics">{Array.from({ length: 5 }, (_, metric) => <span key={metric} className="skeleton-lines"><Bone w="70%" h={10} /><Bone w="52%" h={18} /></span>)}</span>
  </>;
  return label ? <Frame label={label} className="skeleton-figures">{shapes}</Frame> : <div className="skeleton skeleton-figures" aria-hidden="true"><div>{shapes}</div></div>;
}

/** A page whose code is still arriving: its header and the first block, before the page knows its own shape. */
export function SkeletonPage({ label }: { label: string }) {
  return <Frame label={label} className="skeleton-page">
    <Bone w={280} h={30} r={8} />
    <Bone w="46%" h={12} />
    <Bone h={220} r={16} style={{ marginTop: 10 }} />
  </Frame>;
}
