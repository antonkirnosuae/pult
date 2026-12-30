import type { PultConfig } from "./config.js";
import type { PultDb } from "./db.js";
import type { HubDb } from "./hub.js";
import type { Spaces } from "./spaces.js";
import type { SessionLookup } from "./auth.js";
import type { Session } from "./sessions.repo.js";
import type { AlertRuntime } from "./alerts.js";
import type { AlertConfig } from "./alerts.config.js";
import type { TelegramService } from "./telegram.js";

declare module "fastify" {
  interface FastifyInstance {
    pultHub: HubDb;
    pultSpaces: Spaces;
    pultConfig: PultConfig;
    /** Разобранный главный ключ; null — хранение ключей сервисов выключено. */
    pultSecretsKey: Buffer | null;
    pultNow: () => Date;
    pultGetSession: SessionLookup;
    pultAlerts: AlertRuntime;
    pultAlertConfig: AlertConfig;
    pultTelegram: TelegramService;
  }

  interface FastifyRequest {
    pultSession: Session | null;
    /** База пространства человека из сессии; заполняет requireSession. */
    pultSpaceDb: PultDb | null;
  }
}
