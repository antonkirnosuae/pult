// TAS-1389: раздел «ИИ» первым в настройках. Действующие ключи, отзыв с
// подтверждением как у удаления ресурса и вход в панель «Подключить ИИ».
import { useCallback, useEffect, useRef, useState } from "react";
import {
  McpKeyError,
  listMcpKeys,
  mcpKeyErrorMessage,
  revokeMcpKey,
  type McpKey,
} from "../connect";
import { moscowDateParts, moscowTimeLabel, type Locale } from "../../contract/index";
import { dictionaries, type Messages } from "../../i18n";
import { useLocale, useT } from "../i18n";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import type { PultStateController } from "../state";
import { AiConnectPanel } from "./AiConnectPanel";
import { settingsShortDate } from "./format";

export function mcpAccessLabel(
  access: McpKey["access"],
  messages: Messages = dictionaries.ru,
): string {
  return access === "write"
    ? messages.settings.ai.accessWrite
    : messages.settings.ai.accessRead;
}

export function mcpLastUsedLabel(
  lastUsedAt: string | null,
  nowIso: string,
  messages: Messages = dictionaries.ru,
  locale: Locale = "ru",
): string {
  const ai = messages.settings.ai;
  if (!lastUsedAt) return ai.lastUsedNever;
  const time = moscowTimeLabel(lastUsedAt);
  const used = moscowDateParts(lastUsedAt);
  if (!time || !used) return ai.lastUsedNever;
  const now = moscowDateParts(nowIso);
  if (
    now &&
    used.year === now.year &&
    used.month === now.month &&
    used.day === now.day
  ) {
    return ai.lastUsedToday(time);
  }
  const date = settingsShortDate(lastUsedAt, nowIso, messages, locale);
  return date ? ai.lastUsedOn(date, time) : ai.lastUsedAt(time);
}

export function mcpKeySubtitle(
  key: McpKey,
  nowIso: string,
  messages: Messages = dictionaries.ru,
  locale: Locale = "ru",
): string {
  return `${mcpAccessLabel(key.access, messages)}. ${mcpLastUsedLabel(key.lastUsedAt, nowIso, messages, locale)}`;
}

function mergeKeys(server: McpKey[], created: McpKey[]): McpKey[] {
  if (created.length === 0) return server;
  const seen = new Set(server.map((key) => key.id));
  return [...server, ...created.filter((key) => !seen.has(key.id))];
}

export function AiSettingsSection({
  controller,
  nowIso,
  openPanel,
}: {
  controller: PultStateController;
  nowIso: string;
  openPanel?: (spec: PanelSpec, options?: PanelOpenOptions) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const ai = t.settings.ai;
  const [keys, setKeys] = useState<McpKey[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const revokingRef = useRef(false);
  const createdRef = useRef<McpKey[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadKeys = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    try {
      const list = await listMcpKeys((input, init) => controller.request(input, init), t.connect);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setKeys(mergeKeys(list, createdRef.current));
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(mcpKeyErrorMessage(cause, ai.loadError));
      setKeys((current) => current ?? []);
    }
  }, [ai.loadError, controller, t.connect]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const rememberCreated = useCallback((key: McpKey) => {
    createdRef.current = [...createdRef.current.filter((item) => item.id !== key.id), key];
    setKeys((current) => {
      const list = current ?? [];
      const exists = list.some((item) => item.id === key.id);
      return exists ? list.map((item) => (item.id === key.id ? key : item)) : [...list, key];
    });
  }, []);

  const openConnect = useCallback(() => {
    if (!openPanel) return;
    openPanel({
      variant: "set",
      title: ai.panelTitle,
      cover: true,
      content: (
        <AiConnectPanel controller={controller} onKeyCreated={rememberCreated} />
      ),
    });
  }, [ai.panelTitle, controller, openPanel, rememberCreated]);

  const revoke = useCallback(
    async (key: McpKey) => {
      if (revokingRef.current) return;
      if (typeof window === "undefined" || typeof window.confirm !== "function") return;
      const message = ai.revokeConfirm(key.name);
      if (!window.confirm(message)) return;
      revokingRef.current = true;
      setRevokingId(key.id);
      setRevokeError(null);
      try {
        await revokeMcpKey((input, init) => controller.request(input, init), key.id, t.connect);
        if (!mountedRef.current) return;
        createdRef.current = createdRef.current.filter((item) => item.id !== key.id);
        setKeys((current) => (current ?? []).filter((item) => item.id !== key.id));
      } catch (cause) {
        if (!mountedRef.current) return;
        if (cause instanceof McpKeyError && cause.status === 404) {
          createdRef.current = createdRef.current.filter((item) => item.id !== key.id);
          setKeys((current) => (current ?? []).filter((item) => item.id !== key.id));
          setRevokeError(ai.notFound);
        } else {
          setRevokeError(mcpKeyErrorMessage(cause, ai.revokeError));
        }
      } finally {
        revokingRef.current = false;
        if (mountedRef.current) setRevokingId(null);
      }
    },
    [ai.notFound, ai.revokeError, ai.revokeConfirm, controller, t.connect],
  );

  return (
    <section className="settings-ai">
      <h3>{ai.heading}</h3>
      {loadError ? (
        <div className="note err" role="status">
          {loadError}{" "}
          <button className="pill" type="button" onClick={() => void loadKeys()}>
            {ai.retry}
          </button>
        </div>
      ) : null}
      {keys === null ? <p className="note">{ai.loading}</p> : null}
      {keys?.map((key) => (
        <div className="ch rw2" key={key.id}>
          <span>
            {key.name}
            <small>{mcpKeySubtitle(key, nowIso, t, locale)}</small>
          </span>
          <button
            className="pill"
            type="button"
            aria-label={ai.revokeAria(key.name)}
            disabled={revokingId !== null}
            aria-busy={revokingId === key.id}
            onClick={() => void revoke(key)}
          >
            {ai.revoke}
          </button>
        </div>
      ))}
      {revokeError ? (
        <p className="note err" role="alert">
          {revokeError}
        </p>
      ) : null}
      <button className="pill" type="button" onClick={openConnect}>
        {ai.connect}
      </button>
    </section>
  );
}
