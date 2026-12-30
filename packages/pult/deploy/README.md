# Пульт: выкатка на сервер

Здесь — всё, чтобы поднять Пульт на чистом сервере и выпускать его по тегу
`pult-v*`: compose из Пульта и Caddy, пример окружения, скрипт выпуска с
откатом, ежедневная копия базы и сторож для другой машины (`ci-runners`).
Секретов в репозитории нет, адрес сервера приходит переменными.

## Чистый сервер → работающий Пульт

Нужен Linux-сервер с Docker Engine и плагином `docker compose`, открытые
порты 80/443 и A-запись домена Пульта на этот сервер.

1. **Deploy-файлы на сервер.** Скопируйте каталог `packages/pult/deploy` в
   `/opt/pult` (дальше workflow обновляет эти же файлы сам):

   ```sh
   scp -r packages/pult/deploy root@<сервер>:/opt/pult
   ```

2. **Окружение.** На сервере создайте `/opt/pult/.env` из примера и заполните
   значения (права `600`):

   ```sh
   cd /opt/pult
   install -m 600 .env.example .env
   ```

   Обязательно: `PULT_DOMAIN`, `ACME_EMAIL`, `PULT_PUBLIC_URL`
   (`https://<домен>`), `PULT_OWNER_SUB`, `PULT_OIDC_CLIENT_ID`,
   `PULT_BACKUP_DIR` (путь на смонтированном хранилище **вне сервера**).
   `PULT_OIDC_CLIENT_SECRET` необязателен: без него Пульт работает как
   публичный клиент с PKCE. `PULT_VERSION` выставляет `deploy.sh`;
   `PULT_IMAGE` по умолчанию `ghcr.io/ilyasmurov/pult`.

   Источники лимитов и балансов: `PULT_TEAMCLAUDE_URL`,
   `PULT_TEAMCLAUDE_API_KEY`, `TIMEWEB_CLOUD_TOKEN`. Без
   `PULT_TEAMCLAUDE_API_KEY` лимиты TeamClaude не опрашиваются, без
   `TIMEWEB_CLOUD_TOKEN` — не опрашиваются лимиты и балансы Timeweb
   владельца. `127.0.0.1` внутри
   контейнера — сам контейнер, а не сервер: для TeamClaude укажите адрес,
   доступный из контейнера (внешний URL или адрес хоста).

   Ключи сервисов (OpenRouter, DeepSeek, Timeweb Cloud): каждый человек может
   подключить свой ключ в карточке баланса. Личный ключ главнее переменной
   окружения: если для ресурса Timeweb подключён личный ключ, обновляется он,
   а `TIMEWEB_CLOUD_TOKEN` этот ресурс не трогает; после отключения личного
   ключа ресурс снова обновляется ключом из окружения. `PULT_SECRETS_KEY` —
   главный ключ
   шифрования, 32 случайных байта в base64 или hex (`openssl rand -base64 32`).
   Без него Пульт запускается, но сохранение ключа сервиса отвечает ошибкой
   «Хранение ключей выключено: на сервере не задан главный ключ
   PULT_SECRETS_KEY», а уже сохранённые подключения не расшифровываются.
   Неверное значение (не 32 байта) роняет запуск с понятной ошибкой, не
   показывая само значение. Ключ — секрет: в журнал и ответы API он не
   попадает. Не меняйте его на ходу: с другим ключом прежние подключения
   перестанут расшифровываться и их придётся ввести заново.

   Тревоги в Telegram: `PULT_TELEGRAM_BOT_TOKEN` — токен бота от `@BotFather`
   (необязательно). С ним в настройках Пульта появляется «Подключить
   Telegram»: человек открывает бота, нажимает «Старт», и тревоги идут ему в
   личный чат. Без токена Telegram недоступен, остальные каналы работают как
   раньше. Токен — секрет: в журнал и ответы API он не попадает.

3. **Первый запуск.** Образ берётся из GHCR по тегу. Опубликуйте первый тег
   `pult-v0.1.0` (см. «Выпуск по тегу» ниже) — workflow сам выложит deploy-файлы
   на сервер, скачает образ, обновит `PULT_VERSION` в `.env`, поднимет compose и
   проверит `/healthz`. Если образ уже есть в GHCR, можно запустить и руками
   (на сервере нужен вход в ghcr.io, см. «Ручной выпуск»):

   ```sh
   cd /opt/pult
   ./deploy.sh pult-v0.1.0
   curl -fsS "https://<домен>/healthz"
   ```

   Ожидается `{"ok":true,"version":"pult-v0.1.0"}` и статус 200. База лежит в
   томе `pult_data` (`/data/pult.sqlite`), контейнер работает не от root.

   Перед поднятием новой версии `deploy.sh` снимает согласованный снимок
   всего набора баз в том же томе: база владельца `/data/pult.sqlite`,
   общий `/data/hub.sqlite` и все `/data/spaces/*.sqlite`. Снимок — каталог
   `/data/pult.sqlite.snapshot/` (хранится только последний), каждая база
   проходит `integrity_check`; если снимок снять не удалось, выпуск не
   начинается. После успешного `/healthz` сохраняются рабочие
   `docker-compose.yml` и `Caddyfile`; при откате возвращаются они, а если
   новая версия успела поднять схему хотя бы одной базы набора
   (`PRAGMA user_version` стал больше, чем в снимке) или набор баз изменился,
   приложение останавливается, и из снимка возвращается **весь набор** —
   либо все базы, либо ни одна: при сбое возврата живые файлы остаются как
   были. У возвращённых баз удаляются `pult.sqlite-wal`/`pult.sqlite-shm`
   (и такие же sidecar-файлы у `hub.sqlite` и `spaces/*.sqlite`), владелец
   сохраняется `10001:10001`. Если схема не менялась, базы не трогаются.

4. **Копии базы раз в сутки.** Каталог `PULT_BACKUP_DIR` должен быть
   смонтированным хранилищем вне сервера, доступным на запись uid `10001`
   (не-root пользователь образа):

   ```sh
   install -d -o 10001 -g 10001 /mnt/pult-backups
   ```

   Установите таймер (запускает `pult-backup.sh` ежедневно в 03:30 UTC):

   ```sh
   chmod 755 /opt/pult/backup/pult-backup.sh
   install -m 644 /opt/pult/backup/pult-backup.service /etc/systemd/system/
   install -m 644 /opt/pult/backup/pult-backup.timer /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now pult-backup.timer
   systemctl start pult-backup.service   # проверочный прогон
   ```

   Скрипт снимает `VACUUM INTO` каждой базы набора (`pult.sqlite`, `hub.sqlite`,
   все `spaces/*.sqlite`) во временные файлы рядом с базами (на локальном
   диске, а не на сетевом хранилище), проверяет `PRAGMA integrity_check`
   каждой и упаковывает набор в tar-архив `pult-<дата>.sqlite` (внутри пути
   `pult.sqlite`, `hub.sqlite`, `spaces/<id>.sqlite`). Если не скопировалась
   или не прошла проверку хотя бы одна база, вся копия считается неудачной,
   а прошлые копии не трогаются. Архив копируется во временное имя на
   хранилище, сверяется размер и переименовывается в готовое имя
   `pult-*.sqlite` — по этой же маске сборщик проверяет свежесть; временные
   файлы убираются и после ошибки. Хранятся 14 последних копий; если внешний
   каталог не смонтирован, скрипт падает и не пишет копии на локальный диск.
   У службы `TimeoutStartSec=30min`.

   **Восстановление всего набора из копии (в том числе на пустом сервере).**
   Остановите Пульт, распакуйте выбранный архив `pult-*.sqlite` в том
   `pult_data`: положите `pult.sqlite` и `hub.sqlite` на место
   `/data/pult.sqlite` и `/data/hub.sqlite`, каталог `spaces` — на место
   `/data/spaces`, удалите старые `-wal`/`-shm` у всех баз, верните владельца
   `10001:10001`, затем поднимите compose и проверьте `/healthz`:

   ```sh
   cd /opt/pult
   docker compose -f docker-compose.yml stop pult || true
   docker compose -f docker-compose.yml run --rm --no-deps -T --user 0:0 \
     --entrypoint sh -v /mnt/pult-backups:/backup:ro pult -c '
       rm -rf /tmp/pult-restore && mkdir -p /tmp/pult-restore &&
       tar -xf /backup/pult-2026-12-26T03-30-00-000Z.sqlite -C /tmp/pult-restore &&
       rm -f /data/pult.sqlite-wal /data/pult.sqlite-shm /data/hub.sqlite-wal /data/hub.sqlite-shm /data/spaces/*.sqlite-wal /data/spaces/*.sqlite-shm &&
       cp /tmp/pult-restore/pult.sqlite /data/pult.sqlite &&
       if [ -f /tmp/pult-restore/hub.sqlite ]; then cp /tmp/pult-restore/hub.sqlite /data/hub.sqlite; fi &&
       rm -rf /data/spaces &&
       if [ -d /tmp/pult-restore/spaces ]; then cp -a /tmp/pult-restore/spaces /data/spaces; fi &&
       chown 10001:10001 /data/pult.sqlite &&
       if [ -f /data/hub.sqlite ]; then chown 10001:10001 /data/hub.sqlite; fi &&
       if [ -d /data/spaces ]; then chown -R 10001:10001 /data/spaces; fi
     '
   docker compose -f docker-compose.yml up -d
   curl -fsS "https://<домен>/healthz"
   ```

   Замените имя `pult-2026-12-26T03-30-00-000Z.sqlite` на выбранную копию из
   `/mnt/pult-backups`. Восстановление меняет только перечисленные файлы
   тома: если распаковка или копирование оборвались, повторите команду целиком.
   Копии, снятые до TAS-1388, — один SQLite-файл, а не tar-архив: такой файл
   кладётся на `/data/pult.sqlite` прежней командой `cp` без `tar -xf`.

   **Главный ключ при восстановлении.** Ключи сервисов лежат в базах только
   шифртекстом, а главный ключ `PULT_SECRETS_KEY` — не в копии баз, а в
   `/opt/pult/.env`. При восстановлении на том же сервере оставьте прежний
   `PULT_SECRETS_KEY` — подключения расшифруются как были. На пустом сервере
   (или после потери `.env`) впишите в `.env` ТОТ ЖЕ ключ, что был до сбоя:
   с другим ключом Пульт поднимется, но сохранённые подключения не
   расшифруются и их придётся ввести заново. Храните `PULT_SECRETS_KEY`
   отдельно от копий баз (например, в менеджере секретов): без него копия
   баз не возвращает ключи сервисов. Если ключ потерян безвозвратно, задайте
   новый `PULT_SECRETS_KEY`, перезапустите Пульт и заново сохраните ключи
   сервисов в интерфейсе.

   **Восстановление одного человека.** Если потеряна база только одного
   пространства, не трогайте остальные: найдите в архиве нужный файл
   `spaces/<id>.sqlite` (список файлов — `tar -tf /backup/pult-*.sqlite`;
   id человека и его пространства видны в `hub.sqlite`, таблица `people`),
   остановите Пульт, положите этот файл на место `/data/spaces/<id>.sqlite`,
   удалите его `-wal`/`-shm` и верните владельца `10001:10001`, затем
   поднимите compose:

   ```sh
   cd /opt/pult
   docker compose -f docker-compose.yml stop pult || true
   docker compose -f docker-compose.yml run --rm --no-deps -T --user 0:0 \
     --entrypoint sh -v /mnt/pult-backups:/backup:ro pult -c '
       rm -rf /tmp/pult-one && mkdir -p /tmp/pult-one &&
       tar -xf /backup/pult-2026-12-26T03-30-00-000Z.sqlite -C /tmp/pult-one spaces/sp_xxxxxxxx.sqlite &&
       rm -f /data/spaces/sp_xxxxxxxx.sqlite-wal /data/spaces/sp_xxxxxxxx.sqlite-shm &&
       cp /tmp/pult-one/spaces/sp_xxxxxxxx.sqlite /data/spaces/sp_xxxxxxxx.sqlite &&
       chown 10001:10001 /data/spaces/sp_xxxxxxxx.sqlite
     '
   docker compose -f docker-compose.yml up -d
   curl -fsS "https://<домен>/healthz"
   ```

   Если у человека база владельца (старое пространство), вместо
   `spaces/sp_xxxxxxxx.sqlite` восстанавливайте файл `pult.sqlite` из архива
   на `/data/pult.sqlite` по той же команде. Если пропал и сам человек в
   `hub.sqlite`, восстановите набор целиком командой выше.

   Если образа Пульта на сервере ещё нет (пустой сервер),
   сначала войдите в ghcr.io тем же способом, что в «Ручной выпуск»:
   `printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u <github-пользователь> --password-stdin`.
   Если на сервере ещё не было выпуска и `PULT_VERSION` в `.env` пуст,
   подставьте тег существующего образа:
   `PULT_VERSION=pult-vX.Y.Z docker compose ...`. После запуска убедитесь, что
   данные на месте, а `/healthz` отвечает `{"ok":true,...}`.

5. **Сборщик на сервере самого Пульта** (чтобы узнавать о провале своей
   копии). Установите сборщик на сервер Пульта под root, взяв команду
   установки с ключом в карточке ресурса «сервер Пульта» (или через
   `POST /api/resources/<id>/builder-key`), и допишите проверку копии в
   `/etc/pult-probe.conf`:

   ```sh
   curl -fsSL https://<домен>/probe/pult-probe.sh | sh -s -- https://<домен> <ключ>
   ```

   ```sh
   # /etc/pult-probe.conf (root)
   backup=pult-backup|/mnt/pult-backups/pult-*.sqlite|26
   ```

   Срок 26 часов — суточная копия в 03:30 UTC плюс запас на задержку таймера.
   Сборщик работает от пользователя `pult-probe` и должен читать каталог
   копий (`chmod 755 /mnt/pult-backups`). Проверка сразу:
   `sudo /usr/local/bin/pult-probe.sh` (или подождать минуту таймера) — в
   замерах появится проверка `pult-backup`, и при пропавшей/старой копии
   Пульт поднимет тревогу.

6. **Сторож на другой машине** (`ci-runners`, не на сервере Пульта).
   Скопируйте `watchdog/pult-watchdog.sh` в `/usr/local/bin/`, юниты — в
   `/etc/systemd/system/`, и создайте `/etc/pult-watchdog.env` (права `600`):

   ```sh
   PULT_URL=https://<домен>
   PULT_WEBHOOK_URL=<входящий вебхук бота канала «Пульт»>
   ```

   ```sh
   install -m 755 watchdog/pult-watchdog.sh /usr/local/bin/pult-watchdog.sh
   install -m 644 watchdog/pult-watchdog.service /etc/systemd/system/
   install -m 644 watchdog/pult-watchdog.timer /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now pult-watchdog.timer
   ```

   Проверка раз в минуту: если `/healthz` не отвечает 5 минут — одно сообщение
   в вебхук; когда снова ответил — одно сообщение о восстановлении. Адрес
   вебхука в журнал не пишется; смотреть журнал: `journalctl -u pult-watchdog`.

## Выпуск по тегу `pult-v*`

```sh
git tag pult-v1.2.3
git push origin pult-v1.2.3
```

Запускается отдельный workflow `.github/workflows/pult-release.yml` на
self-hosted раннере `[self-hosted, deploy]`:

1. собирает `packages/pult/Dockerfile` и пушит образ
   `ghcr.io/ilyasmurov/pult:pult-v1.2.3`;
2. выкладывает `packages/pult/deploy` в `vars.PULT_DIR` (по умолчанию
   `/opt/pult`);
3. на сервере входит в ghcr.io через `--password-stdin` (токен передаётся в
   env SSH-шага, как в `release.yml` Taskless, и не печатается);
4. запускает `deploy.sh pult-v1.2.3`; тот снимает снимок базы, ждёт `/healthz`
   с версией нового тега, а если новая версия не поднялась — возвращает
   прежнюю из `.pult-version`, рабочие compose/Caddyfile и при необходимости
   базу из снимка, и завершает прогон ошибкой.

### Ручной выпуск

Если workflow недоступен, выпуск можно сделать на сервере руками. Токен
передаётся только через stdin и не попадает в аргументы/вывод:

```sh
cd /opt/pult
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u <github-пользователь> --password-stdin
./deploy.sh pult-v1.2.3
```

`GHCR_TOKEN` — токен с правом чтения пакетов (для образа из ghcr.io), задайте
его в окружении или прочитайте `read -rsp 'GHCR_TOKEN: ' GHCR_TOKEN` перед
командой. `deploy.sh` сам скачает образ, снимет снимок базы, поднимет compose
и проверит `/healthz`; при неудаче откатит версию и базу.

Теги `v*` выпускают Taskless и Пульт не трогают; теги `pult-v*` не запускают
выпуск Taskless (`release.yml` слушает `v*`).

Переменные и секреты репозитория для workflow:

| Имя | Тип | Назначение |
|---|---|---|
| `PULT_HOST` | variable | адрес сервера Пульта (IP или домен) |
| `PULT_USER` | variable | SSH-пользователь (по умолчанию `root`) |
| `PULT_DIR` | variable | каталог deploy на сервере (по умолчанию `/opt/pult`) |
| `PULT_SSH_PORT` | variable | SSH-порт (по умолчанию `22`) |
| `PULT_SSH_KEY` | secret | приватный ключ SSH для выпуска |

Файлы `deploy/docker-compose.prod.yml` и `deploy/.env` основного Taskless не
меняются — у Пульта свой compose и свой `.env` на отдельном сервере.
