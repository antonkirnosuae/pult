#!/bin/sh
# Пульт: сборщик оплат подписок из JSON-файла.
# Обычный POSIX sh; нужны curl и jq.
# Запуск: pult-payments.sh [--version]
# Файл настроек: $PULT_PAYMENTS_CONF или /etc/pult-payments.conf, права 600.
set -eu
LC_ALL=C
export LC_ALL

VERSION="0.1.0"
DEFAULT_CONF="/etc/pult-payments.conf"

log() {
  printf 'pult-payments: %s\n' "$*" >&2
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
    printf 'pult-payments %s\n' "$VERSION"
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

conf=${PULT_PAYMENTS_CONF:-$DEFAULT_CONF}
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
  (.payments | type == "string" and length > 0) and
  (.keys | type == "object") and
  ([.keys[] | (type == "string" and length > 0 and (test("[[:cntrl:]]") | not))] | all)
' "$conf" >/dev/null 2>&1 || die "неверный файл настроек ${conf}"

config_url=$(jq -r '.url' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
payments_path=$(jq -r '.payments' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
allowed_names=$(jq -c '.keys | keys' "$conf" 2>/dev/null) || die "неверный файл настроек ${conf}"
base_url=${config_url%/}

[ -f "$payments_path" ] || die "нет файла оплат ${payments_path}"
[ -r "$payments_path" ] || die "файл оплат ${payments_path} недоступен для чтения"

# Разбор и проверка записей. В сообщения об ошибках попадает только номер
# записи и причина, без имени, суммы и дат.
# shellcheck disable=SC2016
result=$(jq -c --argjson allowed "$allowed_names" '
  def valid_date:
    (type == "string")
    and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    and (split("-") | map(tonumber) as [$y, $m, $d]
      | ([31,
          (if (($y % 4 == 0 and $y % 100 != 0) or ($y % 400 == 0)) then 29 else 28 end),
          31, 30, 31, 30, 31, 31, 30, 31, 30, 31][$m - 1]) as $days
      | ($m >= 1 and $m <= 12 and $d >= 1 and $d <= $days));
  def valid_fields:
    (.amount | (type == "number") and (isinfinite | not) and . >= 0)
    and (.currency | (type == "string") and (. == "RUB" or . == "USD" or . == "EUR"))
    and (.paidAt | valid_date)
    and ((has("paidUntil") | not) or (.paidUntil | valid_date));
  if (type != "object" or (.payments | type) != "array") then
    error("bad_shape")
  else
    (.payments | to_entries | map(
      .key as $i | .value as $r
      | (if ($r | type) != "object" then "invalid_fields"
         elif ($r.name | type) != "string" then "invalid_fields"
         elif ($allowed | index($r.name)) == null then "unknown_name"
         elif ($r | valid_fields) then "ok"
         else "invalid_fields" end) as $verdict
      | if $verdict == "ok" then {
          ok: true,
          index: $i,
          record: ({
            index: $i,
            name: $r.name,
            amount: $r.amount,
            currency: $r.currency,
            paidAt: $r.paidAt
          } + (if ($r | has("paidUntil")) then {paidUntil: $r.paidUntil} else {} end))
        } else {
          ok: false,
          index: $i,
          reason: $verdict
        } end
    ))
    | {
        skipped: [ .[] | select(.ok | not) | {index, reason} ],
        latest: (
          reduce (.[] | select(.ok) | .record) as $rec
            ({};
             if (.[$rec.name] == null or $rec.paidAt >= .[$rec.name].paidAt)
             then .[$rec.name] = $rec
             else .
             end)
          | [ .[] ]
        )
      }
  end
' "$payments_path" 2>/dev/null) || die "не удалось разобрать файл оплат ${payments_path}"

skipped_lines=$(printf '%s' "$result" | jq -r '
  .skipped[]
  | "запись \(.index + 1): "
    + (if .reason == "unknown_name" then "неизвестное имя — пропущена"
       else "неверные поля — пропущена" end)
' 2>/dev/null) || die "не удалось разобрать файл оплат ${payments_path}"
if [ -n "$skipped_lines" ]; then
  while IFS= read -r message; do
    log "$message"
  done <<EOF
$skipped_lines
EOF
fi

latest_lines=$(printf '%s' "$result" | jq -c '.latest[]' 2>/dev/null) ||
  die "не удалось разобрать файл оплат ${payments_path}"

failed=0
if [ -n "$latest_lines" ]; then
  while IFS= read -r line; do
    idx=$(printf '%s' "$line" | jq -r '.index' 2>/dev/null) || idx=0
    name=$(printf '%s' "$line" | jq -r '.name' 2>/dev/null) || name=""
    payload=$(printf '%s' "$line" | jq -c '
      {amount, currency, paidAt}
      + (if has("paidUntil") then {paidUntil} else {} end)
    ' 2>/dev/null) || payload=""
    if [ -z "$name" ] || [ -z "$payload" ]; then
      failed=1
      log "не удалось подготовить оплату (запись $((idx + 1)))"
      continue
    fi
    key=$(jq -er --arg name "$name" '.keys[$name]' "$conf" 2>/dev/null) || key=""
    if [ -z "$key" ]; then
      failed=1
      log "не найден ключ для записи $((idx + 1))"
      continue
    fi

    # Ключ идёт через stdin: аргументы curl видны всем в списке процессов.
    curl_rc=0
    http_code=$(printf 'header = "X-Pult-Key: %s"\n' "$(curl_escape "$key")" |
      curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
        -X POST -K - \
        -H "Content-Type: application/json" \
        --data-binary "$payload" \
        "${base_url}/ingest/payment") || curl_rc=$?

    if [ "$curl_rc" -ne 0 ]; then
      failed=1
      log "не удалось отправить оплату (запись $((idx + 1))): ошибка сети или HTTP ${http_code:-нет ответа}"
    else
      case "$http_code" in
        2[0-9][0-9])
          log "оплата отправлена (запись $((idx + 1)))"
          ;;
        *)
          failed=1
          log "не удалось отправить оплату (запись $((idx + 1))): HTTP ${http_code}"
          ;;
      esac
    fi
  done <<EOF
$latest_lines
EOF
fi

[ "$failed" -eq 0 ] || exit 1
