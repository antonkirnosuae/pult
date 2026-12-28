// TAS-1389: панель «Подключить ИИ» в настройках. Одна панель поверх настроек:
// сначала программа/права и «Показать команду», затем экран команды и фразы с
// «Готово». Ключ живёт только в состоянии этой панели: закрыли — не показываем.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CopyBlock,
  KEY_ONCE_NOTE,
  ProgramPicker,
  READY_PHRASE,
  READY_PHRASE_HEADING,
  buildMcpCommand,
  commandHeading,
  createMcpKey,
  mcpKeyErrorMessage,
  programLabel,
  publicMcpKey,
  type ConnectProgram,
  type McpKey,
  type McpKeyAccess,
} from "../connect";
import { usePanelToken, usePanels } from "../panels";
import type { PultStateController } from "../state";

type CreatedState = {
  token: string;
  name: string;
  access: McpKeyAccess;
  program: ConnectProgram;
};

export function AiConnectPanel({
  controller,
  onKeyCreated,
}: {
  controller: PultStateController;
  onKeyCreated?: (key: McpKey) => void;
}) {
  const { updatePanel, closePanel } = usePanels();
  const panelToken = usePanelToken();
  const [step, setStep] = useState<"setup" | "command">("setup");
  const [program, setProgram] = useState<ConnectProgram>("claude");
  const [canWrite, setCanWrite] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedState | null>(null);
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showCommand = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    const name = programLabel(program);
    const access: McpKeyAccess = canWrite ? "write" : "read";
    try {
      const key = await createMcpKey((input, init) => controller.request(input, init), {
        name,
        access,
      });
      // Ключ уже создан на сервере: даже если панель успели закрыть, список
      // настроек должен узнать о нём (если сам список ещё жив).
      onKeyCreated?.(publicMcpKey(key));
      if (!mountedRef.current) return;
      setCreated({
        token: key.token,
        name: key.name,
        access: key.access,
        program,
      });
      setStep("command");
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(mcpKeyErrorMessage(cause, "Не удалось создать ключ. Попробуйте снова."));
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  }, [canWrite, controller, onKeyCreated, program]);

  // Заголовок/футер панели живут в PanelHost: меняем их по мере шага, до
  // отрисовки — иначе на экране команды мелькает старый «Создаём…».
  useLayoutEffect(() => {
    if (panelToken === null) return;
    if (step === "command" && created) {
      updatePanel(panelToken, {
        sub: `${created.name}, ${created.access === "write" ? "читает и меняет" : "только читает"}`,
        footer: (
          <button className="pill main wide" type="button" onClick={() => closePanel()}>
            Готово
          </button>
        ),
      });
      return;
    }
    updatePanel(panelToken, {
      sub: "",
      footer: (
        <button
          className="pill main wide"
          type="button"
          disabled={creating}
          aria-busy={creating}
          onClick={() => void showCommand()}
        >
          {creating ? "Создаём…" : error ? "Попробовать снова" : "Показать команду"}
        </button>
      ),
    });
  }, [panelToken, step, created, creating, error, showCommand, updatePanel, closePanel]);

  if (step === "command" && created) {
    return (
      <>
        <section>
          <h3>{commandHeading(created.program)}</h3>
          <CopyBlock
            text={buildMcpCommand(created.program, created.token)}
            mono
            ariaLabel="Скопировать команду"
          />
          <p className="note">{KEY_ONCE_NOTE}</p>
        </section>
        <section>
          <h3>{READY_PHRASE_HEADING}</h3>
          <CopyBlock text={READY_PHRASE} ariaLabel="Скопировать фразу" />
        </section>
      </>
    );
  }

  return (
    <section>
      <ProgramPicker value={program} onChange={setProgram} />
      <button
        className="tg"
        type="button"
        role="switch"
        aria-checked={canWrite}
        onClick={() => setCanWrite((value) => !value)}
      >
        <span>Может добавлять и менять</span>
        <i />
      </button>
      <p className="note">Удалять ИИ не может в любом случае.</p>
      {error ? (
        <p className="note err" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
