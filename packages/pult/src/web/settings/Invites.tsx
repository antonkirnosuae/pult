// TAS-1396: раздел «Приглашения» в настройках. Виден только владельцу
// (по isOwner из /auth/me); права всё равно проверяет сервер. Принятые и
// ждущие строки — из GET /api/invites, просроченные и отозванные скрыты.
// Отзыв спрашивает подтверждение тем же window.confirm, что отзыв ключа ИИ.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { daysLabel } from "../../contract/index";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import { shortDateLabel } from "../resource/derive";
import type { PultStateController } from "../state";
import { InvitePanel, type InvitationRow } from "./InvitePanel";

const DAY_MS = 86_400_000;

function parseInvitation(value: unknown): InvitationRow | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  return {
    id: raw.id,
    label: typeof raw.label === "string" ? raw.label : null,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : "",
    usedBySub: typeof raw.usedBySub === "string" ? raw.usedBySub : null,
    usedByName: typeof raw.usedByName === "string" ? raw.usedByName : null,
    usedAt: typeof raw.usedAt === "string" ? raw.usedAt : null,
    revokedAt: typeof raw.revokedAt === "string" ? raw.revokedAt : null,
  };
}

export function invitationName(invite: InvitationRow): string {
  const usedName = invite.usedByName?.trim();
  if (invite.usedAt && usedName) return usedName;
  const label = invite.label?.trim();
  if (label) return label;
  return invite.usedAt ? "Пользователь" : "Приглашение";
}

/** Винительный/родительный для подписи кнопки: «для Лены», «для Ильи». */
function guestGenitive(name: string): string {
  const trimmed = name.trim();
  if (trimmed.endsWith("а")) {
    const prev = trimmed.at(-2)?.toLowerCase() ?? "";
    return trimmed.slice(0, -1) + ("гкхжшщчц".includes(prev) ? "и" : "ы");
  }
  if (trimmed.endsWith("я")) return trimmed.slice(0, -1) + "и";
  return trimmed;
}

/** Принявшие — сверху, затем ждущие; просроченные/отозванные/битые скрыты. */
export function visibleInvitations(
  invites: readonly InvitationRow[],
  nowIso: string,
): InvitationRow[] {
  const nowMs = Date.parse(nowIso);
  const accepted: InvitationRow[] = [];
  const waiting: InvitationRow[] = [];
  for (const invite of invites) {
    if (invite.revokedAt) continue;
    if (invite.usedAt) {
      accepted.push(invite);
      continue;
    }
    const expiresMs = Date.parse(invite.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      continue;
    }
    waiting.push(invite);
  }
  return [...accepted, ...waiting];
}

export function inviteSubtitle(invite: InvitationRow, nowIso: string): string | null {
  if (invite.usedAt) {
    const date = shortDateLabel(invite.usedAt, nowIso);
    return date ? `Пользуется с ${date}` : null;
  }
  const expiresMs = Date.parse(invite.expiresAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs)) return null;
  const days = Math.max(1, Math.ceil((expiresMs - nowMs) / DAY_MS));
  return `Ссылка действует ещё ${daysLabel(days)}`;
}

function mergeCreated(current: InvitationRow[], created: InvitationRow): InvitationRow[] {
  const rest = current.filter((item) => item.id !== created.id);
  return [created, ...rest];
}

function mergeServer(server: InvitationRow[], created: readonly InvitationRow[]): InvitationRow[] {
  const seen = new Set(server.map((item) => item.id));
  return [...server, ...created.filter((item) => !seen.has(item.id))];
}

export function InvitesSection({
  controller,
  nowIso,
  openPanel,
}: {
  controller: PultStateController;
  nowIso: string;
  openPanel?: (spec: PanelSpec, options?: PanelOpenOptions) => void;
}): ReactNode {
  const [invites, setInvites] = useState<InvitationRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const revokingRef = useRef(false);
  const createdRef = useRef<InvitationRow[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadInvites = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    try {
      const response = await controller.request("/api/invites", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!response.ok) {
        setLoadError("Не удалось загрузить приглашения. Попробуйте ещё раз.");
        setInvites((current) => current ?? []);
        return;
      }
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!Array.isArray(payload)) {
        setInvites([]);
        return;
      }
      const rows: InvitationRow[] = [];
      for (const item of payload) {
        const row = parseInvitation(item);
        if (row) rows.push(row);
      }
      setInvites(mergeServer(rows, createdRef.current));
    } catch {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError("Не удалось загрузить приглашения: нет связи.");
      setInvites((current) => current ?? []);
    }
  }, [controller]);

  useEffect(() => {
    void loadInvites();
  }, [loadInvites]);

  const rememberCreated = useCallback((created: InvitationRow) => {
    createdRef.current = mergeCreated(createdRef.current, created);
    setInvites((current) => mergeCreated(current ?? [], created));
  }, []);

  const openInvite = useCallback(() => {
    if (!openPanel) return;
    openPanel({
      variant: "set",
      title: "Пригласить",
      cover: true,
      content: <InvitePanel controller={controller} onCreated={rememberCreated} />,
    });
  }, [controller, openPanel, rememberCreated]);

  const revoke = useCallback(
    async (invite: InvitationRow) => {
      if (revokingRef.current) return;
      const name = invitationName(invite);
      if (typeof window === "undefined" || typeof window.confirm !== "function") {
        return;
      }
      const message = `Отозвать приглашение для «${name}»? Ссылка перестанет работать.`;
      if (!window.confirm(message)) return;
      revokingRef.current = true;
      setRevokingId(invite.id);
      setRevokeError(null);
      try {
        const response = await controller.request(
          `/api/invites/${encodeURIComponent(invite.id)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          },
        );
        if (!mountedRef.current) return;
        if (response.ok || response.status === 404) {
          setInvites((current) =>
            (current ?? []).filter((item) => item.id !== invite.id),
          );
          if (response.status === 404) {
            setRevokeError("Приглашение не найдено — возможно, его уже отозвали.");
          }
          return;
        }
        setRevokeError("Не удалось отозвать приглашение. Попробуйте ещё раз.");
      } catch {
        if (mountedRef.current) {
          setRevokeError("Не удалось отозвать приглашение: нет связи.");
        }
      } finally {
        revokingRef.current = false;
        if (mountedRef.current) setRevokingId(null);
      }
    },
    [controller],
  );

  const rows = useMemo(
    () => visibleInvitations(invites ?? [], nowIso),
    [invites, nowIso],
  );

  return (
    <section className="settings-invites">
      <h3>Приглашения</h3>
      {loadError ? (
        <div className="note err" role="status">
          {loadError}{" "}
          <button className="pill" type="button" onClick={() => void loadInvites()}>
            Повторить
          </button>
        </div>
      ) : null}
      {invites === null ? <p className="note">Загрузка…</p> : null}
      {rows.map((invite) => {
        const name = invitationName(invite);
        const subtitle = inviteSubtitle(invite, nowIso);
        const waiting = !invite.usedAt;
        return (
          <div className="ch rw2" key={invite.id}>
            <span>
              {name}
              {subtitle ? <small>{subtitle}</small> : null}
            </span>
            {waiting ? (
              <button
                className="pill"
                type="button"
                aria-label={`Отозвать приглашение для ${guestGenitive(name)}`}
                disabled={revokingId !== null}
                aria-busy={revokingId === invite.id}
                onClick={() => void revoke(invite)}
              >
                Отозвать
              </button>
            ) : null}
          </div>
        );
      })}
      {revokeError ? (
        <p className="note err" role="alert">
          {revokeError}
        </p>
      ) : null}
      <button className="pill" type="button" onClick={openInvite}>
        Пригласить
      </button>
    </section>
  );
}
