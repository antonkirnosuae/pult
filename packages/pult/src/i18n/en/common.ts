import type { CommonMessages } from "../types.js";

export const enCommon: CommonMessages = {
  appName: "Pult",
  settings: "Settings",
  appearance: "Appearance",
  language: "Language",
  languageRu: "Русский",
  languageEn: "English",
  viewGroup: "View",
  resources: "Resources",
  allResources: "All resources",
  back: "Back",
  close: "Close",
  offlineSince: (time) => `No connection since ${time}`,
  statusCalm: "All good",
  statusNoData: "No problems found yet, no data",
  statusCounts: (red, yellow) => `${red} red, ${yellow} yellow`,
};
