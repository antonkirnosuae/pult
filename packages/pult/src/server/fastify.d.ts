import type { PultConfig } from "./config.js";
import type { PultDb } from "./db.js";
import type { SessionLookup } from "./auth.js";
import type { Session } from "./sessions.repo.js";
import type { AlertRuntime } from "./alerts.js";

declare module "fastify" {
  interface FastifyInstance {
    pultDb: PultDb;
    pultConfig: PultConfig;
    pultNow: () => Date;
    pultGetSession: SessionLookup;
    pultAlerts: AlertRuntime;
  }

  interface FastifyRequest {
    pultSession: Session | null;
  }
}
