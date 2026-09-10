#!/usr/bin/env bash
# CI-125: `docker login` — с ретраем на сетевых обрывах.
#
#   printf '%s' "$GHCR_TOKEN" | \
#     bash deploy/docker-login-with-retry.sh ghcr.io -u "$GITHUB_ACTOR" --password-stdin
#
# Аргументы после реестра уходят в `docker login` как есть (как у самого
# `docker login <реестр> [флаги]`). Пароль — со stdin, ОДИН раз, дальше
# обёртка сама скармливает его каждой попытке (см. «Про --password-stdin»).
#
# ── Зачем ────────────────────────────────────────────────────────────────────
# CI-раннер (Москва, AS29182) теряет TCP:443 до ghcr.io короткими окнами —
# по замеру в задаче около 20 секунд, DNS/ICMP/остальная сеть при этом живы.
# `docker login` в build-images и build-*-image.yml звался ОДНОЙ попыткой:
# флап на этой секунде красил всю джобу до какой-либо полезной работы.
#
# Ретраем закрывается ровно ЭТОТ случай (build-images, build-base-image.yml,
# build-e2e-image.yml, release.yml/build — явный шаг `docker login` в нашем
# `run:`). Джобу `e2e` он не чинит: там образ тянет САМ раннер через
# job-level `container:` ДО первого нашего шага — обернуть ретраем нечего,
# для неё лекарство другое (зеркало в ci-cache-registry, см. PR).
#
# ── Числа: 6 попыток × 25с потолок + 15с пауза = ~225с в худшем случае ───────
# Единственный сетевой вызов здесь — сам `docker login` (HTTP-эндпоинт
# авторизации, не скачивание слоёв), поэтому в отличие от pnpm-install долгих
# полезных попыток внутри не бывает: зависшая попытка почти наверняка означает
# сетевой обрыв, а не "ещё качает". `timeout` заворачивает КАЖДУЮ попытку в
# потолок в 25с — иначе TCP на уровне ОС может висеть на SYN гораздо дольше
# самого флапа, и без внешнего потолка ретраи считать было бы нечем.
#   6 попыток × 25с потолок + 5 пауз × 15с = 225с суммарного окна ожидания.
#
# Числа НЕ из замера в задаче (20с) — из живых прогонов на самой этой правке
# (CI-125, workflow_dispatch build-e2e-image.yml на боксе):
#   run 34458158792 — обрыв пережит на 4-й попытке, ~76с суммарно (было 4/10с);
#   run 34459080651 — на тех же 4 попытках/10с обрыв НЕ пережит (~91с) — джоба
#                      упала, ретрая не хватило;
#   run 34459320761 (после правки на 6/15с) — обрыв пережит на 2-й попытке.
# Реальный флап регулярно превышает 20-секундный замер из задачи — 130с
# (4×25+3×10) оказалось МАЛО на практике, отсюда 225с с бóльшим запасом.
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "❌ Использование: docker-login-with-retry.sh <реестр> [флаги docker login...] (пароль — со stdin)" >&2
  exit 2
fi

ATTEMPTS="${DOCKER_LOGIN_ATTEMPTS:-6}"
DELAY="${DOCKER_LOGIN_RETRY_DELAY:-15}"
TIMEOUT="${DOCKER_LOGIN_TIMEOUT:-25}"

# Тот же довод, что в pnpm-install-with-retry.sh: нечисловой/нулевой ATTEMPTS
# дал бы `seq` пустой список, цикл не выполнился бы ни разу, и скрипт вышел бы
# нулём, ни разу не позвав `docker login`, — то есть «успех» логина, которого
# не было.
case "$ATTEMPTS" in
  ''|*[!0-9]*) ATTEMPTS_OK=no ;;
  *)           [ "$ATTEMPTS" -ge 1 ] && ATTEMPTS_OK=yes || ATTEMPTS_OK=no ;;
esac
if [ "$ATTEMPTS_OK" != "yes" ]; then
  echo "❌ DOCKER_LOGIN_ATTEMPTS должно быть целым числом ≥ 1, а пришло «$ATTEMPTS». Login не запускался." >&2
  exit 2
fi

# Про --password-stdin: stdin читается ОДИН раз, а нам может понадобиться
# несколько попыток. Забираем пароль в переменную процесса (не экспортируем —
# в `ps`/окружение дочерних команд она не попадает) и на каждую попытку отдаём
# его заново через `printf | docker login`, ровно как звал бы вызывающий код.
password="$(cat)"

# Фатальное — НЕ повторяем: неверный токен/логин не лечится ожиданием. Домен
# `docker login` куда уже pnpm install — один HTTP-эндпоинт авторизации,
# поэтому deny-list, а не allow-list: всё, что не входит сюда (включая наш
# собственный `timeout`-килл, exit 124), считаем сетевым и ретраим. Обратная
# от pnpm-install философия (там закрытый allow-list на сеть) оправдана уже
# сокращением поверхности отказа — здесь либо "прошло", либо "не пустили"
# (credentials), либо "не достучались" (сеть), третьего почти не бывает.
FATAL_ERRORS='unauthorized|denied:|incorrect username or password|no basic auth credentials'

for attempt in $(seq 1 "$ATTEMPTS"); do
  echo "── docker login $1, попытка $attempt из $ATTEMPTS (потолок ${TIMEOUT}с) ──"

  log="$(mktemp)"
  set +e
  printf '%s' "$password" | timeout "$TIMEOUT" docker login "$@" > "$log" 2>&1
  code=$?
  set -e
  cat "$log"

  if [ "$code" -eq 0 ]; then
    rm -f "$log"
    if [ "$attempt" -gt 1 ]; then
      echo "⚠️  docker login встал только с попытки $attempt из $ATTEMPTS — сеть до $1 флапает (CI-125)."
    else
      echo "✅ docker login прошёл с первой попытки."
    fi
    exit 0
  fi

  fatal="$(grep -oEi "$FATAL_ERRORS" "$log" | head -n1 || true)"
  rm -f "$log"
  if [ -n "$fatal" ]; then
    echo "❌ docker login $1: отказ по credentials ($fatal) — повтор не поможет (код $code). Попыток сделано: $attempt из $ATTEMPTS." >&2
    exit "$code"
  fi

  if [ "$attempt" -eq "$ATTEMPTS" ]; then
    echo "❌ docker login $1: все попытки ($ATTEMPTS) оборвались на сети (код $code, включая возможный timeout=124). Известная беда бокса (CI-125): перезапусти джобу." >&2
    exit "$code"
  fi

  echo "⚠️  Сетевой обрыв до $1 (CI-125, код $code). Жду ${DELAY}с и повторяю — попытка $((attempt + 1)) из $ATTEMPTS."
  sleep "$DELAY"
done

# Досюда не доходим: каждая ветка цикла завершается exit'ом. Страховка на
# случай, если однажды дойдём, — молчаливый ноль отсюда значил бы «login
# прошёл» про login, которого не было.
echo "❌ docker login: цикл ретраев кончился, не вынеся решения (ATTEMPTS=$ATTEMPTS). Это баг обёртки." >&2
exit 1
