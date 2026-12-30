# Пульт

Серверы, домены, подписки и оплаты в одном месте: https://pult.smurov.com

- `packages/pult` — сервер (Fastify, SQLite), веб (React, Vite), сборщик `probe`, выкатка `deploy`.
- `packages/icons` — копия `@taskless/icons` из `ilyasmurov/taskless`.

Репозиторий вынесен из `ilyasmurov/taskless` 30.12.2026 (коммит `bddf83acc`) вместе с историей.

## Команды

```sh
pnpm install
pnpm dev        # сервер
pnpm dev:web    # веб на :5182
```

`pnpm typecheck`, `pnpm test`, `pnpm test:deploy` и `pnpm build` гоняет CI. Playwright-тесты из `packages/pult/tests-e2e` в CI не входят.

## Выпуск

Тег `pult-v*` на `main` собирает образ `ghcr.io/ilyasmurov/pult` и выкатывает его на сервер. Если новая версия не проходит `/healthz`, `deploy.sh` возвращает прежнюю. Переменная репозитория `PULT_RELEASE_ENABLED=true` включает выпуск, без неё тег ничего не делает.

Подробности — в `packages/pult/deploy/README.md`.
