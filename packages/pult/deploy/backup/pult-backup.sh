#!/bin/sh
# TAS-1360: ежедневная копия базы Пульта. База читается в контейнере через
# VACUUM INTO (node:sqlite), место копий — вне сервера, путь задаётся
# переменной PULT_BACKUP_DIR (в окружении или .env).
set -eu
LC_ALL=C
export LC_ALL

DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
DEPLOY_DIR=${PULT_DEPLOY_DIR:-$(CDPATH='' cd -- "$DIR/.." && pwd)}

die() {
  printf 'pult-backup: %s\n' "$*" >&2
  exit 1
}

env_value() {
  ev_key=$1
  [ -f "$DEPLOY_DIR/.env" ] || return 0
  sed -n "s/^[[:space:]]*${ev_key}=//p" "$DEPLOY_DIR/.env" | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

BACKUP_DIR=${PULT_BACKUP_DIR:-}
if [ -z "$BACKUP_DIR" ]; then
  BACKUP_DIR=$(env_value PULT_BACKUP_DIR)
fi
[ -n "$BACKUP_DIR" ] || die "PULT_BACKUP_DIR не задан — копии должны лежать вне сервера"
[ -d "$BACKUP_DIR" ] || die "каталог копий не найден (внешнее хранилище не смонтировано?): $BACKUP_DIR"

# Каталог-точка монтирования может существовать на корневом диске (его создаёт
# install -d из README), даже когда само внешнее хранилище не поднялось.
# Проверяем именно монтирование: ближайшая точка монтирования для BACKUP_DIR не
# должна быть корнем "/" — иначе копии молча лягут на локальный диск сервера.
if command -v findmnt >/dev/null 2>&1; then
  MOUNT_TARGET=$(findmnt -n -o TARGET -T "$BACKUP_DIR" 2>/dev/null || true)
elif command -v mountpoint >/dev/null 2>&1; then
  MOUNT_TARGET=""
  if mountpoint -q "$BACKUP_DIR" 2>/dev/null; then
    MOUNT_TARGET=$BACKUP_DIR
  fi
else
  die "нечем проверить монтирование внешнего хранилища (нет findmnt/mountpoint): $BACKUP_DIR"
fi
if [ -z "$MOUNT_TARGET" ] || [ "$MOUNT_TARGET" = "/" ]; then
  die "каталог копий не смонтирован (внешнее хранилище не смонтировано?): $BACKUP_DIR"
fi

[ -f "$DEPLOY_DIR/.env" ] || die "нет $DEPLOY_DIR/.env"

# Тот же замок, что у deploy.sh: откат подменяет файл базы, и копия, снятая в
# этот момент, сохранила бы базу новее вернувшейся программы. Файл открываем
# только на чтение: создаёт его deploy.sh, нет файла — выпусков не было.
LOCK_FILE="$DEPLOY_DIR/.deploy.lock"
LOCK_WAIT=${PULT_LOCK_WAIT:-900}
if [ -f "$LOCK_FILE" ] && command -v flock >/dev/null 2>&1; then
  exec 9<"$LOCK_FILE"
  flock -w "$LOCK_WAIT" 9 || die "идёт выпуск, не дождались его конца за ${LOCK_WAIT}с — копия не снята"
fi

cd "$DEPLOY_DIR"
exec docker compose -f "$DEPLOY_DIR/docker-compose.yml" run --rm --no-deps -T \
  -v "$BACKUP_DIR:/backup:rw" \
  -e PULT_DB_PATH=/data/pult.sqlite \
  -e PULT_BACKUP_DIR=/backup \
  pult node /app/packages/pult/dist/server/backup-cli.js
