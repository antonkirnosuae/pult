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

Пока Пульт выпускает `ilyasmurov/taskless` тегом `pult-v*`. Здесь выпуск выключен. Чтобы перенести его сюда:

1. Завести переменные `PULT_HOST`, `PULT_USER`, `PULT_DIR` и секрет `PULT_SSH_KEY`.
2. Дать этой репе право записи в пакет `ghcr.io/ilyasmurov/taskless-pult` (настройки пакета → Manage Actions access).
3. Убрать `pult-release.yml` и `packages/pult` из taskless.
4. Поставить переменную `PULT_RELEASE_ENABLED=true` и выпустить тег.

Подробности — в `packages/pult/deploy/README.md`.
