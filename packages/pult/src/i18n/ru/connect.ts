import type { ConnectMessages } from "../types.js";

export const ruConnect: ConnectMessages = {
  title: "Подключение",
  programPickerLabel: "Программа",
  where: {
    claude: "Выполните в терминале",
    codex: "Добавьте в файл ~/.codex/config.toml",
    cursor: "Добавьте в файл ~/.cursor/mcp.json",
  },
  readyPhrase:
    "Подключись к Пульту и заведи в нём мои проекты, серверы, домены и подписки. Поищи в моих папках и на серверах. Чего не нашёл, спроси. Цены и даты не придумывай.",
  keyOnceNote: "В команде ваш ключ. Пульт покажет его только сейчас.",
  readyPhraseHeading: "Откройте новую сессию и напишите своему ИИ",
  copy: {
    commandAria: "Скопировать команду",
    phraseAria: "Скопировать фразу",
    copy: "Скопировать",
    copied: "Скопировано",
    copyManually: "Скопируйте вручную",
  },
  errors: {
    sessionExpired: "Сессия истекла — войдите заново",
    forbidden: "Недостаточно прав для этого действия",
    createKeyFailed: "Не удалось создать ключ. Попробуйте ещё раз.",
    revokeKeyFailed: "Не удалось отозвать ключ. Попробуйте ещё раз.",
    listKeysFailed: "Не удалось загрузить ключи. Попробуйте ещё раз.",
    noKeyFromServer: "Сервер не вернул ключ. Попробуйте ещё раз.",
    keyNotFound: "Ключ не найден — возможно, его уже отозвали.",
    limitReached: (max) =>
      `Не больше ${max} действующих ключей MCP. Отзовите лишний ключ.`,
  },
};
