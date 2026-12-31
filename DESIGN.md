---
name: RAQS Studio
description: A refined research desk for individual researchers, small teams and trading teams.
colors:
  accent-iris: "#5b5bd6"
  accent-ocean: "#2563eb"
  accent-plum: "#8e4ec6"
  accent-graphite: "#3f3f46"
  canvas: "#fbfbfd"
  surface: "#ffffff"
  surface-2: "#f6f6f9"
  sidebar: "#f3f3f7"
  text: "#17171c"
  text-2: "#54555e"
  text-3: "#6c6e78"
  good: "#0b8a5f"
  warn: "#9a5800"
  bad: "#c9303f"
  rise-green: "#0e9f6e"
  fall-red: "#d93848"
  canvas-dark: "#121218"
  surface-dark: "#18181d"
  sidebar-dark: "#0d0d12"
  text-dark: "#ededf0"
typography:
  display:
    fontFamily: "Cal Sans, -apple-system, PingFang SC, system-ui, sans-serif"
    fontSize: "42px"
    fontWeight: 600
    lineHeight: "50px"
    letterSpacing: "-0.015em"
  headline:
    fontFamily: "Cal Sans, -apple-system, PingFang SC, system-ui, sans-serif"
    fontSize: "26px"
    fontWeight: 600
    lineHeight: "32px"
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Cal Sans, -apple-system, PingFang SC, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: "22px"
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Cal Sans, -apple-system, PingFang SC, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: "20px"
  label:
    fontFamily: "Cal Sans, -apple-system, PingFang SC, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: "16px"
  mono:
    fontFamily: "Paper Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
rounded:
  control: "8px"
  card: "12px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "40px"
components:
  button-primary:
    backgroundColor: "{colors.accent-iris}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    padding: "6px 13px"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "6px 13px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "7px 11px"
  card:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "20px"
  nav-item-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
---

# Design System: RAQS Studio

The tokens live in `studio/web/src/styles.css` (`:root`, the dark blocks and the `data-preset` rules); the values above are the Iris preset in light mode.

## Overview

**Creative North Star: "The Refined Desk"**

A calm place to do serious research for hours: neutral surfaces with a faint tint of the chosen theme, depth from hairline rings and soft layered shadows, one confident accent, and type that is precise without being cold. It sits beside Linear, Arc and Raycast in craft, and it is warmer than a terminal: a person or a small team should want to open it every day.

Motion appears only where work is actually moving. Nothing glows, nothing is frosted, nothing pretends to be busy.

**Key Characteristics:**
- Neutral canvas, white reading surfaces, a sidebar a shade darker in the theme's tint.
- One accent per theme; four presets (Iris, Ocean, Plum, Graphite), each light and dark, plus an optional accent override.
- Cal Sans 2 for every word, Paper Mono for code, identifiers and timers, tabular figures for numbers.
- Cut corners where the browser supports `corner-shape`: surfaces bevel their top-left and bottom-right corners and keep the other two square. Pills, dots and avatars stay soft squircles. Round corners where `corner-shape` is missing.
- Lucide line icons at a 1.75 stroke.

## Colors

Restrained: tinted neutrals carry the page, the accent marks action and work in progress, state colours keep their meaning.

### Primary
- **Iris** (#5b5bd6): the default accent. Primary buttons, the selected sidebar icon, focus rings, links, work in progress on the step track. Ocean (#2563eb), Plum (#8e4ec6) and Graphite (#3f3f46) are the other presets' accents; a viewer may also pick Teal or Pink.

### Neutral
Each preset tints every neutral (canvas, cards, nested panels, sidebar, bubbles, lines, hover fills, secondary text) in light and dark: the shipped neutral mixed in OKLab with the preset's hue at its own lightness; secondary text keeps 4.5:1 on canvas, card and panel (tested). A chosen accent changes only the accent.
- **Canvas** (#fbfbfd): the page behind everything; tinted per preset.
- **Surface** (#ffffff): cards, menus, popovers, the selected sidebar item.
- **Surface 2** (#f6f6f9): quiet wells, footers of cards, example tiles at rest.
- **Sidebar** (#f3f3f7): the navigation column.
- **Text** (#17171c), **Text 2** (#54555e), **Text 3** (#6c6e78): primary, secondary and quiet text. Lines are the text colour at 6.5 %, 10 % and 16 %.

### State
- **Good** (#0b8a5f): delivered, signed in, positive checks.
- **Warn** (#9a5800, amber fill #e8890c at 12 %): needs you.
- **Bad** (#c9303f): blocked, failed, delete.
- **Rise and fall** (#0e9f6e / #d93848): swapped for red-up readers in Settings.

### Named Rules
**The State Keeps Its Meaning Rule.** Delivered is green, needs-you amber and blocked red in every preset; only work in progress follows the accent.

**The No Glow Rule.** Depth comes from a hairline ring and soft shadows; colour never radiates from an edge.

## Typography

**Display and body:** Cal Sans 2 (variable, 400–700, SIL OFL 1.1), falling back to the system and PingFang SC for Chinese.
**Mono:** Paper Mono (SIL OFL 1.1).

**Character:** geometric and confident in headlines, calm in long reading, exact in numbers.

### Hierarchy
- **Display** (600, 42px, 50px): the home page question only.
- **Headline** (600, 26px, 32px, −0.02em): page titles.
- **Title** (600, 15px, 22px): card and section titles.
- **Body** (400, 14px, 20px): reading text, at most about 76 characters a line.
- **Label** (500, 12px): metadata, column headers, menu headings.

### Named Rules
**The One Family Rule.** Titles and body share Cal Sans; hierarchy comes from size and weight, never from a second display face.
**The Own Width Rule.** Chinese characters keep their own width: every negative letter-spacing except the number tiles is `calc(<value> * var(--tighten))`, and `:root:lang(zh)` sets `--tighten: 0`. Chinese headings, buttons and labels end without 。.

## Language

The UI speaks English or Simplified Chinese (Settings › Language · 语言, kept in this browser; otherwise the browser's first language). The language is fixed at page load and a change reloads the page. Every visible word comes from a catalog in `studio/web/src/i18n/` (`words({ en, zh })`, one per area); `i18n/glossary.md` fixes one Chinese word per product term and how Chinese reads (你, Chinese punctuation, a space between Chinese and Latin words or numbers). Dates and numbers use `localeTag`; compact money in Chinese counts in 万 and 亿. What agents write is content and keeps its own language.

## Layout

A 248px resizable sidebar, a centred reading column (pages up to 1080px, wide pages 1280px), and an optional assistant panel of 400px. Gaps step in 4, 8, 16, 24 and 40px. Below 860px the sidebar becomes a sheet.

## Elevation & Depth

Layered: surfaces rest on the canvas with a hairline ring and a faint two-layer shadow; menus, popovers, dialogs and hovered cards rise to a floating shadow.

### Shadow Vocabulary
- **Rest** (`0 1px 2px rgba(16,16,32,.04), 0 2px 6px -1px rgba(16,16,32,.05)`): cards and the selected sidebar item.
- **Float** (`0 0 0 1px` line, `0 6px 16px -4px rgba(16,16,32,.1), 0 18px 40px -14px rgba(16,16,32,.16)`): menus, popovers, dialogs, hovered cards. In dark mode a 1px top highlight replaces most of the shadow.

## Material
A second appearance axis beside the preset, chosen in Settings and kept in this browser; one material for the whole page. **Soft** (default): hairlines and soft shadows. **Matte**: no shadow, no highlight, no gradient; levels by tone and a 1px line. **Glass**: the surface tokens turn translucent (`--surface` 50 %, `--surface-2` 44 % of their solid values), so every surface on every page takes it; main surfaces and the sidebar blur 16–18px with saturate 170–180 % and a 1px inner highlight; the canvas carries three soft colour fields from the theme's hue, without which glass reads as grey film; floating layers use a 78 % glass with 20px blur to stay readable. **Liquid glass**: glass, plus one hero treatment on the composer and primary button (specular top arc, 1px chromatic rim). **Grain**: fractal noise over the page, 0.16 multiplied in light, 0.22 screened in dark. Themes set `--surface-solid` / `--surface-2-solid`; pages read `--surface` / `--surface-2`.

Changing any appearance choice spreads the new look from where it was chosen: a soft-edged circle (120px feather) grows over 700ms through a view transition; the page does not move; reduced motion switches at once.

## Shapes

Three tokens: `--radius-s` (controls, rows, marks), `--radius` (cards, menus, popovers), `--radius-l` (composers). Every rule that takes one also takes `corner-shape: var(--cut)`. Where `corner-shape: bevel` is supported, `--cut` is `bevel square` and the tokens are the cut's length: 6px, 10px, 14px. Elsewhere `--cut` is `round` and the tokens are radii: 8px, 12px, 18px. Chips, the step track, dots and avatars keep their own radius as soft squircles. Shape is also a viewer choice in Settings: Cut (default), Round (squircle 11 / 16 / 22 px, round 8 / 12 / 18 px without corner-shape) or Square (0).

**Concentric wrappers.** A wrapper with up to 12px between its edge and a rounded child takes the child's radius plus that padding and border, each times `--nest` (1px; 0 under Square): the menu `calc(var(--radius-s) + 5 * var(--nest))`, the Settings tiles `+ 8`, the conversation menu `+ 9`. Wider padding (cards, composers, the guide) keeps each layer's own token.

## Surfaces, hover and icons
- **Hover** styles sit inside `@media (hover: hover)`; anything revealed on hover (row menus, message actions, tab close buttons) is shown at all times under `@media (hover: none)`. Controls set `-webkit-tap-highlight-color: transparent`.
- **Rings and borders.** Depth comes from the shadow ring; a control or floating layer drawn by a `box-shadow` ring carries `border: 1px solid transparent`, its padding 1px smaller, so forced-colours mode (which drops shadows) still draws its edge. Under forced colours a chosen tile, tab or sidebar row takes a 2px `Highlight` outline, and colour swatches keep their colours.
- **Overlays** (menus, dialogs, drawers, popovers, side panels) set `overscroll-behavior: contain`.
- **Icons** draw a screen-pixel stroke (`vector-effect: non-scaling-stroke`): 1.5px beside regular text, 2px in buttons, sidebar rows and segmented controls (weight-500 labels). Outline only; an active icon takes the accent colour (Lucide has no filled set).
- **Optical alignment.** A button with a leading or trailing icon takes 2px less padding on that side; the play triangle sits 1px toward its point.

## Components

### Buttons
- **Shape:** gently curved (8px).
- **Primary:** accent fill, white label, an inner top highlight and a 1px darker ring; hover brightens 8 %.
- **Secondary:** white surface with a hairline ring; hover takes Surface 2.
- **Quiet:** text only; hover takes the line tint.

### Inputs / Fields
- **Style:** white, 1px ring at 16 %, cut corners at `--radius-s`.
- **Focus:** the ring turns to the accent with a 4px accent halo. A field inside a framed box (the composers, search) draws nothing itself: the box takes the ring and halo. Menu rows show focus by their highlight only. Buttons and links take the 2px accent outline with a 5px halo.

### Navigation
- Items are 32px tall in Text 2 with quiet icons; hover tints the row; the current item floats as a white surface with the rest shadow and an accent icon.

### Menus, popovers, tooltips, dialogs, toasts
- Base UI supplies behaviour and portals; surfaces use the float shadow and cut corners at `--radius`; items highlight with the line tint; dangerous items are red.

### Getting-started guide
- Home's list: one quiet panel, five rows, a ring for the next step and an accent check for a done one; the next step's button is the only filled one.
- The spotlight: a 2px accent ring around the real control with the page dimmed around it (the page stays clickable); the ring glides between marks and sends out one soft pulse when it lands. Its card is a floating layer (float shadow, `--radius`, cut), 320px wide, beside the control on the first side with room. Reduced motion: no glide, no pulse.

### Step track (signature)
- A thin rounded track, one segment per step: delivered green, work in progress in the accent with a soft sheen that flows toward the next step, needs-you amber. In a plan's graph, the edge into live work carries a small dot that travels along it.

## Do's and Don'ts

### Do:
- **Do** take every colour from a token; charts read tokens at runtime.
- **Do** keep motion to work that is moving, and stop it under reduced motion.
- **Do** honour Base UI's `data-instant` with no transition.

### Don't:
- **Don't** use aurora washes, frosted glass or glowing edges.
- **Don't** use a serif for titles.
- **Don't** use chevron tracks, hatch stripes, dashed flow lines or a full-colour sidebar: keep the desk calm and non-industrial, with small cut corners limited strictly to the token sizes above.
