# PULT-61: зашифрованное хранилище ключей сервисов в пространстве

## Карта состояний (до кода)

Пути, которые меняем:

- `packages/pult/src/server/db.ts` — миграция 12, таблица `connections`.
  - старые данные и совместимость: база версии 11 обновляется до 12 без потери ресурсов; `CREATE TABLE` идемпотентна только через версию миграции; `resource_id UNIQUE REFERENCES resources(id) ON DELETE CASCADE` — удаление ресурса уносит подключение.
  - пусто/частично: база без подключений; старые записи `connections` не имеют `polled_at`/`poll_result` (nullable).
- `packages/pult/src/server/sealed-box.ts` — AES-256-GCM, AAD `[v1, spaceId, service]`.
  - вход из свободного текста: `parseMasterKey` принимает только 32 байта base64/hex, неверный ключ — понятная ошибка без значения; пусто — `null` (хранилище выключено).
  - ошибка/повреждение: обрезанная метка, мусор, чужой ключ, чужое пространство/сервис → `null`, не исключение.
  - повтор/параллельность: случайный IV на каждое шифрование.
- `packages/pult/src/server/connections.repo.ts` — CRUD подключений и расшифровка для сервера.
  - пусто: `listConnections` → `[]`; `readConnectionKey` → `null`.
  - повторный/параллельный вызов: `UPSERT` по `service`, замена сбрасывает `polled_at`/`poll_result`; один `resource_id` на сервис (уникальный индекс) и один сервис на баланс (`resource_taken` → 409).
  - чужие данные и права: все запросы идут в БД пространства; `readConnectionKey` сверяет AAD с `spaceId`/`service`.
  - ошибка зависимости (SQLite trigger/сбой записи): исключение пробрасывается, ключ не попадает в текст ошибки/журнал.
  - рестарт посреди операции: `UPSERT`/`DELETE` атомарны в SQLite.
- `packages/pult/src/server/services.ts` — белый список сервисов (`openrouter`, `deepseek`) и зашитые адреса API; неизвестный сервис → 404, лишние поля тела → 400.
- `packages/pult/src/server/api.ts` — `GET/PUT/DELETE /api/connections`.
  - чужие данные: `resourceId` ищется в БД пространства, чужой → 404.
  - без главного ключа: Пульт стартует, `GET` отдаёт `available:false`, `PUT` → 503 `secrets_unavailable` с понятным текстом, ключ не эхом.
  - ошибка валидации: 400 без эха ключа.
  - не баланс: 400 `not_balance`; занятый ресурс: 409 `resource_taken`; нет подключения при DELETE: 404.
  - ключ наружу: ни в ответах API/`/api/state`, ни в MCP (маршрутов MCP нет).
- `packages/pult/src/server/app.ts`, `config.ts`, `fastify.d.ts` — `PULT_SECRETS_KEY` из окружения, разбор при старте, ключ в список секретов логгера; без переменной сервер поднимается.
- `packages/pult/src/i18n/{types,ru/errors,en/errors}.ts` — сообщение `secretsUnavailable` на двух языках.
- `packages/pult/deploy/.env.example`, `packages/pult/deploy/README.md` — описание `PULT_SECRETS_KEY` и восстановление из копии с тем же главным ключом.
- Тесты: `connections.test.ts`, `api.isolation.test.ts`, `db.migrations.test.ts`.

## Ход работы

- Взят черновик `draft/PULT-61` (cherry-pick `992f2c4`) как основа: миграция, sealed-box, repo, API, тесты. По комментарию Антона в нём падает один тест в `api.isolation.test.ts`, нет документации и полного прогона.
- Починен `api.isolation.test.ts`: фикстура `owner-balance` законно появилась в `/api/state` владельца, ожидание обновлено. `config.test.ts` дополнен новым полем `secretsKey` и тестом чтения `PULT_SECRETS_KEY`.
- Добавлены описания `PULT_SECRETS_KEY` в `packages/pult/deploy/.env.example` и `packages/pult/deploy/README.md` (выкатка + восстановление из копии: нужен тот же ключ, ключ хранить отдельно от копий).
