// TAS-1389: второй шаг первого входа — подключение ИИ. Ключ создаётся сам
// один раз на вкладку (name — программа, access: write), переключение
// программы меняет только показанную команду. Пока шаг открыт и вкладка
// видна, раз в 5 секунд перечитываем состояние; появился ресурс или проект —
// App сам покажет обычный экран, а частый опрос снимется вместе с шагом.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CopyBlock,
  ProgramPicker,
  buildMcpCommand,
  commandHeading,
  createMcpKey,
  mcpKeyErrorMessage,
  programLabel,
  type ConnectProgram,
} from "../connect";
import { usePult } from "../pultContext";
import { useI18n } from "../i18n";
import {
  firstRunKeyStore,
  markFirstRunKeyCreated,
  needsManualCommandAfterReload,
  subscribeFirstRunKey,
  updateFirstRunKey,
  type FirstRunKeyStore,
} from "./firstRunKey";

export const FIRST_RUN_POLL_MS = 5000;

export function FirstRunAi() {
  const { controller } = usePult();
  const { locale, t } = useI18n();
  const m = t.dates;
  const c = t.connect;
  const store = firstRunKeyStore(controller);
  const [snapshot, setSnapshot] = useState<FirstRunKeyStore>(() => ({ ...store }));
  const mountedRef = useRef(true);
  const creatingRef = useRef(false);

  // Подписка на память ключа живёт у контроллера вкладки: если с экрана ушли
  // и вернулись, пока POST ещё в полёте, завершение старого запроса разбудит
  // новый экземпляр, а не только размонтированный.
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeFirstRunKey(controller, () => {
      if (mountedRef.current) setSnapshot({ ...firstRunKeyStore(controller) });
    });
    setSnapshot({ ...firstRunKeyStore(controller) });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [controller]);

  const sync = useCallback(
    (patch: Partial<FirstRunKeyStore>, epoch?: number) =>
      updateFirstRunKey(controller, patch, epoch),
    [controller],
  );

  const create = useCallback(async () => {
    if (creatingRef.current || store.status === "creating") return;
    creatingRef.current = true;
    // Сессия могла смениться, пока POST в полёте: ответ прошлой сессии не
    // должен записать её ключ/ошибку в память новой и поставить её маркер.
    const epoch = controller.getSessionEpoch();
    const program = store.program;
    sync({ status: "creating", error: null }, epoch);
    try {
      const created = await createMcpKey((input, init) => controller.request(input, init), {
        name: programLabel(program),
        access: "write",
      });
      const applied = sync(
        {
          status: "ready",
          token: created.token,
          createdName: created.name,
          error: null,
        },
        epoch,
      );
      if (!applied) return;
      markFirstRunKeyCreated();
    } catch (error) {
      sync(
        {
          status: "error",
          error: mcpKeyErrorMessage(error, m.createKeyFailed, locale),
        },
        epoch,
      );
    } finally {
      creatingRef.current = false;
    }
  }, [controller, store, sync, m, locale]);

  // Автосоздание один раз: StrictMode-двойной запуск эффекта видит статус
  // «creating» и не шлёт второй POST. Повторное открытие шага в этой же
  // вкладке застаёт статус «ready» и переиспользует ключ.
  useEffect(() => {
    if (store.status !== "idle") return;
    if (needsManualCommandAfterReload()) {
      sync({ status: "manual" });
      return;
    }
    void create();
  }, [store, create, sync]);

  const changeProgram = useCallback(
    (program: ConnectProgram) => {
      // Ключ не меняется: другая программа подставляется только в команду.
      sync({ program });
    },
    [sync],
  );

  // Частый опрос только пока открыт этот шаг и вкладка видна. После перехода
  // на обычный экран компонент размонтируется — интервал снимается.
  useEffect(() => {
    let waiting = false;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (waiting) return;
      waiting = true;
      void Promise.resolve(controller.load())
        .catch(() => false)
        .finally(() => {
          waiting = false;
        });
    }, FIRST_RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [controller]);

  const { status, program, token, error } = snapshot;

  if (status === "ready" && token) {
    return (
      <div className="connect-flow s2">
        <div className="fb">
          <h2>{m.connectAiTitle}</h2>
          <ol>
            <li>
              <b>{commandHeading(program, t)}</b>
              <ProgramPicker value={program} onChange={changeProgram} />
              <CopyBlock
                text={buildMcpCommand(program, token)}
                mono
                ariaLabel={m.copyCommandAria}
              />
              <p className="note">{c.keyOnceNote}</p>
            </li>
            <li>
              <b>{c.readyPhraseHeading}</b>
              <CopyBlock text={c.readyPhrase} ariaLabel={m.copyPhraseAria} />
            </li>
          </ol>
          <p className="wait">
            <i className="pulse" />
            {m.waitingAi}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="connect-flow s2">
      <div className="fb">
        <h2>{m.connectAiTitle}</h2>
        <ProgramPicker value={program} onChange={changeProgram} />
        {status === "manual" ? (
          <div className="bt">
            <button className="pill main" type="button" onClick={() => void create()}>
              {m.showCommand}
            </button>
          </div>
        ) : null}
        {status === "idle" || status === "creating" ? (
          <p className="note" role="status">
            {m.creatingKey}
          </p>
        ) : null}
        {status === "error" ? (
          <>
            <p className="note err" role="alert">
              {error ?? m.createKeyFailed}
            </p>
            <div className="bt">
              <button className="pill main" type="button" onClick={() => void create()}>
                {m.retry}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
