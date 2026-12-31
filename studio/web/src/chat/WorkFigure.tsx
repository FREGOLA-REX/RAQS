import { useEffect, useId, useRef, useState } from "react";
import type { FigureCue } from "./workChanges.ts";
const idleAtlas = new URL(
  "../assets/illustrations/research-companions-v2-compact.png",
  import.meta.url,
).href;
const workingAtlas = new URL(
  "../assets/illustrations/research-companions-working-v2-compact.png",
  import.meta.url,
).href;
const attentiveAtlas = new URL(
  "../assets/illustrations/research-companions-attentive-v1-compact.png",
  import.meta.url,
).href;
const finishedAtlas = new URL(
  "../assets/illustrations/research-companions-finished-v1-compact.png",
  import.meta.url,
).href;
import type { WorkKind, WorkState } from "../../../src/shared/work-view.ts";
import { figurePose, figureVariant } from "./workAppearance.ts";

/** Original generated character family; state changes its pose, while execution identity stays stable. */
export function WorkFigure({
  identity,
  kind,
  state,
  appearance,
  portrait = false,
  cue,
}: {
  identity: string;
  kind: WorkKind;
  state: WorkState;
  appearance?: number;
  portrait?: boolean;
  cue?: FigureCue;
}) {
  const variant = appearance ?? figureVariant(identity);
  const uid = useId().replaceAll(":", "");
  const neck = [426, 405, 427, 438][variant] ?? 426;
  const pose = figurePose(state, portrait);
  const source = { ready: idleAtlas, reading: workingAtlas, attentive: attentiveAtlas, finished: finishedAtlas }[pose];
  const figure = useRef<SVGSVGElement>(null);
  const played = useRef<string | undefined>(undefined);
  const [loaded, setLoaded] = useState<string>();
  const [unavailable, setUnavailable] = useState<string>();
  const art = loaded === source ? "ready" : unavailable === source ? "unavailable" : "loading";
  useEffect(() => {
    const element = figure.current, media = matchMedia("(prefers-reduced-motion: reduce)");
    if (!element || !cue || portrait || loaded !== source || document.hidden || media.matches || played.current === cue.key) return;
    played.current = cue.key;
    const frames: Record<FigureCue["kind"], Keyframe[]> = {
      enter: [{ opacity: .45, transform: "translateY(5px) scale(.985)" }, { opacity: 1, transform: "translateY(0) scale(1)" }],
      attention: [{ transform: "translateY(0)" }, { transform: "translateY(-3px)", offset: .4 }, { transform: "translateY(0)" }],
      settle: [{ opacity: .8, transform: "translateY(-2px)" }, { opacity: 1, transform: "translateY(0)" }],
      return: [{ opacity: .7 }, { opacity: 1 }],
    };
    const animation = element.animate(frames[cue.kind], { duration: cue.kind === "attention" ? 460 : 280, easing: "cubic-bezier(.2,.7,.2,1)" });
    const quiet = () => { if (document.hidden || media.matches) animation.cancel(); };
    document.addEventListener("visibilitychange", quiet);
    media.addEventListener("change", quiet);
    return () => { animation.cancel(); document.removeEventListener("visibilitychange", quiet); media.removeEventListener("change", quiet); };
  }, [cue?.key, cue?.kind, loaded, source, portrait]);
  const image = (
    <image
      className="figure-art"
      onLoad={() => setLoaded(source)}
      onError={() => setUnavailable(source)}
      href={source}
      x={-variant * 512}
      y="0"
      width="2048"
      height="768"
    />
  );
  return (
    <svg
      ref={figure}
      className={`work-figure figure-${variant} figure-${kind} figure-state-${state}${portrait ? " work-portrait" : ""}`}
      viewBox={
        portrait
          ? "70 135 380 380"
          : variant === 3
            ? "24 0 488 768"
            : "0 0 512 768"
      }
      aria-hidden="true"
      data-figure-pose={pose}
      data-figure-art={art}
      data-figure-cue={cue?.kind}
      overflow="hidden"
    >
      {art !== "ready" ? (
        <g className="figure-placeholder">
          <ellipse cx="256" cy="666" rx="118" ry="12" opacity=".09" />
          <path d="M148 618v-98a108 108 0 0 1 216 0v98q-108 36-216 0Z" opacity=".12" />
          <circle cx="256" cy="304" r="112" opacity=".14" />
          <path d="m206 473 50 36 50-36M256 509v98" fill="none" stroke="currentColor" strokeWidth="8" opacity=".12" />
        </g>
      ) : null}
      {state === "running" && !portrait ? (
        <>
          <defs>
            <clipPath id={`${uid}-body`}>
              <rect x="0" y={neck - 12} width="512" height={780 - neck} />
            </clipPath>
            <clipPath id={`${uid}-head`}>
              <rect x="0" y="0" width="512" height={neck + 8} />
            </clipPath>
          </defs>
          <g
            className="figure-work-body"
            style={{ transformOrigin: `256px ${neck}px` }}
          >
            <g clipPath={`url(#${uid}-body)`}>{image}</g>
          </g>
          <g
            className="figure-work-head"
            style={{ transformOrigin: `256px ${neck}px` }}
          >
            <g clipPath={`url(#${uid}-head)`}>{image}</g>
          </g>
        </>
      ) : (
        image
      )}
    </svg>
  );
}
