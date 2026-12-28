// TAS-1396: панель «Пригласить». Ссылка создаётся один раз и живёт только в
// состоянии этой панели: закрыли/«Готово» — ссылки больше нигде нет.
// Поле «Кому» уходит в POST /api/invites как label; текст под ссылкой
// подставляет имя оттуда же.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CopyBlock } from "../connect";
import { usePanelToken, usePanels } from "../panels";
import type { PultStateController } from "../state";
import { payloadReason } from "./errorReason";

export type InvitationRow = {
  id: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  usedBySub: string | null;
  usedByName: string | null;
  usedAt: string | null;
  revokedAt: string | null;
};

const LABEL_MAX_LENGTH = 60;

export function inviteNoteText(rawName: string): string {
  const name = rawName.trim();
  if (!name) return "Человек получит свой пустой Пульт и не увидит ваш.";
  return `Для одного человека, действует 7 дней. ${name} получит свой пустой Пульт и не увидит ваш.`;
}

export function InvitePanel({
  controller,
  onCreated,
}: {
  controller: PultStateController;
  onCreated?: (invite: InvitationRow) => void;
}) {
  const { updatePanel, closePanel } = usePanels();
  const panelToken = usePanelToken();
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showLink = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    const trimmed = label.trim();
    try {
      const response = await controller.request("/api/invites", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ label: trimmed }),
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        if (!mountedRef.current) return;
        const reason = payloadReason(payload);
        setError(
          reason && reason !== "validation" && reason !== "forbidden"
            ? reason
            : "Не удалось создать приглашение. Попробуйте ещё раз.",
        );
        return;
      }
      const raw =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : {};
      const url = typeof raw.url === "string" ? raw.url : "";
      if (!url) {
        if (mountedRef.current) {
          setError("Не удалось создать приглашение. Попробуйте ещё раз.");
        }
        return;
      }
      const createdRow: InvitationRow = {
        id: typeof raw.id === "string" ? raw.id : "",
        label: typeof raw.label === "string" ? raw.label : null,
        createdAt:
          typeof raw.createdAt === "string"
            ? raw.createdAt
            : new Date().toISOString(),
        expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : "",
        usedBySub: null,
        usedByName: null,
        usedAt: null,
        revokedAt: null,
      };
      // Приглашение уже создано на сервере: даже если панель успели закрыть,
      // список настроек под ней должен узнать о новой строке.
      onCreated?.(createdRow);
      if (!mountedRef.current) return;
      setCreated({ url });
      setLabel(typeof raw.label === "string" ? raw.label : "");
    } catch {
      if (mountedRef.current) {
        setError("Не удалось создать приглашение: нет связи.");
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  }, [controller, label, onCreated]);

  useLayoutEffect(() => {
    if (panelToken === null) return;
    if (created) {
      updatePanel(panelToken, {
        sub: "",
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
          onClick={() => void showLink()}
        >
          Показать ссылку
        </button>
      ),
    });
  }, [panelToken, created, creating, showLink, updatePanel, closePanel]);

  const field = (
    <section className="form">
      <label>
        Кому
        <input
          type="text"
          autoComplete="off"
          maxLength={LABEL_MAX_LENGTH}
          value={label}
          onChange={(event) => {
            setLabel(event.target.value);
            setError(null);
          }}
        />
      </label>
      {error ? (
        <p className="note err" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );

  if (!created) return field;

  return (
    <>
      {field}
      <section>
        <h3>Ссылка</h3>
        <CopyBlock text={created.url} ariaLabel="Скопировать ссылку" />
        <p className="note settings-invite-note">{inviteNoteText(label)}</p>
      </section>
    </>
  );
}
