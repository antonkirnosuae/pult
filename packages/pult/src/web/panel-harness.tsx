// TAS-1352: тестовая страница для браузерного теста Panel. В прод-сборку
// не входит (Vite собирает только index.html).
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PanelHost, PanelProvider, usePanels } from "./panels";
import "./style.css";

function HarnessBody() {
  const { openPanel } = usePanels();
  const openFirst = (name: string) => {
    openPanel({
      title: "Ресурс",
      sub: name,
      content: (
        <button
          id="nested"
          type="button"
          className="pill"
          onClick={() =>
            openPanel({
              title: "Правка",
              content: <p>Вторая панель поверх первой</p>,
            })
          }
        >
          Открыть правку
        </button>
      ),
    });
  };
  return (
    <div className="scroll main time" style={{ padding: 40 }}>
      <button id="row-1" type="button" className="pill" onClick={() => openFirst("firstvds-main")}>
        firstvds-main
      </button>
      <button id="row-2" type="button" className="pill" onClick={() => openFirst("ci-runners")}>
        ci-runners
      </button>
      <PanelHost />
    </div>
  );
}

function Harness() {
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
          <HarnessBody />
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
