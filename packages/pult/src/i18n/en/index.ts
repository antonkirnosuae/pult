import type { Messages } from "../types.js";
import { enAlerts } from "./alerts.js";
import { enCalendar } from "./calendar.js";
import { enCommon } from "./common.js";
import { enConnect } from "./connect.js";
import { enDates } from "./dates.js";
import { enErrors } from "./errors.js";
import { enLinks } from "./links.js";
import { enLoad } from "./load.js";
import { enLogin } from "./login.js";
import { enResources } from "./resources.js";
import { enSettings } from "./settings.js";

export const en: Messages = {
  common: enCommon,
  dates: enDates,
  calendar: enCalendar,
  links: enLinks,
  load: enLoad,
  resources: enResources,
  settings: enSettings,
  connect: enConnect,
  login: enLogin,
  alerts: enAlerts,
  errors: enErrors,
};
