// TAS-1352: экраны входа по кадрам login, login-check, login-wrong, login-off.
import { useMemo } from "react";
import { Strand } from "./Strand";
import type { StrandSpec } from "./strandEngine";

export type LoginPhase = "in" | "check" | "wrong" | "off";

const COPY: Record<LoginPhase, { title: string; desc: string; action: string }> = {
  in: { title: "Пульт", desc: "", action: "Войти через Taskless" },
  check: { title: "Пульт", desc: "", action: "" },
  wrong: {
    title: "Нет доступа",
    desc: "Пульт открывает только владелец",
    action: "Сменить аккаунт",
  },
  off: {
    title: "Taskless не отвечает",
    desc: "Войти пока нельзя",
    action: "Попробовать снова",
  },
};

function Action({
  phase,
  onLogin,
}: {
  phase: LoginPhase;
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
  return (
    <button className="pill main lg" type="button" onClick={onLogin}>
      {COPY[phase].action}
    </button>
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
            <h1>{copy.title}</h1>
            {copy.desc ? <p>{copy.desc}</p> : null}
          </div>
          <div className="band live">
            <Strand lines={phoneLines} phone />
          </div>
          <div>
            <Action phase={phase} onLogin={onLogin} />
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
            <h1>{copy.title}</h1>
            {copy.desc ? <p>{copy.desc}</p> : null}
          </div>
          <i />
          <div>
            <Action phase={phase} onLogin={onLogin} />
          </div>
        </div>
      </div>
    </>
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
