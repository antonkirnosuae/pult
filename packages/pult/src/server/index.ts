import { buildApp, startAlertScheduler } from "./app.js";
import { startChecks } from "./checks/index.js";
import { defaultConfig, type PultConfig } from "./config.js";
import { openDb } from "./db.js";
import { sweepSilence } from "./ingest.js";
import { compactMeasurementsInBackground } from "./telemetry.repo.js";

let config: PultConfig;
try {
  config = defaultConfig();
} catch (error) {
  console.error("Не удалось запустить Пульт:", error);
  process.exit(1);
}
const db = openDb(config.dbPath);
const app = await buildApp({ db, config, logger: true });
const checks = startChecks(db, {
  onError: (error, context) => {
    console.error(`Проверка не удалась (${context}):`, error);
  },
});
const stopAlerts = startAlertScheduler({
  db,
  runtime: app.pultAlerts,
  onError: (message) => console.error("Пульт: не удалось обработать тревоги:", message),
});

let lastCompact = Date.now();
let compacting = false;
const watchdog = setInterval(() => {
  try {
    const at = new Date();
    sweepSilence(db, at);
    if (!compacting && at.getTime() - lastCompact >= 60 * 60 * 1000) {
      lastCompact = at.getTime();
      compacting = true;
      // Свёртка идёт пачками с отдачей событийного цикла, чтобы Пульт
      // продолжал отвечать на запросы, пока чистится история замеров.
      void compactMeasurementsInBackground(db, at)
        .catch((error) => {
          lastCompact = 0;
          app.log.error({ err: error }, "Пульт: ошибка свёртки замеров");
        })
        .finally(() => {
          compacting = false;
        });
    }
  } catch (error) {
    console.error("Пульт: ошибка фоновой проверки:", error);
  }
}, 30_000);
watchdog.unref?.();

const stop = async () => {
  clearInterval(watchdog);
  stopAlerts();
  checks.stop();
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

try {
  const address = await app.listen({ host: config.host, port: config.port });
  console.log(`@taskless/pult слушает ${address} (версия ${config.version})`);
} catch (error) {
  stopAlerts();
  checks.stop();
  await app.close().catch(() => {});
  console.error("Не удалось запустить Пульт:", error);
  process.exit(1);
}
