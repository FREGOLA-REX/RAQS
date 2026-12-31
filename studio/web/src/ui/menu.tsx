// The product's menus on Base UI (platform design §235): Base UI owns the behavior (focus moves into the menu and back
// to its button, arrow keys, Home and End, typeahead, Escape, Tab and outside dismissal, submenus, a portal so a menu is
// never clipped by a scrolling list, and flipping upward near an edge); the classes here own the look. The caller owns
// and executes each action.

import { Menu } from "@base-ui/react/menu";
import type { ReactNode, Ref } from "react";
import { Icon } from "./icons.tsx";

type Placement = { side?: "top" | "bottom" | "left" | "right"; align?: "start" | "center" | "end" };

/** A menu opened from a button. Non-modal, as before: the page keeps scrolling and stays readable behind it. */
export function MenuButton({ trigger, triggerClass, triggerLabel, triggerTitle, triggerRef, disabled, open, onOpenChange, popupClass, placement, children }: {
  trigger: ReactNode;
  triggerClass: string;
  triggerLabel?: string;
  triggerTitle?: string;
  triggerRef?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  popupClass?: string;
  placement?: Placement;
  children: ReactNode;
}) {
  return (
    <Menu.Root modal={false} open={open} onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}>
      <Menu.Trigger ref={triggerRef} className={triggerClass} aria-label={triggerLabel} title={triggerTitle} disabled={disabled}>{trigger}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="menu-positioner" sideOffset={4} side={placement?.side ?? "bottom"} align={placement?.align ?? "end"} collisionPadding={8}>
          <Menu.Popup className={`menu${popupClass ? ` ${popupClass}` : ""}`}>{children}</Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** A row's "…" menu, as in the sidebar and a project's Contents. */
export function RowMenu({ label, title, triggerRef, children }: { label: string; title: string; triggerRef?: Ref<HTMLButtonElement>; children: ReactNode }) {
  return (
    <div className="row-menu">
      <MenuButton trigger={<Icon name="more" size={16} />} triggerClass="icon-button small nav-row-action" triggerLabel={label} triggerTitle={title} triggerRef={triggerRef}>
        {children}
      </MenuButton>
    </div>
  );
}

export function MenuItem({ icon, danger, disabled, title, keepOpen, className, onClick, children }: {
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  keepOpen?: boolean;
  className?: string;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Menu.Item className={`menu-item${danger ? " danger" : ""}${className ? ` ${className}` : ""}`} disabled={disabled} title={title} closeOnClick={!keepOpen} onClick={onClick}>
      {icon ? <Icon name={icon} size={14} /> : null}
      {children}
    </Menu.Item>
  );
}

export const MenuSeparator = () => <Menu.Separator className="menu-separator" />;

/** Items under a quiet heading. */
export function MenuSection({ label, className, children }: { label: ReactNode; className?: string; children?: ReactNode }) {
  return (
    <Menu.Group>
      <Menu.GroupLabel className={`menu-label${className ? ` ${className}` : ""}`}>{label}</Menu.GroupLabel>
      {children}
    </Menu.Group>
  );
}

/** A nested menu: opens to the side on hover, click, or the right arrow; the left arrow comes back. */
export function SubMenu({ icon, label, children }: { icon: string; label: string; children: ReactNode }) {
  return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger className="menu-item">
        <Icon name={icon} size={14} /> {label} <span className="menu-item-end"><Icon name="chevron" size={12} /></span>
      </Menu.SubmenuTrigger>
      <Menu.Portal>
        <Menu.Positioner className="menu-positioner" sideOffset={6} alignOffset={-6} collisionPadding={8}>
          <Menu.Popup className="menu">{children}</Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  );
}

/** One choice among several, the current one checked. Choosing closes the menu, as the product's menus always have
 *  (Base UI keeps radio menus open by default). */
export function MenuChoices<T extends string>({ value, options, onChange, render }: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(next: T): void;
  render?(option: { value: T; label: string }, checked: boolean): ReactNode;
}) {
  return (
    <Menu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
      {options.map((option) => (
        <Menu.RadioItem key={option.value} value={option.value} className="menu-item" closeOnClick>
          {render ? render(option, option.value === value) : option.label}
          <Menu.RadioItemIndicator className="menu-item-end"><Icon name="check" size={14} /></Menu.RadioItemIndicator>
        </Menu.RadioItem>
      ))}
    </Menu.RadioGroup>
  );
}
