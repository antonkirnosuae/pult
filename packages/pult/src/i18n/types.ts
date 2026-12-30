import type { Locale as ContractLocale } from "../contract/schema.js";

export type Locale = ContractLocale;

export type CommonMessages = {
  appName: string;
  settings: string;
  appearance: string;
  language: string;
  languageRu: string;
  languageEn: string;
  viewGroup: string;
  resources: string;
  allResources: string;
  back: string;
  close: string;
  offlineSince: (time: string) => string;
  statusCalm: string;
  statusNoData: string;
  statusCounts: (red: number, yellow: number) => string;
  iconKind: {
    server: string;
    domain: string;
    subscription: string;
    aiSubscription: string;
    balance: string;
    other: string;
    backup: string;
    certificate: string;
    service: string;
  };
};

export type DatesMessages = {
  today: string;
  tomorrow: string;
  days: (n: number) => string;
  months: (n: number) => string;
  inDays: (n: number) => string;
  overdue: (n: number) => string;
  inMonths: (n: number) => string;
  dateCurrentYear: (day: number, monthIndex: number, weekdayIndex: number) => string;
  dateOtherYear: (day: number, monthIndex: number, year: number) => string;
  monthNames: readonly string[];
  weekdayNames: readonly string[];
  title: string;
  calm: string;
  fixTitle: string;
  payTitle: string;
  noDueTitle: string;
  laterTitle: string;
  noDataCount: (n: number) => string;
  serversAnswer: (n: number) => string;
  more: (n: number) => string;
  downWith: string;
  payLinkMissing: (label: string) => string;
  inDaysRange: (from: number, to: number) => string;
  foreign: string;
  balance: string;
  noPrice: string;
  payBalance: string;
  payDomain: string;
  pay: string;
  diskPrefix: (name: string) => string;
  serviceDown: string;
  notResponding: string;
  connectionFailed: string;
  noDate: string;
  silentPrefix: string;
  silentDays: (days: string) => string;
  failing: string;
  failingDays: (days: string) => string;
  manualToday: string;
  manualAgo: (days: string) => string;
  manualPrefix: string;
  backupFailing: string;
  backupNotScheduled: string;
  siteDown: string;
  certificateExpired: string;
  certificateExpiring: string;
  domainUnchecked: string;
  diskUsed: (percent: string) => string;
  diskUsedMount: (mount: string, percent: string) => string;
  limitWarning: (window: string, percent: string) => string;
  emptyTitle: string;
  emptyDescPhone: string;
  emptyDescShort: string;
  emptyDescAi: string;
  connectAi: string;
  addManual: string;
  addTitle: string;
  addKindsAria: string;
  kindServer: string;
  kindDomain: string;
  kindSubscription: string;
  kindBalance: string;
  kindTitleServer: string;
  kindTitleDomain: string;
  kindTitleSubscription: string;
  kindTitleBalance: string;
  nameLabel: string;
  paidUntilLabel: string;
  balanceUntilLabel: string;
  priceLabel: string;
  balanceLabel: string;
  pricePlaceholder: string;
  adding: string;
  addButton: string;
  nameRequired: string;
  balanceNumber: string;
  priceNumber: string;
  dateFuture: string;
  zeroBalanceNoDate: string;
  saveChangesFailed: string;
  saveChangesOffline: string;
  checkAddedOffline: string;
  addUncertain: string;
  addFailed: string;
  connectAiTitle: string;
  copyCommandAria: string;
  copyPhraseAria: string;
  waitingAi: string;
  showCommand: string;
  creatingKey: string;
  createKeyFailed: string;
  retry: string;
  shortMin: (n: number) => string;
  shortHour: (n: number) => string;
  shortDay: (n: number) => string;
};

export type CalendarMessages = {
  title: string;
  prevMonth: string;
  nextMonth: string;
  today: string;
  noPayments: string;
  noDateTitle: string;
  more: (n: number) => string;
  entriesAria: (n: number) => string;
  checkTitle: string;
  noResourceData: string;
  checkNotFound: string;
  checkFailing: string;
  checkFailingDays: (days: string) => string;
  checkManualDays: (days: string) => string;
  checkManualToday: string;
  checkNotScheduled: string;
  nothing: string;
  summaryLeft: string;
  summaryMonth: string;
  withoutPrice: (n: number) => string;
  foreign: string;
  balance: string;
  noPrice: string;
  forecast: string;
  overdueDays: (days: string) => string;
  failingDays: (days: string) => string;
  failing: string;
  manualAgo: (days: string) => string;
  manualToday: string;
  silentPrefix: string;
  silentDays: (days: string) => string;
  notResponding: (duration: string) => string;
  noConnection: string;
  wasDown: (duration: string) => string;
  paid: string;
  durationMinutes: (n: number) => string;
  durationHours: (n: number) => string;
};

export type LinksMessages = {
  title: string;
  phoneDown: string;
  phoneDebt: string;
  phoneNoDate: string;
  phoneMonthShort: string;
  noProject: string;
  emptyProject: string;
  noFreeResources: string;
  backupFailing: string;
  backupFailingDays: (days: string) => string;
  backupNotScheduled: string;
  manualToday: string;
  manualAgo: (days: string) => string;
  failingPrefix: string;
  manualPrefix: string;
  copyFailing: string;
  copyManual: string;
  foreign: string;
  noDate: string;
  siteDown: string;
  notResponding: string;
  fellDown: string;
  fellNoManagement: string;
  fellNoCopy: string;
};

export type LoadMessages = {
  title: string;
  rangeDay: string;
  rangeWeek: string;
  rangeMonth: string;
  periodAria: string;
  metricDisk: string;
  metricMem: string;
  metricCpu: string;
  showAria: string;
  free: string;
  now: string;
  current: string;
  freeHeading: string;
  memory: string;
  cpu: string;
  forDay: string;
  forWeek: string;
  forMonth: string;
  noServers: string;
  retry: string;
  loadingHistory: string;
  noData: string;
  of: (value: string) => string;
  connect: string;
  gb: string;
  tb: string;
  disk: string;
  diskRoot: string;
  diskUnknown: string;
  freeGb: (value: string) => string;
  freePercent: (value: string) => string;
  forecastNote: (days: string) => string;
  lastsFor: (days: string) => string;
  usedDisk: (percent: string, total: string | null) => string;
  lastKnown: string;
  peak: (percent: string, label: string) => string;
  peakInDay: (percent: string, label: string) => string;
  noMeasurementsPeriod: string;
  noMeasurementsAt: string;
  atTime: (time: string) => string;
  lastReading: (when: string | null) => string;
  collectorNotConnected: string;
  notResponding: (elapsed: string | null) => string;
  memoryWarning: (percent: string) => string;
  diskUsed: (percent: string) => string;
  errNetwork: string;
  errSession: string;
  errHttp: (status: number) => string;
  errUnreadable: string;
  errWrongRange: string;
  fetchUnavailable: string;
};

export type ResourcesMessages = {
  title: string;
  back: string;
  add: string;
  searchPlaceholder: string;
  searchLabel: string;
  monthly: string;
  withoutPrice: (n: number) => string;
  nothingFound: string;
  offline: (time: string) => string;
  groups: Record<"server" | "domain" | "subscription" | "balance" | "other", string>;
  captions: {
    foreign: string;
    noPayment: string;
    noDue: string;
  };
  loading: string;
  notFound: string;
  panelLabel: (title: string) => string;
  checkKinds: {
    site: string;
    backup: string;
    connection: string;
    domain: string;
    service: string;
  };
  checks: {
    error: (failed: boolean, detail: string, when: string) => string;
    failed: (when: string) => string;
    success: (when: string) => string;
    manual: string;
    failures: (n: number) => string;
    certificate: (expires: string) => string;
    checkedAt: (when: string) => string;
  };
  paid: {
    marked: string;
    moved: string;
    notMarked: string;
    unknown: string;
    movedReloadFailed: string;
    specifyPeriod: string;
    failed: string;
    markedReloadFailed: string;
    until: (date: string) => string;
    markButton: string;
  };
  remove: {
    held: (projects: string) => string;
    noHeld: string;
    confirm: (name: string, held: string) => string;
    notFound: string;
    failed: string;
    network: string;
  };
  actions: {
    setPeriod: string;
    edit: string;
    remove: string;
    setDailySpend: string;
    setDueDate: string;
    retry: string;
    save: string;
    closeConfirm: string;
  };
  sinceDate: (date: string) => string;
  consoleMissing: string;
  loadTitle: string;
  measuredAt: (time: string) => string;
  noDue: string;
  limitTitle: string;
  last30Days: string;
  incidentWasDown: (duration: string) => string;
  incidentsTitle: string;
  checksTitle: string;
  holds: {
    default: string;
    together: string;
    busy: string;
  };
  incidentTitles: {
    site: string;
    backup: string;
    connection: string;
    fallback: string;
    serverNamed: (name: string) => string;
    siteNamed: (name: string) => string;
  };
  duration: {
    lessThanMinute: string;
    days: (n: number) => string;
    hours: (n: number) => string;
    minutes: (n: number) => string;
    daysShort: (n: number) => string;
    hoursShort: (n: number) => string;
    minutesShort: (n: number) => string;
  };
  subtitle: {
    foreign: string;
  };
  payVerb: {
    balance: string;
    domain: string;
    other: string;
  };
  price: {
    withPeriod: (money: string, period: "month" | "year") => string;
    balance: (money: string) => string;
    notSet: string;
  };
  metrics: {
    disk: string;
    diskMount: (mount: string) => string;
    noData: string;
    noDiskData: string;
    collectorNoDisk: string;
    freeGb: (gb: number) => string;
    freePercent: (percent: string) => string;
    lastKnown: string;
    memory: string;
    memoryValue: (used: string, total: string) => string;
    cpu: string;
    noFreshData: string;
    resetsIn: (duration: string) => string;
  };
  facts: {
    cores: (n: number) => string;
    gb: (gb: number) => string;
    ram: (value: string) => string;
    disk: (gb: number) => string;
    size: string;
    inside: string;
    containers: (n: number) => string;
    runningSince: string;
    kernel: string;
    rebootPending: string;
    failedServices: string;
    certificates: string;
    certificateUntil: (target: string, expires: string) => string;
    certificateUntilShort: (expires: string) => string;
    payment: string;
    autoCharged: string;
    account: string;
    lastPayment: string;
    lastPaymentValue: (date: string, amount: string) => string;
  };
  incidentText: {
    silentDays: (n: number) => string;
    notResponding: string;
    since: (date: string) => string;
    activeSince: (when: string) => string;
    activeFor: (duration: string) => string;
  };
  dates: {
    shortCurrent: (day: number, monthIndex: number) => string;
    shortOther: (day: number, monthIndex: number, year: number) => string;
    months: readonly string[];
    monthYear: (monthIndex: number, year: number) => string;
    full: (day: number, monthIndex: number, year: number) => string;
    day: (day: number, monthIndex: number) => string;
    dayClear: (label: string) => string;
    notSet: string;
  };
  edit: {
    title: string;
    createTitle: string;
    createSub: string;
    createLabel: string;
    editLabel: (name: string) => string;
    price: string;
    currency: string;
    period: string;
    periodOptions: { month: string; year: string; none: string };
    payment: string;
    paymentOptions: { manual: string; auto: string };
    paidUntil: string;
    paidUntilLocked: string;
    prevMonth: string;
    nextMonth: string;
    balanceNote: string;
    name: string;
    kind: string;
    kindOptions: Record<"server" | "domain" | "subscription" | "balance" | "other", string>;
    hoster: string;
    location: string;
    consoleUrl: string;
    siteUrl: string;
    required: string;
    isAi: string;
    ownership: string;
    ownershipOptions: { own: string; other: string };
    projects: string;
    breaksWithout: string;
    note: string;
    quotaAccount: string;
    balanceAmount: string;
    balanceDailySpend: string;
    balanceRecorded: (date: string) => string;
    payloadErrors: {
      priceNumber: string;
      currencyRequired: string;
      nameRequired: string;
      balanceAmountNumber: string;
      balanceDailyNumber: string;
      balanceAmountRequired: string;
    };
    hints: {
      name: string;
      kind: string;
      hoster: string;
      location: string;
      consoleUrl: string;
      siteUrl: string;
      price: string;
      currency: string;
      period: string;
      paidUntil: string;
      payment: string;
      ownership: string;
      projectIds: string;
      quotaAccount: string;
      balanceAmount: string;
      balanceDailySpend: string;
    };
    fieldFallback: string;
    generalFallback: string;
    balanceRejected: string;
    notFound: string;
    idMismatch: string;
    serverRejected: string;
    saveFailed: string;
    retryReloadAdded: string;
    retryReloadCheck: string;
    createUnknown: string;
    saveNetwork: string;
    conflict: string;
    createFailed: string;
    saveValuesKept: string;
    createReloadFailed: string;
    editReloadFailed: string;
  };
  connections: {
    title: string;
    loading: string;
    loadFailed: string;
    unavailable: string;
    service: string;
    serviceLocked: string;
    serviceOptions: Record<
      | "openrouter"
      | "deepseek"
      | "timeweb"
      | "deepgram"
      | "fal"
      | "proxyapi"
      | "twocaptcha"
      | "dataimpulse"
      | "mobileproxy"
      | "apify"
      | "anymodel"
      | "upcloud",
      string
    >;
    key: string;
    keyPlaceholder: string;
    login: string;
    password: string;
    credentialsHint: string;
    credentialsRequired: string;
    upcloudLogin: string;
    upcloudPassword: string;
    upcloudCredentialsHint: string;
    upcloudCredentialsRequired: string;
    connect: string;
    replaceKey: string;
    disconnect: string;
    keyRequired: string;
    keyInvalid: string;
    saved: string;
    saveFailed: string;
    saveNetwork: string;
    disconnectFailed: string;
    disconnectNetwork: string;
    resourceTaken: string;
    serviceTakenByOther: string;
    notBalance: string;
    notSupported: string;
    notUsd: string;
    rate: string;
    rateSave: string;
    rateSaved: string;
    rateInvalid: string;
    rateSaveFailed: string;
    rateSaveNetwork: string;
    anymodelNote: (rate: string) => string;
    noServices: string;
    notFound: string;
    balanceLocked: string;
    balanceAndSpendLocked: string;
    volumeLocked: string;
    spendAfterBalance: string;
    notUpdated: string;
    updatedAt: (when: string) => string;
    lastAttemptAt: (when: string) => string;
    keyHint: string;
    services: Record<
      | "openrouter"
      | "deepseek"
      | "timeweb"
      | "deepgram"
      | "fal"
      | "proxyapi"
      | "twocaptcha"
      | "dataimpulse"
      | "mobileproxy"
      | "apify"
      | "anymodel"
      | "upcloud",
      { where: string; link: string; access: string }
    >;
    reasons: Record<
      "unauthorized" | "unreachable" | "bad_response" | "key_error" | "resource_invalid" | "unknown",
      string
    >;
  };
  connect: {
    networkUnavailable: string;
    sessionExpired: string;
    conflict: string;
    checkFields: string;
    forbiddenOrigin: string;
    newKeyWarning: string;
    createCheckFailed: string;
    getCommandFailed: string;
    countContainers: string;
    rootRightsNote: string;
    hasResourceNote: (warning: string) => string;
    createNote: string;
    getNewCommand: string;
    getCommand: string;
    gettingCommand: string;
    copied: string;
    copy: string;
    copyFailed: string;
    copiedNote: string;
    waitingServer: string;
    keyOnceNote: string;
    sectionTitle: string;
    serverName: string;
    subscriptionSectionTitle: string;
    subscriptionNewKeyWarning: string;
    subscriptionHasResourceNote: (warning: string) => string;
    subscriptionGetKey: string;
    subscriptionGetNewKey: string;
    subscriptionGetKeyFailed: string;
    subscriptionKeyLabel: string;
    subscriptionKeyOnceNote: string;
    balanceSectionTitle: string;
    balanceNewKeyWarning: string;
    balanceHasResourceNote: (warning: string) => string;
  };
};

export type SettingsMessages = {
  title: string;
  loading: string;
  saveError: string;
  invalidThreshold: (min: number) => string;
  invalidAlert: string;
  invalidShowForeign: string;
  invalidLocale: string;
  thresholdsHeading: string;
  thresholdRows: {
    serverDays: string;
    domainDays: string;
    otherDays: string;
  };
  thresholdLess: (label: string) => string;
  thresholdMore: (label: string) => string;
  alertsHeading: string;
  alertRows: {
    payment: string;
    server: string;
    backup: string;
    disk: string;
    memory: string;
    cpu: string;
    modelLimit: string;
    site: string;
  };
  showForeign: string;
  motion: string;
  themeLabel: string;
  themes: {
    sys: string;
    light: string;
    dark: string;
  };
  logout: string;
  logoutError: string;
  logoutNetworkError: string;
  channel: {
    heading: string;
    empty: string;
    loading: string;
    tasklessChannel: string;
    customAddress: string;
    connectTaskless: string;
    connectTelegram: string;
    disconnect: string;
    test: string;
    delivered: string;
    webhookLabel: string;
    webhookHint: string;
    save: string;
    cancel: string;
    webhookInvalidUrl: string;
    webhookSaveError: string;
    webhookSaveNetwork: string;
    webhookDisconnectError: string;
    webhookDisconnectNetwork: string;
    telegramUnavailable: string;
    telegramConnectError: string;
    telegramConnectNetwork: string;
    telegramDisconnectError: string;
    telegramDisconnectNetwork: string;
    telegramPending: string;
    openBot: string;
    telegramConnected: string;
    telegramConnectedOn: (date: string) => string;
    deliveredToday: (time: string) => string;
    deliveredOn: (date: string, time: string) => string;
    deliveredAt: (time: string) => string;
    testServerError: (status: number) => string;
    testNotDelivered: string;
    testNoConnection: string;
  };
  ai: {
    heading: string;
    loading: string;
    loadError: string;
    retry: string;
    revoke: string;
    revokeAria: (name: string) => string;
    revokeConfirm: (name: string) => string;
    notFound: string;
    revokeError: string;
    connect: string;
    panelTitle: string;
    accessWrite: string;
    accessRead: string;
    accessWriteSub: string;
    accessReadSub: string;
    lastUsedNever: string;
    lastUsedToday: (time: string) => string;
    lastUsedOn: (date: string, time: string) => string;
    lastUsedAt: (time: string) => string;
    panel: {
      done: string;
      creating: string;
      retry: string;
      showCommand: string;
      createError: string;
      canWrite: string;
      cannotDelete: string;
    };
  };
  invites: {
    heading: string;
    loading: string;
    loadError: string;
    retry: string;
    revoke: string;
    revokeAria: (name: string) => string;
    revokeConfirm: (name: string) => string;
    notFound: string;
    revokeError: string;
    inviteButton: string;
    panelTitle: string;
    label: string;
    showLink: string;
    done: string;
    createError: string;
    createNetworkError: string;
    linkHeading: string;
    copyLinkAria: string;
    noteNoName: string;
    noteWithName: (name: string) => string;
    defaultUsed: string;
    defaultWaiting: string;
    usedSince: (date: string) => string;
    expiresIn: (days: string) => string;
  };
};

export type ConnectMessages = {
  title: string;
  programPickerLabel: string;
  where: {
    claude: string;
    codex: string;
    cursor: string;
  };
  readyPhrase: string;
  keyOnceNote: string;
  readyPhraseHeading: string;
  copy: {
    copy: string;
    copied: string;
    copyManually: string;
    commandAria: string;
    phraseAria: string;
  };
  errors: {
    sessionExpired: string;
    forbidden: string;
    createKeyFailed: string;
    revokeKeyFailed: string;
    listKeysFailed: string;
    noKeyFromServer: string;
    keyNotFound: string;
    limitReached: (max: number) => string;
  };
};

export type LoginMessages = {
  title: string;
  checking: string;
  signIn: string;
  switchAccount: string;
  tryAgain: string;
  in: {
    title: string;
    description: string;
    action: string;
  };
  wrong: {
    title: string;
    description: string;
    action: string;
  };
  invite: {
    title: string;
    description: string;
    action: string;
  };
  old: {
    title: string;
    description: string;
    action: string;
    note: string;
  };
  off: {
    title: string;
    description: string;
    action: string;
  };
  inviteBy: (name: string) => string;
  inviteAnonymous: string;
  inviteDescription: string;
  inviteAction: string;
  inviteNote: string;
  reloginTitle: string;
  reloginText: string;
  reloginAction: string;
};

export type AlertsMessages = {
  title: string;
  /** Кнопка-ссылка в вебхуке, Telegram и письме. */
  openPult: string;
  resourceFallback: string;
  testTitle: string;
  testText: string;
  emailSubject: (title: string) => string;

  serverDownTitle: string;
  serverDownText: (name: string, minutes: number, affected: string | null) => string;
  serverCheckUnitTitle: string;
  serverCheckConnectionTitle: string;
  serverCheckText: (name: string, reason: string | null) => string;

  memoryTitle: string;
  memoryText: (name: string, percent: string) => string;
  cpuTitle: string;
  cpuText: (name: string, percent: string) => string;

  diskTitle: string;
  diskText: (name: string, percent: string) => string;
  diskForecastTitle: string;
  diskForecastText: (name: string, daysText: string) => string;

  backupFailedTitle: string;
  backupMissingTitle: string;
  backupFailedText: (name: string, reason: string | null) => string;
  backupMissingText: (name: string) => string;

  siteDownTitle: string;
  siteDownText: (name: string) => string;
  certificateExpiredTitle: string;
  certificateExpiringTitle: string;
  certificateText: (name: string, expired: boolean) => string;

  limitTitle: string;
  limitText: (name: string, label: string) => string;

  balanceLowTitle: string;
  balanceTopUpTitle: string;
  balanceLowText: (name: string) => string;
  balanceTopUpText: (name: string, daysText: string) => string;

  paymentOverdueTitle: string;
  paymentTodayTitle: string;
  paymentUpcomingTitle: string;
  paymentOverdueText: (name: string, price: string, due: string) => string;
  paymentTodayText: (name: string, price: string) => string;
  paymentUpcomingText: (name: string, price: string, due: string) => string;

  endDefaultTitle: string;
  endDefaultText: (name: string) => string;
  endCheckTitle: string;
  endCheckText: (name: string) => string;
  endServerTitle: string;
  endServerText: (name: string) => string;
  endForecastTitle: string;
  endForecastText: (name: string) => string;
  endDiskTitle: string;
  endDiskText: (name: string, percent: string | null) => string;
  endBackupTitle: string;
  endBackupText: (name: string) => string;
  endCertificateTitle: string;
  endCertificateText: (name: string) => string;
  endSiteTitle: string;
  endSiteText: (name: string) => string;
  endPaymentTitle: string;
  endPaymentText: (name: string) => string;
  endLimitTitle: string;
  endLimitText: (name: string) => string;
  endMemoryTitle: string;
  endMemoryText: (name: string) => string;
  endCpuTitle: string;
  endCpuText: (name: string) => string;

  telegramStartOk: string;
  telegramStartExpired: string;
  telegramStartNoCode: string;
  telegramStopOk: string;
};

export type ErrorsMessages = {
  title: string;
  network: string;
  unknown: string;
  requestTimeout: string;
  aborted: string;
  fetchUnavailable: string;

  fieldRequired: string;
  fieldInvalid: string;
  fieldInvalidUrl: string;
  fieldSiteUrlInvalid: string;
  fieldConsoleUrlInvalid: string;
  fieldInvalidValue: string;
  fieldOutOfRange: string;
  invalidDate: string;
  noSuchDate: string;
  invalidTimeOffset: string;
  webhookUrlInvalid: string;
  secretsUnavailable: string;

  limitResources: (max: number) => string;
  limitServers: (max: number) => string;
  mcpKeyLimit: (max: number) => string;

  webhookNotConfigured: string;
  webhookStatus: (status: number) => string;
  webhookTimeout: string;
  webhookUnavailable: string;
  telegramForbidden: string;
  telegramStatus: (status: number) => string;
  telegramUnavailable: string;

  blockedAddress: string;
  invalidAddress: string;
  onlyHttp: string;
  credentialsNotAllowed: string;
  timeout: (ms: number) => string;
  tooManyRedirects: string;
  unsupportedBody: string;
  resolveFailed: (hostname: string) => string;
  operationCancelled: string;
  connectionInterrupted: string;
  connectionClosed: string;
  noResponse: string;
  whoisTimeout: (ms: number) => string;
  rdapHttpStatus: (status: number) => string;
  whoisExpiryNotFound: string;
  rdapExpiryNotFound: string;
  whoisExpiryUnavailable: string;
  rdapExpiryUnavailable: string;

  probeInvalidInterval: string;
  probeFileNotFound: string;
  probeBackupDirNoAccess: string;
  probeFileEmpty: string;
  probeFileTooOld: (hours: number) => string;
  probeBackupDirUnresponsive: string;
  probeSystemctlUnavailable: string;
  probeSystemctlUnresponsive: string;
  probeServiceState: (service: string, state: string) => string;
  probeServiceNotRunning: (service: string, state: string) => string;
  probeServiceTransitioning: (service: string) => string;
  probeServiceNotRunYet: (service: string) => string;
  probeInvalidAddress: string;
  probeInvalidPort: string;
  probeConnectionNotOpened: string;
};

export type Messages = {
  common: CommonMessages;
  dates: DatesMessages;
  calendar: CalendarMessages;
  links: LinksMessages;
  load: LoadMessages;
  resources: ResourcesMessages;
  settings: SettingsMessages;
  connect: ConnectMessages;
  login: LoginMessages;
  alerts: AlertsMessages;
  errors: ErrorsMessages;
};

export type SectionName = keyof Messages;
