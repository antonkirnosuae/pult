#!/bin/sh
# Пульт: сборщик остатка баланса из готового JSON-файла замера.
# Обычный POSIX sh; нужны curl и jq.
# Запуск: pult-balance.sh [--version]
# Файл настроек: $PULT_BALANCE_CONF или /etc/pult-balance.conf, права 600.
set -eu
LC_ALL=C
export LC_ALL

VERSION="0.1.0"
DEFAULT_CONF="/etc/pult-balance.conf"

log() {
  printf 'pult-balance: %s\n' "$*" >&2
}

die() {
  log "$*"
  exit 1
}

curl_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

case "${1:-}" in
  --version)
    printf 'pult-balance %s\n' "$VERSION"
    exit 0
    ;;
  '')
    ;;
  *)
    die "неизвестный параметр: $1"
    ;;
esac

command -v jq >/dev/null 2>&1 || die "не найден jq"
command -v curl >/dev/null 2>&1 || die "не найден curl"

conf=${PULT_BALANCE_CONF:-$DEFAULT_CONF}
[ -f "$conf" ] || die "нет файла настроек ${conf}"
[ -r "$conf" ] || die "файл настроек ${conf} недоступен для чтения"

conf_mode=$(stat -c %a -- "$conf" 2>/dev/null || true)
case "$conf_mode" in
  600|400) ;;
  *) die "у файла настроек ${conf} права ${conf_mode:-неизвестны}, нужны 600" ;;
esac

jq -e '
  type == "object" and
  (.url | type == "string" and length > 0 and
    (startswith("http://") or startswith("https://"))) and
  (.file | type == "string" and length > 0) and
  (.key | type == "string" and length > 0 and (test("[[:cntrl:]]") | not))
' "$conf" >/dev/null 2>&1 || die "неверный файл настроек ${conf}"

config_url=$(jq -r '.url' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
measurement_path=$(jq -r '.file' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
key=$(jq -r '.key' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
base_url=${config_url%/}

[ -f "$measurement_path" ] || die "нет файла замера ${measurement_path}"
[ -r "$measurement_path" ] || die "файл замера ${measurement_path} недоступен для чтения"

# В запрос идут только balance и measuredAt; остальные поля файла
# отбрасываются. Ошибка разбора не печатает содержимое файла.
# shellcheck disable=SC2016
payload=$(jq -c '
  def valid_usd:
    (type == "number") and (isinfinite | not) and (. >= 0);
  def valid_time:
    (type == "string")
    and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$");
  if (type == "object") and (.available_usd | valid_usd) and (.measured_at | valid_time) then
    {balance: .available_usd, measuredAt: .measured_at}
  else
    error("bad_measurement")
  end
' "$measurement_path" 2>/dev/null) || die "не удалось разобрать файл замера ${measurement_path}"

# Ключ идёт через stdin: аргументы curl видны всем в списке процессов.
curl_rc=0
http_code=$(printf 'header = "X-Pult-Key: %s"\n' "$(curl_escape "$key")" |
  curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
    -X POST -K - \
    -H "Content-Type: application/json" \
    --data-binary "$payload" \
    "${base_url}/ingest/balance") || curl_rc=$?

if [ "$curl_rc" -ne 0 ]; then
  die "не удалось отправить остаток: ошибка сети или HTTP ${http_code:-нет ответа}"
fi

case "$http_code" in
  2[0-9][0-9])
    log "остаток отправлен"
    ;;
  *)
    die "не удалось отправить остаток: HTTP ${http_code}"
    ;;
esac
