#!/bin/sh
# TAS-1360: выпуск Пульта на сервере по тегу pult-v*. Запускается workflow
# (или руками) из каталога deploy с .env. Скачивает новый образ, поднимает
# compose, ждёт /healthz с версией нового тега; не прошло — возвращает прежнюю
# версию из .pult-version и выходит с ошибкой. Секреты из .env не печатает.
set -eu
LC_ALL=C
export LC_ALL

DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR"

die() {
  printf 'pult-deploy: %s\n' "$*" >&2
  exit 1
}

NEW_VERSION=${1:-}
[ -n "$NEW_VERSION" ] || die "использование: deploy.sh pult-vX.Y.Z"
case "$NEW_VERSION" in
  pult-v*) ;;
  *) die "ожидается тег pult-v*, получено: $NEW_VERSION" ;;
esac
[ -f "$DIR/.env" ] || die "нет .env в $DIR — заполните его по .env.example"

env_value() {
  ev_key=$1
  [ -f "$DIR/.env" ] || return 0
  sed -n "s/^[[:space:]]*${ev_key}=//p" "$DIR/.env" | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

write_env_version() {
  wev_version=$1
  wev_tmp=$(mktemp "$DIR/.env.tmp.XXXXXX")
  chmod 600 "$wev_tmp"
  awk -v version="$wev_version" '
    BEGIN { done = 0 }
    /^[[:space:]]*PULT_VERSION=/ { print "PULT_VERSION=" version; done = 1; next }
    { print }
    END { if (!done) print "PULT_VERSION=" version }
  ' "$DIR/.env" > "$wev_tmp"
  mv "$wev_tmp" "$DIR/.env"
}

write_state() {
  ws_tmp=$(mktemp "$DIR/.pult-version.tmp.XXXXXX")
  printf '%s\n' "$1" > "$ws_tmp"
  mv "$ws_tmp" "$DIR/.pult-version"
}

state_version() {
  if [ -f "$DIR/.pult-version" ]; then
    head -n 1 "$DIR/.pult-version" | tr -d '\r\n'
  fi
}

PUBLIC_URL=$(env_value PULT_PUBLIC_URL)
DOMAIN=$(env_value PULT_DOMAIN)
HEALTH_URL=${PULT_HEALTH_URL:-}
if [ -z "$HEALTH_URL" ]; then
  if [ -n "$PUBLIC_URL" ]; then
    HEALTH_URL="${PUBLIC_URL%/}/healthz"
  elif [ -n "$DOMAIN" ]; then
    HEALTH_URL="https://${DOMAIN}/healthz"
  fi
fi
[ -n "$HEALTH_URL" ] || die "не задан PULT_PUBLIC_URL (или PULT_DOMAIN) — нечем проверить /healthz"

IMAGE_REPO=$(env_value PULT_IMAGE)
[ -n "$IMAGE_REPO" ] || IMAGE_REPO="ghcr.io/ilyasmurov/taskless-pult"

# TAS-1372, TAS-1388: набор баз (pult.sqlite владельца, hub.sqlite и
# spaces/*.sqlite) и последний снимок всего набора лежат в одном томе /data;
# рабочие compose/Caddyfile прошлого успешного выпуска — скрытыми файлами
# рядом (scp-action с маской `*` их не затирает).
DB_PATH=/data/pult.sqlite
SNAPSHOT_PATH=/data/pult.sqlite.snapshot
DB_TOOL="$DIR/pult-db.mjs"
GOOD_COMPOSE="$DIR/.pult-compose.good.yml"
GOOD_CADDY="$DIR/.pult-Caddyfile.good"
SNAPSHOT_READY=no

HEALTH_ATTEMPTS=${PULT_HEALTH_ATTEMPTS:-60}
HEALTH_INTERVAL=${PULT_HEALTH_INTERVAL:-2}
case "$HEALTH_ATTEMPTS" in ''|*[!0-9]*) die "PULT_HEALTH_ATTEMPTS должно быть целым" ;; esac
[ "$HEALTH_ATTEMPTS" -ge 1 ] || die "PULT_HEALTH_ATTEMPTS должно быть >= 1"

health_body() {
  curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null || true
}

wait_healthy() {
  wh_version=$1
  wh_attempt=0
  while [ "$wh_attempt" -lt "$HEALTH_ATTEMPTS" ]; do
    wh_body=$(health_body)
    if printf '%s' "$wh_body" | grep -q '"ok":true' \
      && printf '%s' "$wh_body" | grep -qF "\"version\":\"${wh_version}\""; then
      return 0
    fi
    wh_attempt=$((wh_attempt + 1))
    [ "$wh_attempt" -lt "$HEALTH_ATTEMPTS" ] && sleep "$HEALTH_INTERVAL"
  done
  return 1
}

probe_version() {
  pv_body=$(health_body)
  printf '%s' "$pv_body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

db_tool() {
  [ -f "$DB_TOOL" ] || {
    printf 'pult-deploy: нет %s — нечем снять снимок или вернуть базу\n' "$DB_TOOL" >&2
    return 1
  }
  if [ "$1" = "restore" ]; then
    PULT_VERSION="$NEW_VERSION" docker compose -f "$DIR/docker-compose.yml" run \
      --rm --no-deps -T --user 0:0 --entrypoint node \
      -v "$DB_TOOL:/pult-db.mjs:ro" pult /pult-db.mjs "$@"
  else
    PULT_VERSION="$NEW_VERSION" docker compose -f "$DIR/docker-compose.yml" run \
      --rm --no-deps -T --entrypoint node \
      -v "$DB_TOOL:/pult-db.mjs:ro" pult /pult-db.mjs "$@"
  fi
}

snapshot_db() {
  if ! snap_raw=$(db_tool snapshot "$DB_PATH" "$SNAPSHOT_PATH"); then
    return 1
  fi
  snap_result=$(printf '%s\n' "$snap_raw" | tail -n 1 | tr -d '\r')
  case "$snap_result" in
    none)
      printf 'pult-deploy: базы ещё нет — снимок не нужен\n'
      SNAPSHOT_READY=no
      ;;
    ok)
      printf 'pult-deploy: снимок набора баз снят\n'
      SNAPSHOT_READY=yes
      ;;
    *)
      printf 'pult-deploy: неожиданный ответ снимка базы: %s\n' "$snap_result" >&2
      return 1
      ;;
  esac
}

copy_atomic() {
  ca_src=$1
  ca_dst=$2
  ca_tmp="${ca_dst}.tmp.$$"
  if cp "$ca_src" "$ca_tmp" && mv "$ca_tmp" "$ca_dst"; then
    return 0
  fi
  rm -f "$ca_tmp"
  return 1
}

save_good_config() {
  [ -f "$DIR/docker-compose.yml" ] || {
    printf 'pult-deploy: нет %s для сохранения\n' "$DIR/docker-compose.yml" >&2
    return 1
  }
  [ -f "$DIR/Caddyfile" ] || {
    printf 'pult-deploy: нет %s для сохранения\n' "$DIR/Caddyfile" >&2
    return 1
  }
  copy_atomic "$DIR/docker-compose.yml" "$GOOD_COMPOSE" || return 1
  copy_atomic "$DIR/Caddyfile" "$GOOD_CADDY" || return 1
}

restore_good_config() {
  if [ -f "$GOOD_COMPOSE" ]; then
    if copy_atomic "$GOOD_COMPOSE" "$DIR/docker-compose.yml"; then
      printf 'pult-deploy: возвращён прежний docker-compose.yml\n' >&2
    else
      printf 'pult-deploy: !! не удалось вернуть прежний docker-compose.yml\n' >&2
    fi
  fi
  if [ -f "$GOOD_CADDY" ]; then
    if copy_atomic "$GOOD_CADDY" "$DIR/Caddyfile"; then
      printf 'pult-deploy: возвращён прежний Caddyfile\n' >&2
    else
      printf 'pult-deploy: !! не удалось вернуть прежний Caddyfile\n' >&2
    fi
  fi
}

compose_up() {
  docker compose -f "$DIR/docker-compose.yml" up -d || return 1
  # Caddyfile — bind-mount: `up -d` не пересоздаёт caddy, если изменилось только
  # содержимое файла на диске, а Caddy сам его не перечитывает. reload
  # атомарно применяет новый Caddyfile в работающем контейнере (без простоя).
  cu_attempt=0
  while [ "$cu_attempt" -lt 3 ]; do
    if docker compose -f "$DIR/docker-compose.yml" exec -T caddy \
      caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
      return 0
    fi
    cu_attempt=$((cu_attempt + 1))
    [ "$cu_attempt" -lt 3 ] && sleep 2
  done
  printf 'pult-deploy: caddy не перечитал Caddyfile\n' >&2
  return 1
}

# Параллельный ручной выпуск и выпуск по тегу сериализуем на сервере: оба
# пишут .env/.pult-version, и откат одного не должен затирать успешный выпуск
# другого. Замок держится до выхода процесса (в том числе при ошибке).
LOCK_FILE="$DIR/.deploy.lock"
LOCK_WAIT=${PULT_LOCK_WAIT:-900}
case "$LOCK_WAIT" in ''|*[!0-9]*) die "PULT_LOCK_WAIT должно быть целым" ;; esac
if ! command -v flock >/dev/null 2>&1; then
  printf 'pult-deploy: !! flock не найден, иду без замка — параллельный выпуск ничем не остановлен\n' >&2
elif ! : >>"$LOCK_FILE" 2>/dev/null; then
  printf 'pult-deploy: !! %s не открыть на запись, иду без замка\n' "$LOCK_FILE" >&2
else
  exec 9>>"$LOCK_FILE"
  if flock -w "$LOCK_WAIT" 9; then
    printf 'pult-deploy: замок взят (%s)\n' "$LOCK_FILE"
  else
    die "не дождались окончания другого выпуска за ${LOCK_WAIT}с ($LOCK_FILE) — ничего не тронуто, повторите позже"
  fi
fi

PREV_VERSION=$(state_version)
if [ -z "$PREV_VERSION" ]; then
  PREV_VERSION=$(probe_version || true)
fi

printf 'pult-deploy: новый %s, прежний %s\n' "$NEW_VERSION" "${PREV_VERSION:-нет}"

if ! docker pull "${IMAGE_REPO}:${NEW_VERSION}"; then
  # Новые compose и Caddyfile уже скопированы на сервер. Оставить их рядом со
  # старой версией нельзя: их подхватит перезагрузка или ежедневная копия.
  restore_good_config
  die "не удалось скачать образ ${IMAGE_REPO}:${NEW_VERSION}; работает прежняя версия"
fi

rollback() {
  rb_reason=$1
  if [ -z "$PREV_VERSION" ]; then
    printf 'pult-deploy: %s; прежней версии нет — откатывать некуда\n' "$rb_reason" >&2
    if [ "$SNAPSHOT_READY" = "yes" ]; then
      printf 'pult-deploy: снимок базы до выпуска остался в %s; следующий выпуск его заменит\n' "$SNAPSHOT_PATH" >&2
    fi
    exit 1
  fi
  # Повторный выпуск того же тега тоже откатываем: версия прежняя, но compose,
  # Caddyfile и база могли измениться.
  printf 'pult-deploy: %s; возвращаю %s\n' "$rb_reason" "$PREV_VERSION" >&2
  write_env_version "$PREV_VERSION"
  restore_good_config
  if [ "$SNAPSHOT_READY" = "yes" ]; then
    rb_needs_raw=""
    if rb_needs_raw=$(db_tool needs-restore "$DB_PATH" "$SNAPSHOT_PATH" 2>/dev/null); then
      rb_needs=$(printf '%s\n' "$rb_needs_raw" | tail -n 1 | tr -d '\r')
      case "$rb_needs" in
        yes)
          printf 'pult-deploy: схема базы в наборе новее снимка — останавливаю приложение и возвращаю весь набор\n' >&2
          if docker compose -f "$DIR/docker-compose.yml" stop pult >/dev/null 2>&1; then
            if db_tool restore "$DB_PATH" "$SNAPSHOT_PATH"; then
              printf 'pult-deploy: база возвращена из снимка\n' >&2
            else
              printf 'pult-deploy: !! не удалось вернуть базу из снимка\n' >&2
            fi
          else
            printf 'pult-deploy: !! не удалось остановить pult — базу не трогаю\n' >&2
          fi
          ;;
        no)
          printf 'pult-deploy: схема базы не менялась — базу не трогаю\n' >&2
          ;;
        *)
          printf 'pult-deploy: !! неожиданный ответ проверки снимка: %s — базу не трогаю\n' "$rb_needs" >&2
          ;;
      esac
    else
      printf 'pult-deploy: !! не удалось сверить схему базы со снимком — базу не трогаю\n' >&2
    fi
  else
    # Прежняя версия известна, а базы перед выпуском не было: том потерян или
    # подключён не тот. Сам базу не удаляю — решать, чья она, должен человек.
    printf 'pult-deploy: !! до выпуска базы не было, возвращать нечего. Если её создала %s, прежняя версия может не запуститься: проверьте том и восстановите базу из копии по README\n' "$NEW_VERSION" >&2
  fi
  if compose_up && wait_healthy "$PREV_VERSION"; then
    printf 'pult-deploy: откат на %s подтверждён /healthz\n' "$PREV_VERSION" >&2
  else
    printf 'pult-deploy: откат на %s НЕ подтверждён /healthz — проверьте сервер\n' "$PREV_VERSION" >&2
  fi
  exit 1
}

if ! snapshot_db; then
  restore_good_config
  die "не удалось снять снимок базы — выпуск не начат, работает прежняя версия"
fi

write_env_version "$NEW_VERSION"
if ! compose_up; then
  rollback "compose не поднял новую версию"
fi

if ! wait_healthy "$NEW_VERSION"; then
  rollback "новая версия ${NEW_VERSION} не прошла /healthz"
fi

if ! save_good_config; then
  rollback "не удалось сохранить рабочие compose и Caddyfile"
fi

write_state "$NEW_VERSION"
printf 'pult-deploy: выпущен %s\n' "$NEW_VERSION"
