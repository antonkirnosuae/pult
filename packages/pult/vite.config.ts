import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

// TAS-1357/1367: маршруты /resources и /load совпадают с каталогами
// src/web/resources и src/web/load, и dev-сервер Vite отдал бы на них index.ts
// вместо SPA-страницы. Отдаём index.html только на сам адрес вида; запросы
// модулей /resources/*.tsx и /load/*.tsx остаются как есть.
const resourcesSpa: Plugin = {
  name: "pult-resources-spa",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      const url = req.url ?? "";
      const pathname = url.split("?")[0];
      if (pathname === "/resources" || pathname === "/load") {
        req.url = `/index.html${url.includes("?") ? `?${url.slice(url.indexOf("?") + 1)}` : ""}`;
      }
      next();
    });
  },
};

// TAS-1344: веб Пульта — отдельная Vite-сборка, статику отдаёт тот же
// Fastify-сервер из dist/web.
export default defineConfig({
  root: resolve(root, "src/web"),
  // TAS-1397: статические страницы лендинга кладём в dist/web/landing,
  // чтобы они не смешивались с index.html приложения.
  publicDir: resolve(root, "public"),
  plugins: [resourcesSpa, react()],
  build: {
    outDir: resolve(root, "dist/web"),
    emptyOutDir: true,
  },
  server: {
    port: 5182,
    proxy: {
      "/healthz": "http://127.0.0.1:3030",
      "/api": "http://127.0.0.1:3030",
      "/auth": "http://127.0.0.1:3030",
    },
  },
});
