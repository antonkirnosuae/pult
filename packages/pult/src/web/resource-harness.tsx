// TAS-1355: страница для снимков/браузерной проверки содержимого панели
// ресурса. В прод-сборку не входит (Vite собирает только index.html).
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./Header";
import { PanelHost, PanelProvider, usePanels } from "./panels";
import { PultStateController } from "./state";
import { openResourcePanel, openResourceEditPanel } from "./resource";
import { resourceFixtureState, type ResourceFixtureKind } from "./resource/fixture";
import "./style.css";

function HarnessBody({ kind }: { kind: ResourceFixtureKind }) {
  const state = useMemo(() => resourceFixtureState(kind), [kind]);
  const [controller] = useState(() => {
    const ctrl = new PultStateController({
      fetchImpl: async () =>
        ({
          status: 200,
          ok: true,
          json: async () => state,
        }) as Response,
      document: null,
    });
    ctrl.replaceState(state);
    return ctrl;
  });
  const { openPanel, closePanel } = usePanels();
  const phone = typeof window !== "undefined" && window.innerWidth <= 700;

  useEffect(() => {
    const env = { controller, phone, openPanel, closePanel, initialState: state };
    const resource = state.resources[0]!;
    openResourcePanel(env, resource.id);
    if (kind !== "edit") return;
    const timer = setTimeout(() => openResourceEditPanel(env, resource.id), 30);
    return () => clearTimeout(timer);
  }, [closePanel, controller, kind, openPanel, phone, state]);

  return (
    <>
      <div className={`scroll main time ${phone ? "" : "compact"}`}>
        <Header
          state={state}
          view="time"
          phone={phone}
          offlineSince={null}
          onView={() => {}}
          onResources={() => {}}
          onSettings={() => {}}
        />
        <div className="view-slot" />
      </div>
      <PanelHost />
    </>
  );
}

function Harness() {
  const params = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
  const kindParam = params.get("case") ?? params.get("kind") ?? "server";
  const kind: ResourceFixtureKind =
    kindParam === "old-server" ||
    kindParam === "bad-server" ||
    kindParam === "edit" ||
    kindParam === "empty-fields"
      ? kindParam
      : "server";
  const [phone, setPhone] = useState(
    typeof window !== "undefined" ? window.innerWidth <= 700 : false,
  );
  useEffect(() => {
    const onResize = () => setPhone(window.innerWidth <= 700);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return (
    <PanelProvider phone={phone}>
      <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
        <div className="host">
          <HarnessBody kind={kind} />
        </div>
      </div>
    </PanelProvider>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("Не найден #root");
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
