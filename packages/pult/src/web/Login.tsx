// TAS-1352: экраны входа по кадрам login, login-check, login-wrong, login-off.
// TAS-1395: приглашение по ссылке и старая ссылка по кадрам inv-d, inv-m, no-m, old-m.
import { useEffect, useMemo, useState } from "react";
import { fetchWithTimeout } from "./http";
import { Strand } from "./Strand";
import type { StrandSpec } from "./strandEngine";

export type LoginPhase = "in" | "check" | "wrong" | "invite" | "old" | "off";

type LoginCopy = {
  title: string;
  desc: string;
  action: string;
  note?: string;
  href?: string;
};

const COPY: Record<LoginPhase, LoginCopy> = {
  in: { title: "Пульт", desc: "", action: "Войти через Taskless" },
  check: { title: "Пульт", desc: "", action: "" },
  wrong: {
    title: "Нет доступа",
    desc: "Пульт открывает только владелец",
    action: "Сменить аккаунт",
  },
  invite: {
    title: "Нужно приглашение",
    desc: "Попросите ссылку у того, кто вас позвал",
    action: "Сменить аккаунт",
  },
  old: {
    title: "Ссылка не действует",
    desc: "Её уже открыли или прошло 7 дней",
    action: "Войти через Taskless",
    note: "Если вы уже пользуетесь Пультом, просто войдите.",
    href: "/auth/login",
  },
  off: {
    title: "Taskless не отвечает",
    desc: "Войти пока нельзя",
    action: "Попробовать снова",
  },
};

function Action({
  phase,
  action,
  href,
  onLogin,
}: {
  phase: LoginPhase;
  action: string;
  href?: string | undefined;
  onLogin: () => void;
}) {
  if (phase === "check") {
    return (
      <p className="wait lgw" role="status">
        <i className="pulse" />
        Проверяем вход
      </p>
    );
  }
  if (href) {
    return (
      <a className="pill main lg" href={href}>
        {action}
      </a>
    );
  }
  return (
    <button className="pill main lg" type="button" onClick={onLogin}>
      {action}
    </button>
  );
}

function LoginLayout({
  title,
  desc,
  action,
  note,
  href,
  phase,
  phone,
  width,
  height,
  onLogin,
}: {
  title: string;
  desc: string;
  action: string;
  note?: string | undefined;
  href?: string | undefined;
  phase: LoginPhase;
  phone: boolean;
  width: number;
  height: number;
  onLogin: () => void;
}) {
  const desktopLines = useMemo<StrandSpec[]>(() => {
    const lines: StrandSpec[] = [];
    for (let v = 36, i = 0; v < height; v += 48, i += 1) {
      for (const dir of [-1, 1] as const) {
        lines.push({
          k: `i${i}${dir}`,
          tone: "idle",
          t: "h",
          y: v,
          x: "line",
          dir,
        });
      }
    }
    return lines;
  }, [height]);
  const phoneLines = useMemo<StrandSpec[]>(() => {
    const lines: StrandSpec[] = [];
    for (let i = 0; i < 5; i += 1) {
      lines.push({
        k: `band${i}`,
        tone: "idle",
        t: "h",
        y: 12 + i * 8,
        x: 0,
        dir: 1,
        len: width,
        both: true,
      });
    }
    return lines;
  }, [width]);

  if (phone) {
    return (
      <div className="scroll login time">
        <div className="lgm">
          <div>
            <h1>{title}</h1>
            {desc ? <p>{desc}</p> : null}
          </div>
          <div className="band live">
            <Strand lines={phoneLines} phone />
          </div>
          <div>
            <Action phase={phase} action={action} href={href} onLogin={onLogin} />
            {note ? <p className="sm">{note}</p> : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <Strand lines={desktopLines} axisX={564} />
      <div className="scroll login time">
        <div className="lgd">
          <div>
            <h1>{title}</h1>
            {desc ? <p>{desc}</p> : null}
          </div>
          <i />
          <div>
            <Action phase={phase} action={action} href={href} onLogin={onLogin} />
            {note ? <p className="sm">{note}</p> : null}
          </div>
        </div>
      </div>
    </>
  );
}

export function LoginScreen({
  phase,
  phone,
  width,
  height,
  onLogin,
}: {
  phase: LoginPhase;
  phone: boolean;
  width: number;
  height: number;
  onLogin: () => void;
}) {
  const copy = COPY[phase];
  return (
    <LoginLayout
      title={copy.title}
      desc={copy.desc}
      action={copy.action}
      note={copy.note}
      href={copy.href}
      phase={phase}
      phone={phone}
      width={width}
      height={height}
      onLogin={onLogin}
    />
  );
}

type InviteLinkState = {
  status: "loading" | "ok" | "dead" | "error";
  inviter: string | null;
};

/**
 * Экран `/invite/<код>`: пока статус не пришёл — тот же экран без имени, с уже
 * работающей ссылкой входа; `dead` и ошибка сети не перекидывают на `/login`.
 */
export function InviteLinkScreen({
  code,
  phone,
  width,
  height,
}: {
  code: string;
  phone: boolean;
  width: number;
  height: number;
}) {
  const [state, setState] = useState<InviteLinkState>({ status: "loading", inviter: null });

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading", inviter: null });
    void (async () => {
      try {
        const response = await fetchWithTimeout(
          (input, init) => fetch(input, init),
          `/auth/invite/${encodeURIComponent(code)}`,
          {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload: unknown = await response.json();
        if (cancelled) return;
        const record =
          payload !== null && typeof payload === "object"
            ? (payload as { status?: unknown; inviter?: unknown })
            : null;
        if (record?.status === "dead") {
          setState({ status: "dead", inviter: null });
          return;
        }
        if (record?.status === "ok") {
          const inviter =
            typeof record.inviter === "string" && record.inviter.trim().length > 0
              ? record.inviter.trim()
              : null;
          setState({ status: "ok", inviter });
          return;
        }
        setState({ status: "error", inviter: null });
      } catch {
        if (cancelled) return;
        setState({ status: "error", inviter: null });
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [code]);

  if (state.status === "dead") {
    const old = COPY.old;
    return (
      <LoginLayout
        title={old.title}
        desc={old.desc}
        action={old.action}
        note={old.note}
        href="/auth/login"
        phase="old"
        phone={phone}
        width={width}
        height={height}
        onLogin={() => {}}
      />
    );
  }

  return (
    <LoginLayout
      title={state.inviter ? `${state.inviter} зовёт в Пульт` : "Вас зовут в Пульт"}
      desc="Серверы, домены и оплаты в одном месте"
      action="Войти через Taskless"
      note="Если аккаунта нет, заведёте его там же."
      href={`/auth/login?invite=${encodeURIComponent(code)}`}
      phase="in"
      phone={phone}
      width={width}
      height={height}
      onLogin={() => {}}
    />
  );
}

/** Сессия истекла, а в открытой форме есть несохранённое. */
export function ReloginNotice() {
  return (
    <div className="relogin" role="alert">
      <b>Сессия закончилась</b>
      <p>Введённое осталось в форме. Войдите в новой вкладке и вернитесь сюда.</p>
      <a className="pill main" href="/auth/login" target="_blank" rel="noopener" data-relogin>
        Войти через Taskless
      </a>
    </div>
  );
}
