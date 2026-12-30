// TAS-1355: публичный вход панели ресурса для видов Пульта.
export {
  ResourcePanelContent,
  openResourcePanel,
  resourcePanelSpec,
  resourcePanelSub,
  type ResourcePanelEnv,
} from "./ResourcePanel";
export {
  ResourceEditContent,
  openResourceCreatePanel,
  openResourceEditPanel,
  type EditGuard,
  type ResourceEditEnv,
  type SubmitHolder,
} from "./ResourceEdit";
export { useResourcePanels } from "./useResourcePanels";
export { KindIcon } from "./KindIcon";
export {
  isBackupCopyResource,
  kindIconLabel,
  resourceGroupIconName,
  resourceIconName,
  resourceKindIconName,
  type KindIconComponentProps,
  type KindIconName,
} from "./kindIcon";
export {
  ApiError,
  ConnectSection,
  NEW_KEY_WARNING,
  ServerConnect,
  SubscriptionCollectorSection,
  apiErrorMessage,
  postJson,
  useServerConnect,
  type BuilderKeyResponse,
  type CreatedResource,
  type ServerConnectOptions,
  type ServerConnectState,
} from "./connect";
export {
  findCreatedResource,
  normalizeHoster,
  type PendingResourceCreate,
} from "./pendingCreate";
export {
  activeIncidentFor,
  checksForResource,
  deriveResourceView,
  formatDuration,
  formatElapsed,
  formatMoney,
  formatShortDuration,
  incidentsForResource,
  isActiveIncident,
  isPlaceholderServer,
  latestMeasurementFor,
  needsServerConnect,
  parseBreaksWithout,
  payVerb,
  priceText,
  projectsForResource,
  resourceSubtitle,
  thresholdDays,
  type FactView,
  type MeterView,
  type ResourceView,
} from "./derive";
