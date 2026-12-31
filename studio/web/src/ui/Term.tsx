// A measure's name that explains itself (platform design §128): pointing at it, focusing it or clicking it shows its
// definition, and a screen reader hears the definition with the name. Hover alone is never the only way in.
// Base UI's tooltip (§235) opens it on hover and focus, places it beside the name in a portal (so a table's scrolling
// never clips it), follows the name while the page scrolls, and flips it near an edge; a click pins it open for touch.
import { Tooltip } from "@base-ui/react/tooltip";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { TERMS, type TermName } from "./terms.ts";
import "./term.css";

export function Term({ name, children }: { name: TermName; children: ReactNode }) {
  const label = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(false);
  const [pinned, setPinned] = useState(false);

  // A pinned definition closes on a press elsewhere, as a menu would.
  useEffect(() => {
    if (!pinned) return;
    const away = (event: PointerEvent) => { if (!(event.target instanceof Node && label.current?.contains(event.target))) setPinned(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [pinned]);

  return (
    <Tooltip.Root
      open={shown || pinned}
      onOpenChange={(open, details) => {
        setShown(open);
        if (!open && details.reason === "escape-key") setPinned(false);
      }}
    >
      <Tooltip.Trigger
        ref={label}
        className="term-name"
        delay={150}
        onClick={(event) => { event.stopPropagation(); setPinned((value) => !value); }}
        onBlur={() => setPinned(false)}
      >
        {children}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner className="term-positioner" side="bottom" align="start" sideOffset={6} collisionPadding={8}>
          <Tooltip.Popup className="term-definition">{TERMS[name]}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
