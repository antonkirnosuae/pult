import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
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
if (!container) throw new Error("Не найден корневой элемент #root");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
