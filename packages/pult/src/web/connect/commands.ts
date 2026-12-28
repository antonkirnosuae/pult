// TAS-1389: общие детали подключения ИИ к Пульту. Их же использует
// соседняя задача (приглашения/тревоги), поэтому здесь нет ничего про
// конкретный экран.

export type ConnectProgram = "claude" | "codex" | "cursor";

export type ConnectProgramInfo = {
  id: ConnectProgram;
  label: string;
  /** Куда добавить конфигурацию (для Codex/Cursor) или где выполнить команду. */
  where: string;
  docsUrl: string;
};

export const CONNECT_PROGRAMS: readonly ConnectProgramInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    where: "Выполните в терминале",
    docsUrl: "https://code.claude.com/docs/en/mcp",
  },
  {
    id: "codex",
    label: "Codex",
    where: "Добавьте в файл ~/.codex/config.toml",
    docsUrl: "https://developers.openai.com/codex/mcp/",
  },
  {
    id: "cursor",
    label: "Cursor",
    where: "Добавьте в файл ~/.cursor/mcp.json",
    docsUrl: "https://cursor.com/docs/context/mcp",
  },
] as const;

export const DEFAULT_CONNECT_PROGRAM: ConnectProgram = "claude";

export function isConnectProgram(value: unknown): value is ConnectProgram {
  return value === "claude" || value === "codex" || value === "cursor";
}

export function programInfo(program: ConnectProgram): ConnectProgramInfo {
  return CONNECT_PROGRAMS.find((item) => item.id === program) ?? CONNECT_PROGRAMS[0]!;
}

export function programLabel(program: ConnectProgram): string {
  return programInfo(program).label;
}

export function commandHeading(program: ConnectProgram): string {
  return programInfo(program).where;
}

/** Адрес MCP текущего сайта: origin + /mcp, не константа. */
export function mcpEndpoint(origin?: string): string {
  const base =
    origin ??
    (typeof window !== "undefined" && window.location ? window.location.origin : "");
  return `${base.replace(/\/+$/, "")}/mcp`;
}

/** Команда/конфиг для выбранной программы. Ключ подставляется как есть. */
export function buildMcpCommand(
  program: ConnectProgram,
  token: string,
  origin?: string,
): string {
  const endpoint = mcpEndpoint(origin);
  const auth = `Bearer ${token}`;
  if (program === "claude") {
    return `claude mcp add --scope user --transport http pult ${endpoint} --header "Authorization: ${auth}"`;
  }
  if (program === "codex") {
    // Официальная документация Codex: Streamable HTTP в ~/.codex/config.toml,
    // статический заголовок задаётся через http_headers.
    return [
      "[mcp_servers.pult]",
      `url = ${JSON.stringify(endpoint)}`,
      `http_headers = { "Authorization" = ${JSON.stringify(auth)} }`,
    ].join("\n");
  }
  // Cursor: remote MCP в ~/.cursor/mcp.json, url + headers.
  return JSON.stringify(
    {
      mcpServers: {
        pult: {
          url: endpoint,
          headers: { Authorization: auth },
        },
      },
    },
    null,
    2,
  );
}

export const READY_PHRASE =
  "Подключись к Пульту и заведи в нём мои проекты, серверы, домены и подписки. Поищи в моих папках и на серверах. Чего не нашёл, спроси. Цены и даты не придумывай.";

export const KEY_ONCE_NOTE = "В команде ваш ключ. Пульт покажет его только сейчас.";

export const READY_PHRASE_HEADING = "Напишите своему ИИ";
