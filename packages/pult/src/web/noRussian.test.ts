import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// TAS-1404: сторож непереведённых строк. В packages/pult/src/web/** вне
// словаря i18n/ru и тестов не должно быть кириллицы в строках и разметке
// (комментарии не считаются) и строк, записанных кодами \u04xx.

const WEB_ROOT = dirname(fileURLToPath(import.meta.url));
const EN_ROOT = join(WEB_ROOT, "..", "i18n", "en");
const CYRILLIC = /[\u0400-\u04FF]/;
const ESCAPED_CYRILLIC = /\\u04[0-9a-fA-F]{2}|\\u\{0?4[0-9a-fA-F]{2}\}/;

type Skipped = { file: RegExp; reason: string };

/** Файлы, которые сторож осознанно не смотрит. */
const SKIPPED: Skipped[] = [
  { file: /\.test\.tsx?$/, reason: "тесты" },
  {
    file: /^(dates|links|calendar)\/mockData\.ts$/,
    reason: "фикстуры для dev-страниц и снимков, в прод-сборку не входят",
  },
  {
    file: /^resource\/fixture\.ts$/,
    reason: "фикстуры карточки ресурса для dev-страницы, в прод-сборку не входят",
  },
  {
    file:
      /^(resource-harness\.(html|tsx)|panel-harness\.(html|tsx)|links-harness\.html|links\/harness\.tsx)$/,
    reason: "dev-превью для снимков, Vite собирает только index.html",
  },
];

type Exception = { needle: string; reason: string };

/**
 * Осознанные исключения: это разбор сохранённых русских данных или ввода
 * человека, а не текст на экране. Новые русские строки в тех же файлах на
 * других строках сторож по-прежнему поймает.
 */
const EXCEPTIONS: Record<string, Exception[]> = {
  "dates/format.ts": [
    {
      needle: "день|дня|дней|месяц|месяца|месяцев|%",
      reason: "displayLabel разбирает русские подписи месяцев/дней из сохранённых данных",
    },
  ],
  "links/model.ts": [
    {
      needle: 'segment.includes("управлен")',
      reason: "fellFor разбирает сохранённые русские пометки ресурса",
    },
    {
      needle: 'segment.includes("копи")',
      reason: "fellFor разбирает сохранённые русские пометки ресурса",
    },
  ],
  "dates/Dates.tsx": [
    {
      needle: "usd|долл/i.test(trimmed)",
      reason: "parseAmount разбирает введённые человеком слова валюты",
    },
    {
      needle: "eur|евро/i.test(trimmed)",
      reason: "parseAmount разбирает введённые человеком слова валюты",
    },
    {
      needle: "долл\\.?|евро)/gi",
      reason: "parseAmount вычищает введённые человеком слова валюты",
    },
  ],
  "links/Links.tsx": [
    {
      needle: "replace(/^через",
      reason: "phoneFoot сокращает русскую подпись срока, а не показывает новый текст",
    },
  ],
  "resource/derive.ts": [
    {
      needle: "SERVER_NOT_RESPONDING =",
      reason: "разбирает сохранённый русский заголовок происшествия",
    },
    {
      needle: "SITE_NOT_RESPONDING =",
      reason: "разбирает сохранённый русский заголовок происшествия",
    },
    {
      needle: 'name.toLowerCase() !== "сервер"',
      reason: "сравнение с сохранённым русским именем-заглушкой",
    },
    {
      needle: 'if (locale === "ru" || !/[а-яё]/i.test(title)) return title;',
      reason: "определяет, что сохранённый заголовок написан по-русски",
    },
  ],
  "resource/ResourcePanel.tsx": [
    {
      needle: 'title.includes("не отвеча")',
      reason: "узнаёт сохранённый русский заголовок происшествия",
    },
    {
      needle: 'title.includes("не проход")',
      reason: "узнаёт сохранённый русский заголовок происшествия",
    },
    {
      needle: 'title.includes("не работ")',
      reason: "узнаёт сохранённый русский заголовок происшествия",
    },
  ],
  "resource/ResourceEdit.tsx": [
    {
      needle: "return /[а-яё]/i.test(text);",
      reason: "проверяет, что введённый человеком текст уже на русском",
    },
  ],
  "index.html": [
    {
      needle: 'ru: ["Пульт не загрузился"',
      reason: "экран на случай, когда бандл со словарём не загрузился; английский текст рядом",
    },
  ],
  "i18n/en/common.ts": [
    {
      needle: 'languageRu: "Русский"',
      reason: "язык в списке называется на самом себе — так нужно в обоих словарях",
    },
  ],
};

function makeBlank(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

/** Убирает комментарии из TS/TSX, сохраняя номера строк. */
export function stripTsComments(source: string): string {
  let out = "";
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 1;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }
    out += ch;
    if (ch === "\\") {
      if (i + 1 < source.length) {
        out += source[i + 1];
        i += 1;
      }
      continue;
    }
    if (
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`")
    ) {
      state = "code";
    } else if ((state === "single" || state === "double") && ch === "\n") {
      state = "code";
    }
  }
  return out;
}

export function stripHtmlComments(source: string): string {
  return source.replace(/<!--[\s\S]*?-->/g, makeBlank);
}

function normalizedRelative(root: string, fullPath: string): string {
  return relative(root, fullPath).split(sep).join("/");
}

function isSkipped(file: string): boolean {
  return SKIPPED.some((entry) => entry.file.test(file));
}

function isException(file: string, text: string): boolean {
  return (EXCEPTIONS[file] ?? []).some((entry) => text.includes(entry.needle));
}

export type Violation = { file: string; line: number; text: string };

export function scanSource(file: string, source: string): Violation[] {
  const isHtml = file.endsWith(".html");
  const stripped = isHtml ? stripHtmlComments(source) : stripTsComments(source);
  const checkedLines = stripped.split("\n");
  const originalLines = source.split("\n");
  const violations: Violation[] = [];
  checkedLines.forEach((line, index) => {
    if (!CYRILLIC.test(line) && !ESCAPED_CYRILLIC.test(line)) return;
    const text = (originalLines[index] ?? line).trim();
    if (isException(file, text)) return;
    violations.push({ file, line: index + 1, text });
  });
  return violations;
}

function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (/\.(ts|tsx|html)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

export function scanWeb(root: string, prefix = ""): Violation[] {
  const violations: Violation[] = [];
  for (const fullPath of listSourceFiles(root)) {
    const relativePath = normalizedRelative(root, fullPath);
    const file = prefix ? `${prefix}/${relativePath}` : relativePath;
    if (isSkipped(file)) continue;
    const source = readFileSync(fullPath, "utf8");
    violations.push(...scanSource(file, source));
  }
  return violations;
}

function formatViolation(item: Violation): string {
  return `${item.file}:${item.line}: ${item.text}`;
}

describe("сторож непереведённых строк", () => {
  it("в src/web и src/i18n/en вне словаря, тестов и исключений нет русских букв в строках и разметке", () => {
    const violations = [
      ...scanWeb(WEB_ROOT),
      ...scanWeb(EN_ROOT, "i18n/en"),
    ].map(formatViolation);
    expect(violations).toEqual([]);
  });

  it("ловит русскую строку и \\u04xx-строку, а комментарии не считает", () => {
    expect(scanSource("Header.tsx", 'const x = "Привет";')).toEqual([
      { file: "Header.tsx", line: 1, text: 'const x = "Привет";' },
    ]);
    expect(scanSource("Header.tsx", 'const x = "\\u041f\\u0440\\u0438\\u0432\\u0435\\u0442";')).toHaveLength(1);
    expect(scanSource("Header.tsx", '// русский комментарий\n/* и ещё */\nconst x = "ok";')).toEqual([]);
    expect(scanSource("i18n/en/common.ts", '  back: "Назад",')).toEqual([
      { file: "i18n/en/common.ts", line: 1, text: 'back: "Назад",' },
    ]);
    expect(scanSource("i18n/en/common.ts", '  languageRu: "Русский",')).toEqual([]);
  });
});
