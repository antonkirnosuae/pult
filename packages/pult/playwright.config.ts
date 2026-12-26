import { defineConfig } from "@playwright/test";

// TAS-1352: браузерный тест Panel. Запускается отдельно:
//   pnpm --filter @taskless/pult exec playwright test
// В vitest-сьют пакета не входит (в CI unit-джобе нет Chromium).
// TAS-1362: порт можно переопределить, чтобы не цепляться к чужому
// dev-серверу на машине роя (PULT_E2E_PORT=5199).
const port = Number(process.env.PULT_E2E_PORT) || 5183;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests-e2e",
  timeout: 45_000,
  workers: 1,
  use: {
    baseURL,
    headless: true,
  },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: `${baseURL}/panel-harness.html`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
