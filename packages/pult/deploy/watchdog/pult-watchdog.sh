#!/bin/sh
# TAS-1360: сторож Пульта на другой машине (ci-runners).
# Тикает по systemd-таймеру раз в минуту. /healthz не отвечает 5 минут —
# одно сообщение в вебхук; снова отвечает — одно сообщение о восстановлении.
# Адрес вебхука (секрет tlhook_...) не печатается в журнал и не пишется в state.
set -eu
LC_ALL=C
export LC_ALL

STATE_DIR=${PULT_WATCHDOG_STATE_DIR:-/var/lib/pult-watchdog}
STATE_FILE="$STATE_DIR/state"
AFTER_SECONDS=${PULT_WATCHDOG_AFTER_SECONDS:-300}
HEALTH_TIMEOUT=${PULT_WATCHDOG_TIMEOUT:-5}

log() {
  # Только имена переменных и статусы, без значений URL.
  printf 'pult-watchdog: %s\n' "$*" >&2
}

case "$AFTER_SECONDS" in
  ''|*[!0-9]*) log "PULT_WATCHDOG_AFTER_SECONDS должно быть целым"; exit 1 ;;
esac

HEALTH_URL=${PULT_HEALTH_URL:-}
if [ -z "$HEALTH_URL" ] && [ -n "${PULT_URL:-}" ]; then
  HEALTH_URL="${PULT_URL%/}/healthz"
fi
[ -n "$HEALTH_URL" ] || { log "не задан PULT_URL или PULT_HEALTH_URL"; exit 1; }

WEBHOOK_URL=${PULT_WEBHOOK_URL:-}
[ -n "$WEBHOOK_URL" ] || { log "не задан PULT_WEBHOOK_URL"; exit 1; }

mkdir -p "$STATE_DIR"
umask 077

now=$(date +%s)

health_ok() {
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$HEALTH_TIMEOUT" "$HEALTH_URL" 2>/dev/null || printf '000')
  [ "$code" = "200" ]
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

# plural N одна две пять: форма слова для числа.
plural() {
  case "$1" in
    *1[1-4]) printf '%s' "$4" ;;
    *1) printf '%s' "$2" ;;
    *[2-4]) printf '%s' "$3" ;;
    *) printf '%s' "$4" ;;
  esac
}

# Секунды словами: «40 секунд», «12 минут», «2 часа 5 минут».
duration() {
  if [ "$1" -lt 60 ]; then
    printf '%s %s' "$1" "$(plural "$1" секунду секунды секунд)"
    return 0
  fi
  du_min=$(($1 / 60))
  du_hours=$((du_min / 60))
  du_min=$((du_min % 60))
  if [ "$du_hours" -gt 0 ]; then
    printf '%s %s' "$du_hours" "$(plural "$du_hours" час часа часов)"
    [ "$du_min" -gt 0 ] || return 0
    printf ' '
  fi
  printf '%s %s' "$du_min" "$(plural "$du_min" минуту минуты минут)"
}

send_webhook() {
  sw_title=$1
  sw_text=$2
  sw_level=$3
  sw_dedup=$4
  sw_payload=$(printf '{"title":"%s","text":"%s","level":"%s","link":{"url":"%s","label":"Открыть Пульт"},"dedupKey":"%s"}' \
    "$(json_escape "$sw_title")" "$(json_escape "$sw_text")" "$sw_level" \
    "$(json_escape "${PULT_URL:-$HEALTH_URL}")" "$(json_escape "$sw_dedup")")
  sw_code=$(printf '%s' "$sw_payload" | curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
    -X POST -H 'Content-Type: application/json' --data-binary @- "$WEBHOOK_URL" 2>/dev/null \
    || printf '000')
  case "$sw_code" in
    2??) return 0 ;;
    *) log "вебхук не принял сообщение (HTTP ${sw_code})"; return 1 ;;
  esac
}

# state: строка "first_failure=<epoch> notified=0|1"
state_first=""
state_notified=""
if [ -f "$STATE_FILE" ]; then
  state_first=$(sed -n 's/^first_failure=//p' "$STATE_FILE" | head -n 1)
  state_notified=$(sed -n 's/^notified=//p' "$STATE_FILE" | head -n 1)
fi

write_state() {
  ws_first=$1
  ws_notified=$2
  tmp="$STATE_DIR/.state.tmp.$$"
  printf 'first_failure=%s\nnotified=%s\n' "$ws_first" "$ws_notified" > "$tmp"
  mv "$tmp" "$STATE_FILE"
}

clear_state() {
  rm -f "$STATE_FILE"
}

if health_ok; then
  if [ -f "$STATE_FILE" ]; then
    if [ "$state_notified" = "1" ]; then
      up_text="Ответ на /healthz снова приходит."
      case "$state_first" in
        ''|*[!0-9]*) ;;
        *) [ "$now" -lt "$state_first" ] || up_text="Не отвечал $(duration $((now - state_first)))." ;;
      esac
      if send_webhook "Пульт снова отвечает" "$up_text" "success" "pult-watchdog:up"; then
        log "Пульт восстановился, сообщение отправлено"
        clear_state
      else
        log "Пульт отвечает, но сообщение о восстановлении не ушло — повторю"
      fi
    else
      log "Пульт отвечает; короткая пропажа (< 5 минут), сообщений не шлю"
      clear_state
    fi
  fi
  exit 0
fi

# Не отвечает.
if [ ! -f "$STATE_FILE" ]; then
  write_state "$now" "0"
  log "первый сбой /healthz, жду ${AFTER_SECONDS} с"
  exit 0
fi

case "$state_first" in
  ''|*[!0-9]*) state_first=$now; write_state "$state_first" "0" ;;
esac

elapsed=$((now - state_first))
if [ "$elapsed" -lt 0 ]; then
  elapsed=0
fi

if [ "$state_notified" != "1" ] && [ "$elapsed" -ge "$AFTER_SECONDS" ]; then
  if send_webhook "Пульт не отвечает" "Нет ответа на /healthz уже $(duration "$elapsed")." "error" "pult-watchdog:down"; then
    write_state "$state_first" "1"
    log "сообщение о сбое отправлено"
  else
    log "сообщение о сбое не ушло — повторю на следующем тике"
  fi
fi
exit 0
