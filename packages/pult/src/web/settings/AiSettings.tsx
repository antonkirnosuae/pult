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
import { moscowDateParts, moscowTimeLabel } from "../../contract/index";
import { shortDateLabel } from "../resource/derive";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import type { PultStateController } from "../state";
import { AiConnectPanel } from "./AiConnectPanel";

export function mcpAccessLabel(access: McpKey["access"]): string {
  return access === "write" ? "Читает и меняет" : "Только читает";
}

export function mcpLastUsedLabel(lastUsedAt: string | null, nowIso: string): string {
  if (!lastUsedAt) return "Ещё не подключался";
  const time = moscowTimeLabel(lastUsedAt);
  const used = moscowDateParts(lastUsedAt);
  if (!time || !used) return "Ещё не подключался";
  const now = moscowDateParts(nowIso);
  if (
    now &&
    used.year === now.year &&
    used.month === now.month &&
    used.day === now.day
  ) {
    return `Был сегодня в ${time}`;
  }
  const date = shortDateLabel(lastUsedAt, nowIso);
  return date ? `Был ${date} в ${time}` : `Был в ${time}`;
}

export function mcpKeySubtitle(key: McpKey, nowIso: string): string {
  return `${mcpAccessLabel(key.access)}. ${mcpLastUsedLabel(key.lastUsedAt, nowIso)}`;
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
      const list = await listMcpKeys((input, init) => controller.request(input, init));
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setKeys(mergeKeys(list, createdRef.current));
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(mcpKeyErrorMessage(cause, "Не удалось загрузить ключи. Попробуйте ещё раз."));
      setKeys((current) => current ?? []);
    }
  }, [controller]);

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
      title: "Подключить ИИ",
      cover: true,
      content: (
        <AiConnectPanel controller={controller} onKeyCreated={rememberCreated} />
      ),
    });
  }, [controller, openPanel, rememberCreated]);

  const revoke = useCallback(
    async (key: McpKey) => {
      if (revokingRef.current) return;
      if (typeof window === "undefined" || typeof window.confirm !== "function") return;
      const message = `Отозвать ключ «${key.name}»? ИИ с ним больше не сможет подключаться.`;
      if (!window.confirm(message)) return;
      revokingRef.current = true;
      setRevokingId(key.id);
      setRevokeError(null);
      try {
        await revokeMcpKey((input, init) => controller.request(input, init), key.id);
        if (!mountedRef.current) return;
        createdRef.current = createdRef.current.filter((item) => item.id !== key.id);
        setKeys((current) => (current ?? []).filter((item) => item.id !== key.id));
      } catch (cause) {
        if (!mountedRef.current) return;
        if (cause instanceof McpKeyError && cause.status === 404) {
          createdRef.current = createdRef.current.filter((item) => item.id !== key.id);
          setKeys((current) => (current ?? []).filter((item) => item.id !== key.id));
          setRevokeError("Ключ не найден — возможно, его уже отозвали.");
        } else {
          setRevokeError(
            mcpKeyErrorMessage(cause, "Не удалось отозвать ключ. Попробуйте ещё раз."),
          );
        }
      } finally {
        revokingRef.current = false;
        if (mountedRef.current) setRevokingId(null);
      }
    },
    [controller],
  );

  return (
    <section className="settings-ai">
      <h3>ИИ</h3>
      {loadError ? (
        <div className="note err" role="status">
          {loadError}{" "}
          <button className="pill" type="button" onClick={() => void loadKeys()}>
            Повторить
          </button>
        </div>
      ) : null}
      {keys === null ? <p className="note">Загрузка…</p> : null}
      {keys?.map((key) => (
        <div className="ch rw2" key={key.id}>
          <span>
            {key.name}
            <small>{mcpKeySubtitle(key, nowIso)}</small>
          </span>
          <button
            className="pill"
            type="button"
            aria-label={`Отозвать ключ ${key.name}`}
            disabled={revokingId !== null}
            aria-busy={revokingId === key.id}
            onClick={() => void revoke(key)}
          >
            Отозвать
          </button>
        </div>
      ))}
      {revokeError ? (
        <p className="note err" role="alert">
          {revokeError}
        </p>
      ) : null}
      <button className="pill" type="button" onClick={openConnect}>
        Подключить ИИ
      </button>
    </section>
  );
}
