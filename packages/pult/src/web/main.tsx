import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { initialLocale } from "./i18n";
import { dictionaries } from "../i18n";
import { getStrandStats, resetStrandStats } from "./strandEngine";
import "./style.css";
import "./connect/connect.css";
import "./login.css";
import "./settings/settings-sections.css";

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __pultStrand?: unknown }).__pultStrand = {
    getStrandStats,
    resetStrandStats,
  };
}

const container = document.getElementById("root");
if (!container) throw new Error("Root element #root not found");

// Язык и заголовок выставляются до первой отрисовки React по тому же правилу,
// что и в приложении, — без дублирования логики в инлайн-скрипте index.html.
const initial = initialLocale();
document.documentElement.lang = initial;
document.title = dictionaries[initial].common.appName;

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
