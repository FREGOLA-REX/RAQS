import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";
import { applyAppearance } from "./ui/appearance.ts";
import { localeTag } from "./i18n/locale.ts";

// Screen readers, line breaking and the CJK font fallback read the page's language (§239).
document.documentElement.lang = localeTag;
applyAppearance();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
