import type { Messages } from "../types.js";
import { ruAlerts } from "./alerts.js";
import { ruCalendar } from "./calendar.js";
import { ruCommon } from "./common.js";
import { ruConnect } from "./connect.js";
import { ruDates } from "./dates.js";
import { ruErrors } from "./errors.js";
import { ruLinks } from "./links.js";
import { ruLoad } from "./load.js";
import { ruLogin } from "./login.js";
import { ruResources } from "./resources.js";
import { ruSettings } from "./settings.js";

export const ru: Messages = {
  common: ruCommon,
  dates: ruDates,
  calendar: ruCalendar,
  links: ruLinks,
  load: ruLoad,
  resources: ruResources,
  settings: ruSettings,
  connect: ruConnect,
  login: ruLogin,
  alerts: ruAlerts,
  errors: ruErrors,
};
