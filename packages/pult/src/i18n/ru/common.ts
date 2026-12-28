import type { CommonMessages } from "../types.js";

export const ruCommon: CommonMessages = {
  appName: "Пульт",
  settings: "Настройки",
  appearance: "Вид",
  language: "Язык",
  languageRu: "Русский",
  languageEn: "English",
  viewGroup: "Вид",
  resources: "Ресурсы",
  allResources: "Все ресурсы",
  back: "Назад",
  close: "Закрыть",
  offlineSince: (time) => `Нет связи с ${time}`,
  statusCalm: "Всё в порядке",
  statusNoData: "Проблем не видно, данных пока нет",
  statusCounts: (red, yellow) => `Красных ${red}, жёлтых ${yellow}`,
};
