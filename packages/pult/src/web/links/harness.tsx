// TAS-1362: harness вида «Связи» для кадров макета и браузерной проверки.
// В прод-сборку не входит (Vite собирает только index.html).
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "../Header";
import { PanelHost, PanelProvider, usePanels } from "../panels";
import { getStrandStats } from "../strandEngine";
import { LinksView } from "./Links";
import { PultContext } from "../pultContext";
import { PultStateController } from "../state";
import { buildLinksMockState, buildLinksStressState } from "./mockData";
import type { PultStateResponse } from "../state";
import "../style.css";

function usePhone(): boolean {
  const [phone, setPhone] = useState(
    typeof window !== "undefined" ? window.innerWidth <= 700 : false,
  );
  useEffect(() => {
    const onResize = () => setPhone(window.innerWidth <= 700);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return phone;
}

function HarnessBody({
  state,
  controller,
  phone,
  open,
}: {
  state: PultStateResponse;
  controller: PultStateController;
  phone: boolean;
  open: string | null;
}) {
  const panels = usePanels();
  const compact = !phone && panels.stack.length > 0;
  const openedRef = useRef(false);

  useEffect(() => {
    if (!open || openedRef.current) return;
    openedRef.current = true;
    const timer = window.setTimeout(() => {
      const [kind, ...rest] = open.split(":");
      const id = rest.join(":");
      const selector =
        kind === "proj"
          ? `[data-link-project-row="${CSS.escape(id)}"], [data-link-project="${CSS.escape(id)}"]`
          : phone
            ? `[data-v="${CSS.escape(id)}"][data-a="open"]`
            : `[data-link-row="${CSS.escape(id)}"]`;
      const element = document.querySelector<HTMLElement>(selector);
      element?.click();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, phone]);

  return (
    <PultContext.Provider
      value={{
        state,
        controller,
        phone,
        motion: true,
        setMotion: () => {},
        openPanel: panels.openPanel,
        closePanel: panels.closePanel,
      }}
    >
      <div
        className={`scroll main links ${compact ? "compact" : ""}`}
        {...(phone && panels.stack.length > 0 ? { inert: true } : {})}
      >
        <Header
          state={state}
          view="links"
          phone={phone}
          offlineSince={null}
          onView={() => {}}
          onResources={() => {}}
          onSettings={() => {}}
        />
        <LinksView state={state} phone={phone} compact={compact} openPanel={panels.openPanel} />
      </div>
      <PanelHost />
    </PultContext.Provider>
  );
}

function readParams() {
  const params = new URLSearchParams(window.location.search);
  const frame = params.get("frame");
  const stateParam = params.get("state");
  const themeParam = params.get("theme");
  const openParam = params.get("open");
  const theme = frame === "dark-links" ? "dark" : themeParam;
  const stateKind =
    stateParam ?? (frame === "links-bad" ? "bad" : frame === "stress" ? "stress" : "day");
  let open = openParam;
  if (!open && frame === "links-open") {
    open = window.innerWidth <= 700 ? "proj:tl" : "res:firstvds-main";
  }
  const resourceCount = Number(params.get("resources")) || 40;
  const projectCount = Number(params.get("projects")) || 20;
  return { frame, stateKind, theme, open, resourceCount, projectCount };
}

function Harness() {
  const params = useMemo(readParams, []);
  const phone = usePhone();
  const state = useMemo(
    () =>
      params.stateKind === "stress"
        ? buildLinksStressState(params.resourceCount, params.projectCount)
        : buildLinksMockState(params.stateKind === "bad" ? "bad" : "day"),
    [params.projectCount, params.resourceCount, params.stateKind],
  );

  useEffect(() => {
    if (params.theme === "dark" || params.theme === "light") {
      document.documentElement.dataset.theme = params.theme;
    }
  }, [params.theme]);

  useEffect(() => {
    const host = window as unknown as {
      __pultLinksHarness?: { getStrandStats: typeof getStrandStats };
    };
    host.__pultLinksHarness = { getStrandStats };
  }, []);

  const controller = useMemo(() => {
    const ctrl = new PultStateController({
      fetchImpl: async () =>
        ({ status: 200, ok: true, json: async () => state }) as Response,
      document: null,
    });
    ctrl.replaceState(state);
    return ctrl;
  }, [state]);

  return (
    <PanelProvider phone={phone}>
      <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
        <div className="host">
          <HarnessBody
            state={state}
            controller={controller}
            phone={phone}
            open={params.open}
          />
        </div>
      </div>
    </PanelProvider>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("Root element #root not found");
createRoot(container).render(<Harness />);
