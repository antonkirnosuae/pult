import type { ConnectMessages } from "../types.js";

export const enConnect: ConnectMessages = {
  title: "Connect",
  programPickerLabel: "Program",
  where: {
    claude: "Run in your terminal",
    codex: "Add to ~/.codex/config.toml",
    cursor: "Add to ~/.cursor/mcp.json",
  },
  readyPhrase:
    "Connect to Pult and set up my projects, servers, domains, and subscriptions in it. Look through my folders and servers. If you don't find something, ask. Don't make up prices or dates.",
  keyOnceNote: "The command contains your key. Pult will only show it this once.",
  readyPhraseHeading: "Open a new session and tell your AI",
  copy: {
    commandAria: "Copy command",
    phraseAria: "Copy prompt",
    copy: "Copy",
    copied: "Copied",
    copyManually: "Copy manually",
  },
  errors: {
    sessionExpired: "Session expired — sign in again",
    forbidden: "You don't have permission to do this",
    createKeyFailed: "Couldn't create the key. Try again.",
    revokeKeyFailed: "Couldn't revoke the key. Try again.",
    listKeysFailed: "Couldn't load keys. Try again.",
    noKeyFromServer: "The server didn't return a key. Try again.",
    keyNotFound: "Key not found — it may have already been revoked.",
    limitReached: (max) =>
      `At most ${max} active MCP keys. Revoke an extra key.`,
  },
};
