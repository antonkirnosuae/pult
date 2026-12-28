import type { AlertsMessages } from "../types.js";

export const enAlerts: AlertsMessages = {
  title: "Alerts",
  openPult: "Open Pult",
  resourceFallback: "Resource",
  testTitle: "Pult test",
  testText: "Test message: the alert channel is working.",
  emailSubject: (title) => `Pult: ${title}`,

  serverDownTitle: "Server is not responding",
  serverDownText: (name, minutes, affected) =>
    `${name} has not responded for ${minutes} ${minutes === 1 ? "minute" : "minutes"}.${affected ? ` Down: ${affected}` : ""}`,
  serverCheckUnitTitle: "Service is down",
  serverCheckConnectionTitle: "No connection",
  serverCheckText: (name, reason) => (reason ? `${name} — ${reason}` : name),

  memoryTitle: "Memory is running out",
  memoryText: (name, percent) => `Memory ${name}: ${percent}% used`,
  cpuTitle: "CPU is overloaded",
  cpuText: (name, percent) => `CPU ${name}: average load ${percent}%`,

  diskTitle: "Low disk space",
  diskText: (name, percent) => `Disk ${name} is ${percent}% full`,
  diskForecastTitle: "Less than a week of disk space left",
  diskForecastText: (name, daysText) => `Disk ${name}: about ${daysText} of space left`,

  backupFailedTitle: "Backup check failed",
  backupMissingTitle: "Backup is missing on schedule",
  backupFailedText: (name, reason) => `Backup check failed: ${name}${reason ? ` — ${reason}` : ""}`,
  backupMissingText: (name) => `No scheduled backup: ${name}`,

  siteDownTitle: "Site is not responding",
  siteDownText: (name) => `${name} is not responding`,
  certificateExpiredTitle: "Certificate has expired",
  certificateExpiringTitle: "Certificate is expiring",
  certificateText: (name, expired) =>
    `${name}: ${expired ? "certificate has expired" : "certificate is expiring"}`,

  limitTitle: "Model limit",
  limitText: (name, label) => `${name}: ${label}`,

  balanceLowTitle: "Balance is running low",
  balanceTopUpTitle: "Time to top up the balance",
  balanceLowText: (name) => `${name}: less than a day of funds left`,
  balanceTopUpText: (name, daysText) => `${name}: funds will last for ${daysText}`,

  paymentOverdueTitle: "Payment is overdue",
  paymentTodayTitle: "Payment is due today",
  paymentUpcomingTitle: "Upcoming payment",
  paymentOverdueText: (name, price, due) => `Payment overdue: ${name}${price}, ${due}`,
  paymentTodayText: (name, price) => `Payment due today: ${name}${price}`,
  paymentUpcomingText: (name, price, due) => `Upcoming payment: ${name}${price}, ${due}`,

  endDefaultTitle: "Alert cleared",
  endDefaultText: (name) => `${name}: back to normal`,
  endCheckTitle: "Back in service",
  endCheckText: (name) => `${name} is working again`,
  endServerTitle: "Server is back online",
  endServerText: (name) => `${name} is responding again`,
  endForecastTitle: "Enough disk space",
  endForecastText: (name) => `Disk ${name}: space is sufficient again`,
  endDiskTitle: "Disk is back to normal",
  endDiskText: (name, percent) =>
    percent === null
      ? `Disk ${name} is back to normal`
      : `Disk ${name} is back to normal: ${percent}% used`,
  endBackupTitle: "Backup is back to normal",
  endBackupText: (name) => `Backup is back to normal: ${name}`,
  endCertificateTitle: "Certificate is OK",
  endCertificateText: (name) => `${name}: certificate is valid again`,
  endSiteTitle: "Site is responding again",
  endSiteText: (name) => `${name} is responding again`,
  endPaymentTitle: "Balance topped up",
  endPaymentText: (name) => `${name}: funds are sufficient again`,
  endLimitTitle: "Model limit is back to normal",
  endLimitText: (name) => `${name}: model limit is back to normal`,
  endMemoryTitle: "Memory is back to normal",
  endMemoryText: (name) => `Memory ${name}: back to normal`,
  endCpuTitle: "CPU is back to normal",
  endCpuText: (name) => `CPU ${name}: back to normal`,

  telegramStartOk: "Done. Pult alerts will arrive here.",
  telegramStartExpired:
    "The link has expired. Open Pult settings and press “Connect Telegram” again.",
  telegramStartNoCode: "Open Pult settings and press “Connect Telegram”.",
  telegramStopOk: "Disconnected. Alerts will no longer arrive here.",
};
