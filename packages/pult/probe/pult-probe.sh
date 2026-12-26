#!/bin/sh
# Пульт: сборщик замеров сервера.
# Обычный POSIX sh; нужны curl и стандартные утилиты Ubuntu/Debian.
# Запуск: pult-probe.sh [--version] [--remove]
# Установка: sh -s -- <адрес Пульта> <ключ> [--docker]
# --docker (только root): считать контейнеры. Группа docker равна правам root,
# поэтому без флага сборщик её не получает и шлёт containers: null.
set -eu
LC_ALL=C
export LC_ALL

VERSION="0.1.0"
DEFAULT_CONF="/etc/pult-probe.conf"

log() {
  printf 'pult-probe: %s\n' "$*" >&2
}

die() {
  log "$*"
  exit 1
}

run_timeout() {
  rt_seconds=$1
  shift
  if command -v timeout >/dev/null 2>&1; then
    # -k: если команда не реагирует на TERM (зависший NFS), добить через 2 с.
    timeout -k 2 "$rt_seconds" "$@"
  else
    "$@"
  fi
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

systemd_running() {
  [ -d "${PULT_PROBE_ROOT:-}/run/systemd/system" ]
}

config_path() {
  if [ -n "${PULT_PROBE_CONF:-}" ]; then
    printf '%s\n' "$PULT_PROBE_CONF"
  elif [ -f "$DEFAULT_CONF" ]; then
    printf '%s\n' "$DEFAULT_CONF"
  elif [ -n "${HOME:-}" ] && [ -f "$HOME/.config/pult-probe.conf" ]; then
    printf '%s\n' "$HOME/.config/pult-probe.conf"
  else
    printf '%s\n' "$DEFAULT_CONF"
  fi
}

CHECK_ERROR=""

# Общий запас времени на проверки из конфига: запуск целиком должен
# укладываться в TimeoutStartSec=120 юнита. Когда запас кончился, оставшиеся
# проверки не запускаются и получают ту же ошибку, что и зависшая копия.
CHECKS_BUDGET=45
CHECKS_DEADLINE=0
BUDGET_LEFT=0

budget_left() {
  bl_now=$(date +%s)
  if [ "$CHECKS_DEADLINE" -le 0 ]; then
    BUDGET_LEFT=0
    return 0
  fi
  bl_left=$((CHECKS_DEADLINE - bl_now))
  if [ "$bl_left" -lt 0 ]; then
    bl_left=0
  fi
  BUDGET_LEFT=$bl_left
}

# Видит ли сборщик каталог копий. Он работает не от root, и файл в закрытом
# каталоге неотличим от пропавшего, а это разные беды.
can_see_dir() {
  cs_dir=$(dirname -- "$1")
  if [ -d "$cs_dir" ]; then
    [ -r "$cs_dir" ] && [ -x "$cs_dir" ]
    return
  fi
  while [ ! -d "$cs_dir" ] && [ "$cs_dir" != "/" ] && [ "$cs_dir" != "." ]; do
    cs_dir=$(dirname -- "$cs_dir")
  done
  [ -x "$cs_dir" ]
}

# Вся проверка одной копии, включая раскрытие маски, выполняется в дочернем
# процессе (см. check_backup), чтобы зависший NFS не подвесил весь сборщик.
# Печатает OK, PENDING или ERR <текст> и всегда выходит с кодом 0.
check_backup_worker() {
  cbw_pattern=$1
  cbw_hours=$2
  case "$cbw_hours" in
    ''|*[!0-9]*)
      printf 'ERR %s\n' "неверный срок в конфиге"
      return 0
      ;;
  esac
  cbw_now=$(date +%s)
  cbw_newest=""
  cbw_newest_mtime=0
  cbw_had_fresh=no
  cbw_old_ifs=$IFS
  IFS=''
  # Здесь нужна подстановка маски пути, а не один литерал.
  # shellcheck disable=SC2086
  for cbw_file in $cbw_pattern; do
    if [ -f "$cbw_file" ]; then
      cbw_mtime=$(stat -c %Y -- "$cbw_file" 2>/dev/null || printf '0')
      case "$cbw_mtime" in
        ''|*[!0-9]*) cbw_mtime=0 ;;
      esac
      # Файл, изменённый меньше 2 минут назад, ещё пишется (pg_dump > файл
      # сначала создаёт пустой файл): не считаем его готовой копией.
      if [ $((cbw_now - cbw_mtime)) -lt 120 ]; then
        cbw_had_fresh=yes
        continue
      fi
      if [ -z "$cbw_newest" ] || [ "$cbw_mtime" -gt "$cbw_newest_mtime" ]; then
        cbw_newest=$cbw_file
        cbw_newest_mtime=$cbw_mtime
      fi
    fi
  done
  IFS=$cbw_old_ifs
  if [ -z "$cbw_newest" ]; then
    if [ "$cbw_had_fresh" = yes ]; then
      printf 'PENDING\n'
      return 0
    fi
    if can_see_dir "$cbw_pattern"; then
      printf 'ERR %s\n' "файл не найден"
    else
      printf 'ERR %s\n' "у сборщика нет доступа к каталогу копий"
    fi
    return 0
  fi
  cbw_size=$(stat -c %s -- "$cbw_newest" 2>/dev/null || printf '0')
  case "$cbw_size" in
    ''|*[!0-9]*) cbw_size=0 ;;
  esac
  if [ "$cbw_size" -le 0 ]; then
    printf 'ERR %s\n' "файл пустой"
    return 0
  fi
  cbw_limit=$((cbw_hours * 3600))
  cbw_age=$((cbw_now - cbw_newest_mtime))
  if [ "$cbw_age" -gt "$cbw_limit" ]; then
    printf 'ERR %s\n' "файл старше ${cbw_hours} ч"
    return 0
  fi
  printf 'OK\n'
  return 0
}

check_backup() {
  cb_pattern=$1
  cb_hours=$2
  CHECK_ERROR=""
  case "$cb_hours" in
    ''|*[!0-9]*)
      CHECK_ERROR="неверный срок в конфиге"
      return 1
      ;;
  esac
  budget_left
  if [ "$BUDGET_LEFT" -le 0 ]; then
    # Очередь до этой копии не дошла: это не ошибка, прежний итог остаётся.
    CHECK_ERROR=""
    return 2
  fi
  cb_timeout=10
  if [ "$BUDGET_LEFT" -lt "$cb_timeout" ]; then
    cb_timeout=$BUDGET_LEFT
  fi
  cb_out=""
  cb_rc=0
  cb_out=$(run_timeout "$cb_timeout" sh "$0" --backup-worker "$cb_pattern" "$cb_hours" 2>/dev/null) || cb_rc=$?
  if [ "$cb_rc" -ne 0 ] || [ -z "$cb_out" ]; then
    CHECK_ERROR="каталог копий не отвечает"
    return 1
  fi
  case "$cb_out" in
    OK) return 0 ;;
    PENDING)
      CHECK_ERROR=""
      return 2
      ;;
    'ERR '*)
      CHECK_ERROR=${cb_out#ERR }
      return 1
      ;;
    *)
      CHECK_ERROR="каталог копий не отвечает"
      return 1
      ;;
  esac
}

# Свойство службы из ответа systemctl show (строки Ключ=значение): systemd
# выводит их в своём порядке, поэтому ищем по ключу.
unit_prop() {
  printf '%s\n' "$cu_out" | sed -n "s/^$1=//p" | head -n 1
}

# 0 — в порядке, 1 — не прошла, 2 — судить рано (прежний результат остаётся).
check_unit() {
  cu_service=$1
  CHECK_ERROR=""
  budget_left
  if [ "$BUDGET_LEFT" -le 0 ]; then
    return 2
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    CHECK_ERROR="systemctl недоступен"
    return 1
  fi
  # Все свойства одним вызовом: семь отдельных могли ждать 35 с, а поле,
  # не успевшее прийти, было неотличимо от пустого и давало «в порядке».
  cu_timeout=5
  if [ "$BUDGET_LEFT" -lt "$cu_timeout" ]; then
    cu_timeout=$BUDGET_LEFT
  fi
  cu_rc=0
  cu_out=$(run_timeout "$cu_timeout" systemctl show \
    -p LoadState -p ActiveState -p Result -p ExecMainStatus \
    -p ExecMainExitTimestamp -p Type -p TriggeredBy \
    "$cu_service" 2>/dev/null) || cu_rc=$?
  if [ "$cu_rc" -ne 0 ]; then
    # Предел обрезан общим запасом: служба ни при чём, судить рано.
    if [ "$cu_timeout" -lt 5 ]; then
      case "$cu_rc" in
        124|137) return 2 ;;
      esac
    fi
    CHECK_ERROR="systemctl не отвечает"
    return 1
  fi
  cu_load=$(unit_prop LoadState)
  cu_active=$(unit_prop ActiveState)
  if [ -z "$cu_load" ] || [ -z "$cu_active" ]; then
    CHECK_ERROR="systemctl не отвечает"
    return 1
  fi
  cu_result=$(unit_prop Result)
  cu_status=$(unit_prop ExecMainStatus)
  cu_exit=$(unit_prop ExecMainExitTimestamp)
  cu_type=$(unit_prop Type)
  cu_trigger=$(unit_prop TriggeredBy)
  if [ "$cu_load" != "loaded" ]; then
    CHECK_ERROR="служба ${cu_service}: ${cu_load}"
    return 1
  fi
  case "$cu_active" in
    active|reloading) return 0 ;;
    failed)
      CHECK_ERROR="служба ${cu_service}: ${cu_result:-нет данных}/${cu_status:-нет кода}"
      return 1
      ;;
  esac
  # Разовая служба (oneshot или по таймеру) между запусками стоит — это норма.
  # Постоянная обязана работать: остановленная с кодом 0 тоже поломка.
  cu_once=no
  [ "$cu_type" = "oneshot" ] && cu_once=yes
  case "$cu_trigger" in
    *.timer*) cu_once=yes ;;
  esac
  if [ "$cu_once" = "no" ]; then
    CHECK_ERROR="служба ${cu_service} не работает: ${cu_active}"
    return 1
  fi
  case "$cu_active" in
    activating|deactivating)
      CHECK_ERROR="служба ${cu_service}: выполняется"
      return 2
      ;;
  esac
  if [ "$cu_result" != "success" ] || [ "$cu_status" != "0" ]; then
    CHECK_ERROR="служба ${cu_service}: ${cu_result:-нет данных}/${cu_status:-нет кода}"
    return 1
  fi
  if [ -z "$cu_exit" ]; then
    # После перезагрузки systemd забывает прошлый запуск: судить пока не по чему.
    CHECK_ERROR="служба ${cu_service}: ещё не запускалась"
    return 2
  fi
  return 0
}

check_connect() {
  cc_target=$1
  CHECK_ERROR=""
  budget_left
  if [ "$BUDGET_LEFT" -le 0 ]; then
    return 2
  fi
  cc_host=${cc_target%:*}
  cc_port=${cc_target##*:}
  if [ "$cc_host" = "$cc_target" ] || [ -z "$cc_host" ] || [ -z "$cc_port" ]; then
    CHECK_ERROR="неверный адрес"
    return 1
  fi
  case "$cc_port" in
    *[!0-9]*)
      CHECK_ERROR="неверный порт"
      return 1
      ;;
  esac
  cc_timeout=5
  if [ "$BUDGET_LEFT" -lt "$cc_timeout" ]; then
    cc_timeout=$BUDGET_LEFT
  fi
  if command -v bash >/dev/null 2>&1; then
    # shellcheck disable=SC2016
    if run_timeout "$cc_timeout" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$cc_host" "$cc_port" >/dev/null 2>&1; then
      return 0
    fi
    budget_left
    if [ "$BUDGET_LEFT" -le 0 ]; then return 2; fi
    CHECK_ERROR="соединение не открылось"
    return 1
  fi
  if command -v nc >/dev/null 2>&1; then
    if run_timeout "$cc_timeout" nc -z -w "$cc_timeout" "$cc_host" "$cc_port" >/dev/null 2>&1; then
      return 0
    fi
    budget_left
    if [ "$BUDGET_LEFT" -le 0 ]; then return 2; fi
    CHECK_ERROR="соединение не открылось"
    return 1
  fi
  cc_rc=0
  run_timeout "$cc_timeout" curl -sS --connect-timeout "$cc_timeout" --max-time "$cc_timeout" -o /dev/null \
    "http://${cc_host}:${cc_port}/" >/dev/null 2>&1 || cc_rc=$?
  case "$cc_rc" in
    0|52|56) return 0 ;;
  esac
  budget_left
  if [ "$BUDGET_LEFT" -le 0 ]; then return 2; fi
  CHECK_ERROR="соединение не открылось"
  return 1
}

checks_json=""

append_check() {
  ac_kind=$1
  ac_name=$2
  ac_ok=$3
  ac_error=$4
  ac_pending=""
  if [ "$ac_ok" = "pending" ]; then
    ac_ok=false
    ac_pending=',"pending":true'
  fi
  ac_json=$(printf '{"kind":"%s","name":"%s","ok":%s' \
    "$ac_kind" "$(json_escape "$ac_name")" "$ac_ok")
  if [ "$ac_ok" = "false" ] && [ -n "$ac_error" ]; then
    ac_json="${ac_json},\"error\":\"$(json_escape "$ac_error")\""
  fi
  ac_json="${ac_json}${ac_pending}}"
  if [ -z "$checks_json" ]; then
    checks_json=$ac_json
  else
    checks_json="${checks_json},${ac_json}"
  fi
}

parse_config() {
  pc_conf=$1
  [ -f "$pc_conf" ] || return 0
  while IFS= read -r pc_line || [ -n "$pc_line" ]; do
    pc_line=$(printf '%s' "$pc_line" | tr -d '\r')
    case "$pc_line" in
      ''|'#'*) continue ;;
    esac
    pc_key=${pc_line%%=*}
    pc_value=${pc_line#*=}
    case "$pc_key" in
      url|address)
        config_url=$pc_value
        ;;
      key)
        config_key=$pc_value
        ;;
      backup)
        pc_name=${pc_value%%|*}
        pc_rest=${pc_value#*|}
        pc_path=${pc_rest%%|*}
        pc_hours=${pc_rest#*|}
        [ -n "$pc_name" ] || pc_name=$pc_path
        pc_rc=0
        check_backup "$pc_path" "$pc_hours" || pc_rc=$?
        case "$pc_rc" in
          0) append_check backup "$pc_name" true "" ;;
          2) append_check backup "$pc_name" pending "" ;;
          *) append_check backup "$pc_name" false "$CHECK_ERROR" ;;
        esac
        ;;
      unit)
        pc_name=${pc_value%%|*}
        pc_service=${pc_value#*|}
        [ -n "$pc_name" ] || pc_name=$pc_service
        pc_rc=0
        check_unit "$pc_service" || pc_rc=$?
        case "$pc_rc" in
          0) append_check unit "$pc_name" true "" ;;
          2) append_check unit "$pc_name" pending "$CHECK_ERROR" ;;
          *) append_check unit "$pc_name" false "$CHECK_ERROR" ;;
        esac
        ;;
      connect)
        pc_name=${pc_value%%|*}
        pc_target=${pc_value#*|}
        [ -n "$pc_name" ] || pc_name=$pc_target
        pc_rc=0
        check_connect "$pc_target" || pc_rc=$?
        case "$pc_rc" in
          0) append_check connection "$pc_name" true "" ;;
          2) append_check connection "$pc_name" pending "" ;;
          *) append_check connection "$pc_name" false "$CHECK_ERROR" ;;
        esac
        ;;
    esac
  done < "$pc_conf"
}

write_config() {
  wc_conf=$1
  wc_url=$2
  wc_key=$3
  mkdir -p "$(dirname "$wc_conf")"
  wc_tmp="${wc_conf}.tmp.$$"
  # В файле ключ: до chmod после установки его не должны прочесть другие.
  wc_umask=$(umask)
  umask 077
  : > "$wc_tmp"
  umask "$wc_umask"
  if [ -f "$wc_conf" ]; then
    while IFS= read -r wc_line || [ -n "$wc_line" ]; do
      wc_line=$(printf '%s' "$wc_line" | tr -d '\r')
      case "$wc_line" in
        url=*|address=*|key=*) continue ;;
      esac
      printf '%s\n' "$wc_line" >> "$wc_tmp"
    done < "$wc_conf"
  fi
  printf 'url=%s\nkey=%s\n' "$wc_url" "$wc_key" >> "$wc_tmp"
  mv "$wc_tmp" "$wc_conf"
}

fetch_script() {
  fs_url=$1
  fs_dest=$2
  fs_tmp="${fs_dest}.tmp.$$"
  mkdir -p "$(dirname "$fs_dest")"
  if ! curl -fsSL --max-time 20 "${fs_url}/probe/pult-probe.sh" -o "$fs_tmp"; then
    rm -f "$fs_tmp"
    die "не удалось скачать сборщик с ${fs_url}/probe/pult-probe.sh"
  fi
  chmod 0755 "$fs_tmp"
  mv "$fs_tmp" "$fs_dest"
}

fetch_probe_file() {
  fp_url=$1
  fp_name=$2
  fp_dest=$3
  fp_tmp="${fp_dest}.tmp.$$"
  mkdir -p "$(dirname "$fp_dest")"
  if ! curl -fsSL --max-time 20 "${fp_url}/probe/${fp_name}" -o "$fp_tmp"; then
    rm -f "$fp_tmp"
    die "не удалось скачать ${fp_name} с ${fp_url}/probe/${fp_name}"
  fi
  mv "$fp_tmp" "$fp_dest"
}

render_service_unit() {
  rsu_template=$1
  rsu_dest=$2
  rsu_user=$3
  rsu_group=$4
  rsu_env=$5
  rsu_exec=$6
  rsu_sandbox=$7
  rsu_tmp="${rsu_dest}.tmp.$$"
  while IFS= read -r rsu_line || [ -n "$rsu_line" ]; do
    case "$rsu_line" in
      '@PULT_SANDBOX@')
        # ProtectSystem/PrivateTmp только для root-службы: в пользовательском
        # systemd ProtectSystem требует непривилегированных namespace (226/NAMESPACE).
        if [ "$rsu_sandbox" = yes ]; then
          printf 'ProtectSystem=strict\nPrivateTmp=yes\n'
        else
          printf '#\n'
        fi
        ;;
      '@PULT_USER@')
        if [ -n "$rsu_user" ]; then printf '%s\n' "$rsu_user"; else printf '#\n'; fi
        ;;
      '@PULT_GROUP@')
        if [ -n "$rsu_group" ]; then printf '%s\n' "$rsu_group"; else printf '#\n'; fi
        ;;
      '@PULT_ENV@')
        if [ -n "$rsu_env" ]; then printf '%s\n' "$rsu_env"; else printf '#\n'; fi
        ;;
      ExecStart=@PULT_EXEC@)
        printf 'ExecStart=%s\n' "$rsu_exec"
        ;;
      *)
        printf '%s\n' "$rsu_line"
        ;;
    esac
  done < "$rsu_template" > "$rsu_tmp"
  chmod 0644 "$rsu_tmp" 2>/dev/null || true
  mv "$rsu_tmp" "$rsu_dest"
}

remove_from_docker() {
  rfd_groups=$(id -Gn pult-probe 2>/dev/null || true)
  if [ -n "$rfd_groups" ]; then
    case " $rfd_groups " in
      *" docker "*) ;;
      *) return 0 ;;
    esac
  fi
  if command -v gpasswd >/dev/null 2>&1 &&
    gpasswd -d pult-probe docker >/dev/null 2>&1; then
    return 0
  fi
  if command -v deluser >/dev/null 2>&1 &&
    deluser pult-probe docker >/dev/null 2>&1; then
    return 0
  fi
  if command -v usermod >/dev/null 2>&1; then
    rfd_new=""
    for rfd_group in $rfd_groups; do
      [ "$rfd_group" = docker ] && continue
      if [ -z "$rfd_new" ]; then
        rfd_new=$rfd_group
      else
        rfd_new="${rfd_new},${rfd_group}"
      fi
    done
    if [ -n "$rfd_new" ]; then
      if usermod -G "$rfd_new" pult-probe >/dev/null 2>&1; then
        return 0
      fi
    elif usermod -rG docker pult-probe >/dev/null 2>&1; then
      return 0
    fi
  fi
  log "не удалось убрать pult-probe из группы docker"
}

install_root() {
  ir_url=$1
  ir_key=$2
  ir_docker=$3
  ir_root=${PULT_PROBE_ROOT:-}
  ir_root=${ir_root%/}
  ir_created_marker="${ir_root}/etc/pult-probe.created-user"
  ir_owned=no
  if [ -f "$ir_created_marker" ]; then
    ir_owned=yes
  fi
  if ! id -u pult-probe >/dev/null 2>&1; then
    if command -v groupadd >/dev/null 2>&1; then
      groupadd --system pult-probe 2>/dev/null || true
    fi
    if command -v useradd >/dev/null 2>&1; then
      if getent group pult-probe >/dev/null 2>&1; then
        useradd --system --gid pult-probe --no-create-home --home-dir /nonexistent \
          --shell /usr/sbin/nologin pult-probe 2>/dev/null ||
          useradd --system --gid pult-probe --no-create-home --home-dir /nonexistent \
            --shell /bin/false pult-probe 2>/dev/null || true
      else
        useradd --system --no-create-home --home-dir /nonexistent \
          --shell /usr/sbin/nologin pult-probe 2>/dev/null ||
          useradd --system --no-create-home --home-dir /nonexistent \
            --shell /bin/false pult-probe 2>/dev/null || true
      fi
    fi
    if id -u pult-probe >/dev/null 2>&1; then
      # Запоминаем, что пользователь создан нашим установщиком: только тогда
      # переустановка без --docker вправе забрать у него группу docker.
      ir_owned=yes
      mkdir -p "$(dirname "$ir_created_marker")"
      printf 'created\n' > "$ir_created_marker" 2>/dev/null || true
    fi
  fi
  ir_group=pult-probe
  if id -u pult-probe >/dev/null 2>&1; then
    ir_group=$(id -gn pult-probe 2>/dev/null || printf 'pult-probe')
    if [ "$ir_docker" = yes ] && getent group docker >/dev/null 2>&1; then
      if command -v usermod >/dev/null 2>&1; then
        if ! usermod -aG docker pult-probe 2>/dev/null; then
          log "не удалось добавить pult-probe в группу docker — containers не соберутся"
        fi
      elif command -v gpasswd >/dev/null 2>&1; then
        if ! gpasswd -a pult-probe docker >/dev/null 2>&1; then
          log "не удалось добавить pult-probe в группу docker — containers не соберутся"
        fi
      else
        log "нет usermod/gpasswd — не удалось добавить pult-probe в группу docker"
      fi
    elif [ "$ir_docker" = no ] && [ "$ir_owned" = yes ] &&
      getent group docker >/dev/null 2>&1; then
      remove_from_docker
    fi
  fi
  fetch_script "$ir_url" "${ir_root}/usr/local/bin/pult-probe.sh"
  write_config "${ir_root}/etc/pult-probe.conf" "$ir_url" "$ir_key"
  if id -u pult-probe >/dev/null 2>&1; then
    chown root:"$ir_group" "${ir_root}/etc/pult-probe.conf" 2>/dev/null || true
    chmod 0640 "${ir_root}/etc/pult-probe.conf" 2>/dev/null || true
  fi
  ir_units="${ir_root}/etc/systemd/system"
  mkdir -p "$ir_units"
  ir_service_tpl="${ir_units}/.pult-probe.service.tpl.$$"
  fetch_probe_file "$ir_url" "pult-probe.service" "$ir_service_tpl"
  render_service_unit "$ir_service_tpl" "${ir_units}/pult-probe.service" \
    "User=pult-probe" "Group=${ir_group}" "" "/usr/local/bin/pult-probe.sh" "yes"
  rm -f "$ir_service_tpl"
  fetch_probe_file "$ir_url" "pult-probe.timer" "${ir_units}/pult-probe.timer"
  chmod 0644 "${ir_units}/pult-probe.timer" 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1 && systemd_running; then
    systemctl daemon-reload
    systemctl enable --now pult-probe.timer
  else
    log "systemd не запущен — служба установлена, но не включена"
  fi
  printf 'Пульт: сборщик установлен (пользователь pult-probe, /etc/pult-probe.conf)\n'
}

install_user() {
  iu_url=$1
  iu_key=$2
  iu_home=${HOME:-}
  [ -n "$iu_home" ] || die "HOME не задан"
  iu_bin="$iu_home/.local/bin/pult-probe.sh"
  iu_conf="$iu_home/.config/pult-probe.conf"
  iu_units="$iu_home/.config/systemd/user"
  fetch_script "$iu_url" "$iu_bin"
  write_config "$iu_conf" "$iu_url" "$iu_key"
  chmod 0600 "$iu_conf" 2>/dev/null || true
  mkdir -p "$iu_units"
  iu_service_tpl="${iu_units}/.pult-probe.service.tpl.$$"
  fetch_probe_file "$iu_url" "pult-probe.service" "$iu_service_tpl"
  render_service_unit "$iu_service_tpl" "${iu_units}/pult-probe.service" \
    "" "" "Environment=\"PULT_PROBE_CONF=${iu_conf}\"" "\"${iu_bin}\"" "no"
  rm -f "$iu_service_tpl"
  fetch_probe_file "$iu_url" "pult-probe.timer" "${iu_units}/pult-probe.timer"
  chmod 0644 "${iu_units}/pult-probe.timer" 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1 && systemd_running &&
    run_timeout 3 systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload
    systemctl --user enable --now pult-probe.timer
    iu_user=$(id -un 2>/dev/null || true)
    if [ -n "$iu_user" ] && command -v loginctl >/dev/null 2>&1 &&
      loginctl enable-linger "$iu_user" >/dev/null 2>&1; then
      :
    else
      log "не удалось включить linger для ${iu_user:-пользователя} — таймер остановится после выхода; для службы на сервере установите под root"
    fi
  else
    log "пользовательский systemd недоступен — служба установлена, но не включена"
  fi
  printf 'Пульт: сборщик установлен (%s, %s)\n' "$iu_bin" "$iu_conf"
}

remove_all() {
  if [ "$(id -u)" -eq 0 ]; then
    rr_root=${PULT_PROBE_ROOT:-}
    rr_root=${rr_root%/}
    if command -v systemctl >/dev/null 2>&1 && systemd_running; then
      systemctl disable --now pult-probe.timer >/dev/null 2>&1 || true
    fi
    rm -f "${rr_root}/etc/systemd/system/pult-probe.service" \
      "${rr_root}/etc/systemd/system/pult-probe.timer" \
      "${rr_root}/usr/local/bin/pult-probe.sh" \
      "${rr_root}/etc/pult-probe.conf" \
      "${rr_root}/etc/pult-probe.created-user"
    if command -v systemctl >/dev/null 2>&1 && systemd_running; then
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    if id -u pult-probe >/dev/null 2>&1; then
      userdel pult-probe >/dev/null 2>&1 || true
    fi
    if getent group pult-probe >/dev/null 2>&1; then
      groupdel pult-probe >/dev/null 2>&1 || true
    fi
    printf 'Пульт: сборщик удалён\n'
    return 0
  fi
  ru_home=${HOME:-}
  [ -n "$ru_home" ] || die "HOME не задан"
  if command -v systemctl >/dev/null 2>&1 && systemd_running &&
    run_timeout 3 systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user disable --now pult-probe.timer >/dev/null 2>&1 || true
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -f "$ru_home/.config/systemd/user/pult-probe.service" \
    "$ru_home/.config/systemd/user/pult-probe.timer" \
    "$ru_home/.local/bin/pult-probe.sh" \
    "$ru_home/.config/pult-probe.conf"
  printf 'Пульт: сборщик удалён\n'
}

collect() {
  config_url=${PULT_PROBE_URL:-}
  config_key=${PULT_PROBE_KEY:-}
  CHECKS_DEADLINE=$(( $(date +%s) + CHECKS_BUDGET ))
  conf=$(config_path)
  parse_config "$conf"
  if [ -n "${PULT_PROBE_URL:-}" ]; then config_url=$PULT_PROBE_URL; fi
  if [ -n "${PULT_PROBE_KEY:-}" ]; then config_key=$PULT_PROBE_KEY; fi
  [ -n "$config_url" ] || die "не задан адрес Пульта (url= в ${conf})"
  [ -n "$config_key" ] || die "не задан ключ сборщика (key= в ${conf})"
  base_url=${config_url%/}

  cs1=$(awk '/^cpu / { total=$2+$3+$4+$5+$6+$7+$8+$9; idle=$5+$6; print total, idle; exit }' /proc/stat)
  sleep 5
  cs2=$(awk '/^cpu / { total=$2+$3+$4+$5+$6+$7+$8+$9; idle=$5+$6; print total, idle; exit }' /proc/stat)
  cpu_percent=$(awk -v a="$cs1" -v b="$cs2" 'BEGIN {
    split(a, x, " "); split(b, y, " ");
    dt = y[1] - x[1]; di = y[2] - x[2];
    if (dt <= 0) { printf "0.0"; exit }
    p = (dt - di) * 100 / dt;
    if (p < 0) p = 0;
    if (p > 100) p = 100;
    printf "%.1f", p;
  }')

  mem_total_kb=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)
  mem_avail_kb=$(awk '/^MemAvailable:/ { print $2; exit }' /proc/meminfo)
  if [ -z "$mem_avail_kb" ]; then
    mem_avail_kb=$(awk '/^MemFree:/ { free=$2 } /^Buffers:/ { buf=$2 } /^Cached:/ { cache=$2 } END { print free+buf+cache }' /proc/meminfo)
  fi
  mem_total_kb=${mem_total_kb:-0}
  mem_avail_kb=${mem_avail_kb:-0}
  mem_used_kb=$((mem_total_kb - mem_avail_kb))
  if [ "$mem_used_kb" -lt 0 ]; then mem_used_kb=0; fi
  memory_total_gb=$(awk -v kb="$mem_total_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')
  memory_used_gb=$(awk -v kb="$mem_used_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')

  cpu_count_json="null"
  cpu_count=$(awk '/^processor[[:space:]]*:/ { n++ } END { if (n > 0) print n }' /proc/cpuinfo 2>/dev/null || true)
  case "$cpu_count" in
    ''|*[!0-9]*) ;;
    *) cpu_count_json=$cpu_count ;;
  esac

  # Корень запрашиваем отдельно: зависший посторонний mount (мёртвый NFS/CIFS)
  # не должен лишать замер корня и обнулять активную тревогу по диску.
  root_df_out=$(run_timeout 5 df -PkT / 2>/dev/null || true)

  # Остальные настоящие точки монтирования берём из /proc/mounts и опрашиваем
  # по одной под таймаутом: сетевые и псевдо-ФС отсеиваются по типу до df,
  # а зависший локальный раздел не мешает остальным.
  mount_points=$(awk '
    function skip_type(t) {
      if (t == "") return 0;
      if (t ~ /^(tmpfs|devtmpfs|overlay|squashfs|efivarfs|proc|sysfs|devpts|cgroup2?|pstore|securityfs|debugfs|tracefs|configfs|fusectl|mqueue|hugetlbfs|binfmt_misc|autofs|rpc_pipefs|nsfs|ramfs)$/) return 1;
      if (t ~ /^(nfs.*|cifs|smb.*|sshfs|glusterfs|ceph|9p|afs|ncpfs|coda|davfs.*)$/) return 1;
      if (t ~ /^fuse\./ || t ~ /^[^\/]*:/ || t ~ /^\/\//) return 1;
      return 0;
    }
    {
      type = $3;
      if (skip_type(type)) next;
      mount = $2;
      gsub(/\\040/, " ", mount);
      gsub(/\\011/, "\t", mount);
      gsub(/\\012/, "\n", mount);
      gsub(/\\134/, "\\", mount);
      if (mount == "/" || mount ~ /^\/boot/) next;
      if (!seen[mount]++) print $1 "\t" mount;
    }
  ' /proc/mounts 2>/dev/null || true)

  df_canon=""
  add_df_rows() {
    [ -n "$1" ] || return 0
    rows=$(printf '%s\n' "$1" | awk '
      function rest_after(line, n,   s, i) {
        s = line;
        for (i = 0; i < n; i++) sub(/^[ \t]*[^ \t]+[ \t]+/, "", s);
        return s;
      }
      NR == 1 {
        typed = ($0 ~ /(^|[ \t])Type([ \t]|$)/);
        next;
      }
      {
        if (typed) { dev=$1; type=$2; total=$3; avail=$5; cap=$6; mount=rest_after($0, 6) }
        else { dev=$1; type=$1; total=$2; avail=$4; cap=$5; mount=rest_after($0, 5) }
        if (total !~ /^[0-9]+$/ || avail !~ /^[0-9]+$/) next;
        p = cap; sub(/%$/, "", p);
        if (p !~ /^[0-9]+([.][0-9]+)?$/) next;
        print dev "\t" type "\t" total "\t" avail "\t" p "\t" mount;
      }
    ')
    [ -n "$rows" ] || return 0
    if [ -z "$df_canon" ]; then
      df_canon=$rows
    else
      df_canon="${df_canon}
${rows}"
    fi
  }

  add_unknown_row() {
    row=$(printf '%s\t__unknown__\tnull\tnull\tnull\t%s' "$1" "$2")
    if [ -z "$df_canon" ]; then
      df_canon=$row
    else
      df_canon="${df_canon}
${row}"
    fi
  }

  add_df_rows "$root_df_out"
  tab=$(printf '\t')
  while IFS=$tab read -r mount_dev mount_point; do
    [ -n "$mount_point" ] || continue
    if mount_out=$(run_timeout 3 df -PkT "$mount_point" 2>/dev/null); then
      add_df_rows "$mount_out"
    else
      # Диск не ответил (df упал или завис): оставляем его в списке с null-полями,
      # чтобы сервер знал «неизвестно» про этот диск и не снимал его тревогу,
      # а остальные диски при этом считались как обычно.
      add_unknown_row "$mount_dev" "$mount_point"
    fi
  done <<EOF
$mount_points
EOF

  root_row=$(printf '%s\n' "$root_df_out" | awk '
    function rest_after(line, n,   s, i) {
      s = line;
      for (i = 0; i < n; i++) sub(/^[ \t]*[^ \t]+[ \t]+/, "", s);
      return s;
    }
    NR == 1 {
      typed = ($0 ~ /(^|[ \t])Type([ \t]|$)/);
      next;
    }
    {
      if (typed) { total=$3; avail=$5; cap=$6; mount=rest_after($0, 6) }
      else { total=$2; avail=$4; cap=$5; mount=rest_after($0, 5) }
      if (mount != "/") next;
      p = cap; sub(/%$/, "", p);
      if (total !~ /^[0-9]+$/ || avail !~ /^[0-9]+$/ || p !~ /^[0-9]+([.][0-9]+)?$/) next;
      print total "\t" avail "\t" p;
      exit;
    }
  ' || true)
  disk_total_kb=""
  disk_avail_kb=""
  disk_percent=""
  if [ -n "$root_row" ]; then
    # Поля разбора df: всего, доступно, процент.
    # shellcheck disable=SC2086
    set -- $root_row
    disk_total_kb=${1:-}
    disk_avail_kb=${2:-}
    disk_percent=${3:-}
  fi
  disk_percent=${disk_percent:-0}
  disk_percent_json="null"

  # Нет данных по корню (df упал или завис) — не выдаём 0 % за факт:
  # diskPercent:null и disks:null говорят «неизвестно», активные тревоги не снимаются.
  disks_json="null"
  if [ -n "$root_row" ]; then
    disk_percent_json=$disk_percent
    disks_json="[]"
    if [ -n "$df_canon" ]; then
      disk_lines=$(printf '%s\n' "$df_canon" | awk -F '\t' '
        function skip_type(t) {
          if (t == "") return 0;
          if (t ~ /^(tmpfs|devtmpfs|overlay|squashfs|efivarfs|proc|sysfs|devpts|cgroup2?|pstore|securityfs|debugfs|tracefs|configfs|fusectl|mqueue|hugetlbfs|binfmt_misc|autofs|rpc_pipefs|nsfs|ramfs)$/) return 1;
          if (t ~ /^(nfs.*|cifs|smb.*|sshfs|glusterfs|ceph|9p|afs|ncpfs|coda|davfs.*)$/) return 1;
          if (t ~ /^fuse\./ || t ~ /^[^\/]*:/ || t ~ /^\/\//) return 1;
          return 0;
        }
        {
          dev=$1; type=$2; total=$3; avail=$4; p=$5; mount=$6;
          if (skip_type(type)) next;
          if (mount ~ /^\/boot/) next;
          if (!(dev in seen)) {
            seen[dev] = 1;
            order[++n] = dev;
            keep_total[dev] = total;
            keep_avail[dev] = avail;
            keep_pct[dev] = p;
            keep_mount[dev] = mount;
          } else if (length(mount) < length(keep_mount[dev]) ||
            (length(mount) == length(keep_mount[dev]) && mount < keep_mount[dev])) {
            keep_total[dev] = total;
            keep_avail[dev] = avail;
            keep_pct[dev] = p;
            keep_mount[dev] = mount;
          }
        }
        END {
          limit = n < 16 ? n : 16;
          for (i = 1; i <= limit; i++) {
            d = order[i];
            print keep_total[d] "\t" keep_avail[d] "\t" keep_pct[d] "\t" keep_mount[d];
          }
        }
      ' || true)
      disk_items=""
      while IFS=$tab read -r d_total_kb d_avail_kb d_percent d_mount; do
        [ -n "$d_mount" ] || continue
        if [ "$d_total_kb" = "null" ] && [ "$d_avail_kb" = "null" ] && [ "$d_percent" = "null" ]; then
          d_json=$(printf '{"mount":"%s","totalGb":null,"freeGb":null,"percent":null}' \
            "$(json_escape "$d_mount")")
        else
          d_total_gb=$(awk -v kb="$d_total_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')
          d_free_gb=$(awk -v kb="$d_avail_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')
          d_json=$(printf '{"mount":"%s","totalGb":%s,"freeGb":%s,"percent":%s}' \
            "$(json_escape "$d_mount")" "$d_total_gb" "$d_free_gb" "$d_percent")
        fi
        if [ -z "$disk_items" ]; then
          disk_items=$d_json
        else
          disk_items="${disk_items},${d_json}"
        fi
      done <<EOF
$disk_lines
EOF
      if [ -n "$disk_items" ]; then
        disks_json="[${disk_items}]"
      fi
    fi
  fi

  disk_total_json="null"
  case "$disk_total_kb" in
    ''|*[!0-9]*) ;;
    *)
      disk_total_gb=$(awk -v kb="$disk_total_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')
      disk_total_json=$disk_total_gb
      ;;
  esac
  disk_free_json="null"
  case "$disk_avail_kb" in
    ''|*[!0-9]*) ;;
    *)
      disk_free_gb=$(awk -v kb="$disk_avail_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')
      disk_free_json=$disk_free_gb
      ;;
  esac

  containers_json="null"
  if command -v docker >/dev/null 2>&1; then
    if docker_out=$(run_timeout 5 docker ps -q 2>/dev/null); then
      if [ -z "$docker_out" ]; then
        containers_json=0
      else
        containers_count=$(printf '%s\n' "$docker_out" | wc -l | tr -d ' ')
        containers_json=$containers_count
      fi
    fi
  fi

  btime=$(awk '/^btime / { print $2; exit }' /proc/stat)
  started_json="null"
  if [ -n "$btime" ]; then
    started_iso=$(date -u -d "@$btime" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)
    if [ -n "$started_iso" ]; then
      started_json="\"$started_iso\""
    fi
  fi

  if [ -e /run/reboot-required ] || [ -e /var/run/reboot-required ]; then
    reboot_json=true
  else
    reboot_json=false
  fi

  failed_services_json="[]"
  if command -v systemctl >/dev/null 2>&1 && systemd_running; then
    fs_list=$(run_timeout 5 systemctl --failed --no-legend --plain --no-pager 2>/dev/null | awk 'NF { print $1 }' || true)
    if [ -n "$fs_list" ]; then
      fs_items=""
      # Список systemd — по одному имени юнита на строку.
      # shellcheck disable=SC2086
      for fs_unit in $fs_list; do
        case "$fs_unit" in
          *.service|*.mount|*.socket|*.target|*.timer|*.scope|*.path|*.slice|*.device|*.swap|*.automount) ;;
          *) continue ;;
        esac
        fs_json="\"$(json_escape "$fs_unit")\""
        if [ -z "$fs_items" ]; then
          fs_items=$fs_json
        else
          fs_items="${fs_items},${fs_json}"
        fi
      done
      if [ -n "$fs_items" ]; then
        failed_services_json="[${fs_items}]"
      fi
    fi
  fi

  payload=$(printf '{"measurement":{"cpuPercent":%s,"memoryUsedGb":%s,"memoryTotalGb":%s,"diskPercent":%s,"cpuCount":%s,"diskTotalGb":%s,"diskFreeGb":%s,"disks":%s,"containers":%s,"startedAt":%s,"rebootPending":%s,"failedServices":%s},"checks":[%s]}' \
    "$cpu_percent" "$memory_used_gb" "$memory_total_gb" "$disk_percent_json" \
    "$cpu_count_json" "$disk_total_json" "$disk_free_json" "$disks_json" \
    "$containers_json" "$started_json" "$reboot_json" "$failed_services_json" "$checks_json")

  # Ключ идёт через stdin: аргументы curl видны всем в списке процессов.
  if ! printf 'header = "X-Pult-Key: %s"\n' "$(json_escape "$config_key")" |
    curl -fsS --max-time 15 -X POST -K - \
    -H "Content-Type: application/json" \
    --data-binary "$payload" \
    "${base_url}/ingest" >/dev/null 2>&1; then
    log "не удалось отправить замер на ${base_url}/ingest"
    exit 1
  fi
}

case "${1:-}" in
  --version)
    printf 'pult-probe %s\n' "$VERSION"
    exit 0
    ;;
  --remove)
    remove_all
    exit 0
    ;;
  --backup-worker)
    shift
    check_backup_worker "$1" "$2"
    exit 0
    ;;
esac

if [ "$#" -ge 2 ] && [ "${1#-}" = "$1" ] && [ "${2#-}" = "$2" ]; then
  install_url=${1%/}
  [ -n "$install_url" ] || die "не задан адрес Пульта"
  [ -n "$2" ] || die "не задан ключ сборщика"
  install_docker=no
  case "${3:-}" in
    '') ;;
    --docker) install_docker=yes ;;
    *) die "неизвестный параметр установки: $3" ;;
  esac
  if [ "$(id -u)" -eq 0 ]; then
    install_root "$install_url" "$2" "$install_docker"
  else
    if [ "$install_docker" = yes ]; then
      log "--docker действует только при установке под root"
    fi
    install_user "$install_url" "$2"
  fi
  exit 0
fi

collect
