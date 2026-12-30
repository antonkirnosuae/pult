// Записанные ответы источников для тестов и разбора.
// TeamClaude: GET /teamclaude/quota (utilization — доля 0..1, resetAt — epoch-мс).
export const RECORDED_TEAMCLAUDE = {
  accounts: [
    {
      name: "claude-max-20x",
      type: "oauth",
      disabled: false,
      status: "ok",
      tier: { rateLimitTier: "default_claude_max_20x", seatTier: null, weight: 20 },
      sessionWindow: true,
      buckets: {
        fiveHour: {
          utilization: 0.03,
          remaining: 0.97,
          resetAt: 1790239200000,
          source: "unified5h",
        },
        weeklyShared: {
          utilization: 0.01,
          remaining: 0.99,
          resetAt: 1790414400000,
          source: "unified7d",
        },
        weeklySonnet: {
          utilization: 0.27,
          remaining: 0.73,
          resetAt: 1790414400000,
          source: "unified7dSonnet",
        },
        weeklyFable: {
          utilization: 0.04,
          remaining: 0.96,
          resetAt: 1790414400000,
          source: "unified7dFable",
        },
      },
    },
    {
      name: "claude-max-5x",
      type: "oauth",
      buckets: {
        fiveHour: { utilization: 0.07, resetAt: 1790229840000, source: "unified5h" },
        weeklyShared: { utilization: 0.09, resetAt: 1790366400000, source: "unified7d" },
        weeklySonnet: null,
        weeklyFable: null,
      },
    },
    {
      name: "only-fable",
      type: "oauth",
      buckets: {
        weeklyFable: { utilization: 0.5, resetAt: null, source: "unified7dFable" },
      },
    },
  ],
  aggregate: {},
  unknownTiers: [],
};

// OpenRouter: GET /api/v1/credits (выдуманные числа для тестов).
export const RECORDED_OPENROUTER = {
  data: {
    total_credits: 10,
    total_usage: 3.25,
  },
};

// DeepSeek: GET /user/balance (выдуманные числа для тестов).
export const RECORDED_DEEPSEEK = {
  is_available: true,
  balance_infos: [
    {
      currency: "CNY",
      total_balance: "0.00",
      granted_balance: "0.00",
      topped_up_balance: "0.00",
    },
    {
      currency: "USD",
      total_balance: "8.00",
      granted_balance: "0.00",
      topped_up_balance: "8.00",
    },
  ],
};

// Deepgram: GET /v1/projects и GET /v1/projects/{id}/balances (выдуманные числа).
export const RECORDED_DEEPGRAM_PROJECTS = {
  projects: [
    { project_id: "project-1" },
    { project_id: "project-2" },
  ],
};

export const RECORDED_DEEPGRAM_BALANCES = {
  balances: [
    { amount: 1.5, units: "usd" },
    { amount: 2.25, units: "usd" },
  ],
};

// fal: GET /v1/account/billing?expand=credits (выдуманные числа).
export const RECORDED_FAL = {
  credits: {
    current_balance: 9.5,
    currency: "USD",
  },
};

// ProxyAPI: GET /proxyapi/balance (выдуманное число).
export const RECORDED_PROXYAPI = {
  balance: 499.3,
};

// 2Captcha: POST /getBalance (выдуманное число).
export const RECORDED_TWOCAPTCHA = {
  errorId: 0,
  balance: 5.12,
};

// DataImpulse: GET /api/stats (выдуманное число байт: ровно 2,5 ГиБ).
export const RECORDED_DATAIMPULSE = {
  status: "ok",
  traffic_left: 2_684_354_560,
};

// Timeweb Cloud: GET /api/v1/account/finances.
export const RECORDED_TIMEWEB = {
  finances: {
    balance: 4450,
    currency: "RUB",
    discount_end_date_at: null,
    discount_percent: 0,
    hourly_cost: 12,
    hourly_fee: 12,
    monthly_cost: 8760,
    monthly_fee: 8760,
    total_paid: 12000,
    hours_left: 370.833333,
    autopay_card_info: null,
  },
  response_id: "94608d15-8672-4eed-8ab6-28bd6fa3cdf7",
};

// MobileProxy.Space: GET /api.html?command=get_balance и command=get_my_proxy
// (выдуманные числа и даты; логины и пароли — маркеры для проверки утечек).
export const RECORDED_MOBILPROXY_BALANCE = {
  status: "ok",
  balance: 1500.5,
};

export const RECORDED_MOBILPROXY_PROXY = {
  status: "ok",
  list: [
    {
      proxy_id: 1,
      proxy_exp: "2027-03-10 12:00:00",
      proxy_login: "proxy-login-marker",
      proxy_pass: "proxy-pass-marker",
    },
    {
      proxy_id: 2,
      proxy_exp: "2027-02-01T09:30:00",
      proxy_login: "proxy-login-marker-2",
      proxy_pass: "proxy-pass-marker-2",
    },
  ],
};

// AnyModel: GET /v1/balance (выдуманные токены и лишние поля-маркеры).
export const RECORDED_ANYMODEL = {
  balance: 2_000_000,
  unlimited: false,
  plan: "anymodel-extra-marker",
  email: "anymodel-secret-marker",
};

// UpCloud: GET /1.3/account (выдуманные центы и лишние поля-маркеры).
export const RECORDED_UPCLOUD = {
  account: {
    credits: 1234.5,
    username: "upcloud-account-marker",
    limits: "upcloud-limit-marker",
  },
  marker: "upcloud-extra-marker",
};

// Apify: GET /v2/users/me/limits (выдуманный период и лишние поля-маркеры).
export const RECORDED_APIFY_LIMITS = {
  data: {
    monthlyUsageCycle: {
      startAt: "2026-11-01T00:00:00.000Z",
      endAt: "2026-11-30T23:59:59.999Z",
    },
    current: { monthlyUsageUsd: 12.34, marker: "apify-extra-marker" },
    limit: 100,
  },
};
