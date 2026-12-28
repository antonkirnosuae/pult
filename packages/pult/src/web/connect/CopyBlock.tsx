// TAS-1389: блок с текстом и кнопкой «Скопировать». После успеха кнопка
// показывает «Скопировано» 2 секунды. Буфер недоступен — текст выделяется,
// человеку говорим «Скопируйте вручную».
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons";
import { useT } from "../i18n";

export type CopyBlockProps = {
  text: string;
  mono?: boolean;
  /** Подпись кнопки для скринридера, например «Скопировать команду». */
  ariaLabel?: string;
  /** Видимый текст кнопки в покое; по умолчанию из словаря. */
  buttonLabel?: string;
};

const COPIED_MS = 2000;

function selectText(element: HTMLElement | null): void {
  if (!element || typeof window === "undefined" || typeof document === "undefined") return;
  const selection = window.getSelection?.();
  if (!selection) return;
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // выделить не удалось — текст всё равно виден на экране
  }
}

function renderMono(text: string): ReactNode {
  // Флаги команды не рвём переносом посередине, как в макете (.nb).
  return text.split(/(\s+)/).map((part, index) =>
    part.startsWith("--") ? (
      <span className="nb" key={index}>
        {part}
      </span>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}

export function CopyBlock({
  text,
  mono = false,
  ariaLabel,
  buttonLabel,
}: CopyBlockProps) {
  const t = useT();
  const copyText = t.connect.copy;
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const textRef = useRef<HTMLParagraphElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // Текст поменялся (другая программа/ключ) — прошлое «Скопировано» больше
  // не про этот текст.
  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState("idle");
  }, [text]);

  const copy = async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setState("copied");
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setState("idle");
      }, COPIED_MS);
    } catch {
      selectText(textRef.current);
      if (mountedRef.current) setState("error");
    }
  };

  return (
    <div className="cp">
      <p ref={textRef} className={mono ? "mono" : undefined}>
        {mono ? renderMono(text) : text}
      </p>
      <button
        className="pill"
        type="button"
        {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
        onClick={() => void copy()}
      >
        <Icon name={state === "copied" ? "check" : "copy"} size={16} />
        {state === "copied" ? copyText.copied : (buttonLabel ?? copyText.copy)}
      </button>
      {state === "error" ? (
        <p className="note err cp-note" role="alert">
          {copyText.copyManually}
        </p>
      ) : null}
    </div>
  );
}
