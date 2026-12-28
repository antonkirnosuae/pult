import type { AlertsMessages } from "../types.js";
import { pluralRu } from "./dates.js";

function capitalize(text: string): string {
  if (text.length === 0) return text;
  return text[0]!.toUpperCase() + text.slice(1);
}

export const ruAlerts: AlertsMessages = {
  title: "Тревоги",
  openPult: "Открыть Пульт",
  resourceFallback: "Ресурс",
  testTitle: "Проверка Пульта",
  testText: "Проверочное сообщение: связь с каналом работает.",
  emailSubject: (title) => `Пульт: ${title}`,

  serverDownTitle: "Сервер не отвечает",
  serverDownText: (name, minutes, affected) =>
    `${name} не отвечает ${minutes} ${pluralRu(minutes, "минуту", "минуты", "минут")}.${affected ? ` Встали: ${affected}` : ""}`,
  serverCheckUnitTitle: "Служба не работает",
  serverCheckConnectionTitle: "Нет соединения",
  serverCheckText: (name, reason) => (reason ? `${name} — ${reason}` : name),

  memoryTitle: "Память на исходе",
  memoryText: (name, percent) => `Память ${name}: занято ${percent} %`,
  cpuTitle: "Процессор загружен",
  cpuText: (name, percent) => `Процессор ${name}: средняя загрузка ${percent} %`,

  diskTitle: "Место на диске",
  diskText: (name, percent) => `Диск ${name} занят на ${percent} %`,
  diskForecastTitle: "Места хватит меньше чем на неделю",
  diskForecastText: (name, daysText) => `Диск ${name}: по прогнозу места хватит на ${daysText}`,

  backupFailedTitle: "Копия не проходит",
  backupMissingTitle: "Копии нет по расписанию",
  backupFailedText: (name, reason) => `Копия не проходит: ${name}${reason ? ` — ${reason}` : ""}`,
  backupMissingText: (name) => `Копии нет по расписанию: ${name}`,

  siteDownTitle: "Сайт не отвечает",
  siteDownText: (name) => `${name} не отвечает`,
  certificateExpiredTitle: "Сертификат истёк",
  certificateExpiringTitle: "Сертификат истекает",
  certificateText: (name, expired) =>
    `${name}: ${expired ? "сертификат истёк" : "сертификат истекает"}`,

  limitTitle: "Лимит модели",
  limitText: (name, label) => `${name}: ${label}`,

  balanceLowTitle: "Баланс на исходе",
  balanceTopUpTitle: "Пора пополнить баланс",
  balanceLowText: (name) => `${name}: денег хватит меньше чем на день`,
  balanceTopUpText: (name, daysText) => `${name}: денег хватит на ${daysText}`,

  paymentOverdueTitle: "Оплата просрочена",
  paymentTodayTitle: "Оплата сегодня",
  paymentUpcomingTitle: "Скоро оплата",
  paymentOverdueText: (name, price, due) => `Просрочена оплата ${name}${price}: ${due}`,
  paymentTodayText: (name, price) => `Сегодня оплата ${name}${price}`,
  paymentUpcomingText: (name, price, due) => `${capitalize(due)} оплата ${name}${price}`,

  endDefaultTitle: "Тревога снята",
  endDefaultText: (name) => `${name}: снова в порядке`,
  endCheckTitle: "Снова работает",
  endCheckText: (name) => `${name}: снова работает`,
  endServerTitle: "Сервер снова на связи",
  endServerText: (name) => `${name} снова отвечает`,
  endForecastTitle: "Места на диске достаточно",
  endForecastText: (name) => `Диск ${name}: места снова хватает`,
  endDiskTitle: "Диск в норме",
  endDiskText: (name, percent) =>
    percent === null
      ? `Диск ${name} снова в норме`
      : `Диск ${name} снова в норме: занято ${percent} %`,
  endBackupTitle: "Копия снова в порядке",
  endBackupText: (name) => `Копия снова в порядке: ${name}`,
  endCertificateTitle: "Сертификат в порядке",
  endCertificateText: (name) => `${name}: с сертификатом снова всё в порядке`,
  endSiteTitle: "Сайт снова отвечает",
  endSiteText: (name) => `${name} снова отвечает`,
  endPaymentTitle: "Баланс пополнен",
  endPaymentText: (name) => `${name}: денег снова достаточно`,
  endLimitTitle: "Лимит модели в норме",
  endLimitText: (name) => `${name}: лимит модели снова в норме`,
  endMemoryTitle: "Память в норме",
  endMemoryText: (name) => `Память ${name}: снова в норме`,
  endCpuTitle: "Процессор в норме",
  endCpuText: (name) => `Процессор ${name}: снова в норме`,

  telegramStartOk: "Готово. Сюда будут приходить тревоги Пульта.",
  telegramStartExpired:
    "Ссылка устарела. Откройте настройки Пульта и нажмите „Подключить Telegram“ ещё раз.",
  telegramStartNoCode: "Откройте настройки Пульта и нажмите „Подключить Telegram“.",
  telegramStopOk: "Отключил. Тревоги сюда больше не приходят.",
};
