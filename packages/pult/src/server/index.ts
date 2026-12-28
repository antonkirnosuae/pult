import { dirname } from "node:path";
import { buildApp, startAlertScheduler } from "./app.js";
import { readAlertConfig } from "./alerts.config.js";
import { startChecks } from "./checks/index.js";
import { defaultConfig, type PultConfig } from "./config.js";
import { openDb } from "./db.js";
import { bootstrapOwnerSpace, hubDbPath, openHubDb } from "./hub.js";
import { sweepSilence } from "./ingest.js";
import { startPultAliveHeartbeat } from "./outages.js";
import { applyAutoPayments } from "./payments.repo.js";
import { runForAllSpaces } from "./space-jobs.js";
import { Spaces } from "./spaces.js";
import { compactMeasurementsInBackground } from "./telemetry.repo.js";

let config: PultConfig;
try {
  config = defaultConfig();
} catch (error) {
  console.error("Не удалось запустить Пульт:", error);
  process.exit(1);
}
const db = openDb(config.dbPath);
const hub = openHubDb(hubDbPath(config.dbPath));
const owner = bootstrapOwnerSpace({ hub, legacyDb: db, ownerSub: config.ownerSub }).person;
const spaces = new Spaces({
  baseDir: dirname(config.dbPath),
  legacy: { spaceId: owner.spaceId, dbPath: config.dbPath },
});
const app = await buildApp({ db, hub, spaces, config, logger: true });
const stopHeartbeat = startPultAliveHeartbeat(hub);
const checks = startChecks(
  { hub, spaces, ownerSub: config.ownerSub },
  {
    onError: (error, context) => {
      console.error(`Проверка не удалась (${context}):`, error);
    },
  },
);
const alertConfig = readAlertConfig(process.env, { host: config.host, port: config.port });
const stopAlerts = startAlertScheduler({
  hub,
  spaces,
  ownerSub: config.ownerSub,
  config: alertConfig,
  overrides: { outages: app.pultAlerts.outages },
  onError: (message, spaceId) => {
    if (spaceId) console.error(`Пульт: тревоги пространства ${spaceId}: ${message}`);
    else console.error("Пульт: не удалось обработать тревоги:", message);
  },
});

let lastCompact = Date.now();
let compacting = false;
const watchdog = setInterval(() => {
  try {
    const at = new Date();
    void runForAllSpaces(
      {
        hub,
        spaces,
        ownerSub: config.ownerSub,
        onError: (error, spaceId) => {
          console.error(`Пульт: ошибка фоновой задачи пространства ${spaceId}:`, error);
        },
      },
      ({ db: spaceDb }) => {
        if (!spaceDb.ping()) return;
        sweepSilence(spaceDb, at, app.pultAlerts.outages);
        applyAutoPayments(spaceDb, at);
      },
    ).catch((error) => {
      console.error("Пульт: ошибка фоновой проверки:", error);
    });
    if (!compacting && at.getTime() - lastCompact >= 60 * 60 * 1000) {
      lastCompact = at.getTime();
      compacting = true;
      // Свёртка идёт пачками с отдачей событийного цикла, чтобы Пульт
      // продолжал отвечать на запросы, пока чистится история замеров.
      void runForAllSpaces(
        {
          hub,
          spaces,
          ownerSub: config.ownerSub,
          onError: (error, spaceId) => {
            lastCompact = 0;
            console.error(`Пульт: ошибка свёртки замеров пространства ${spaceId}:`, error);
          },
        },
        async ({ db: spaceDb }) => {
          if (!spaceDb.ping()) return;
          await compactMeasurementsInBackground(spaceDb, at);
        },
      )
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
  stopHeartbeat();
  stopAlerts();
  checks.stop();
  try {
    await app.close();
  } finally {
    spaces.closeAll();
    hub.close();
    process.exit(0);
  }
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

try {
  const address = await app.listen({ host: config.host, port: config.port });
  console.log(`@taskless/pult слушает ${address} (версия ${config.version})`);
} catch (error) {
  stopHeartbeat();
  stopAlerts();
  checks.stop();
  await app.close().catch(() => {});
  spaces.closeAll();
  hub.close();
  console.error("Не удалось запустить Пульт:", error);
  process.exit(1);
}
