#!/usr/bin/env bash
# Ciclo de vida de worktrees paralelos en Orca con puertos únicos.
#
# Parametrizado al inicio: para reutilizarlo en otro proyecto (p. ej. certo-trama)
# basta cambiar PROJECT_NAME y los rangos (o exportarlos como variables ORCA_*).
#
# - setup NO instala dependencias: solo calcula puertos deterministas por
#   ORCA_WORKSPACE_NAME (o basename del worktree) y escribe .orca-worktree.env.
#   Es idempotente: si el archivo ya es válido para este nombre, lo conserva.
# - Los comandos dev-*/test-* instalan dependencias solo si faltan (bajo demanda).
# - archive solo detiene procesos que este script inició (PID files
#   .orca-worktree-*.pid); nunca hace pkill por nombre o ruta.
set -euo pipefail

# ---- Parámetros del proyecto (únicos valores a cambiar al reutilizar) ----
PROJECT_NAME="${ORCA_PROJECT_NAME:-certo}"
FE_PORT_MIN="${ORCA_FE_PORT_MIN:-3400}"   # frontend Nuxt
FE_PORT_MAX="${ORCA_FE_PORT_MAX:-3499}"
BE_PORT_MIN="${ORCA_BE_PORT_MIN:-1500}"   # backend Strapi
BE_PORT_MAX="${ORCA_BE_PORT_MAX:-1599}"
FRONTEND_DIR="${ORCA_FRONTEND_DIR:-src/frontend}"  # gestor: pnpm (pnpm-lock.yaml)
BACKEND_DIR="${ORCA_BACKEND_DIR:-src/backend}"     # gestor: npm (package-lock.json)
# --------------------------------------------------------------------------

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.orca-worktree.env"
PID_FE="$ROOT/.orca-worktree-frontend.pid"
PID_BE="$ROOT/.orca-worktree-backend.pid"

# Puerto determinista dentro de [min,max] a partir de una semilla. Si está
# ocupado (bind) o reservado por otro worktree del mismo repo, prueba el siguiente.
pick_port() {
  python3 - "$1" "$2" "$3" "$ROOT" "$4" <<'PY'
import hashlib, os, re, socket, subprocess, sys
seed, pmin, pmax, root, key = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5]
span = pmax - pmin + 1
claimed = set()
try:
    out = subprocess.run(["git", "-C", root, "worktree", "list", "--porcelain"],
                         capture_output=True, text=True, check=True).stdout
    for line in out.splitlines():
        if not line.startswith("worktree "):
            continue
        path = line[9:]
        if os.path.realpath(path) == os.path.realpath(root):
            continue
        try:
            txt = open(os.path.join(path, ".orca-worktree.env")).read()
        except OSError:
            continue
        m = re.search(r'^%s="?(\d+)"?$' % key, txt, re.M)
        if m:
            claimed.add(int(m.group(1)))
except Exception:
    pass
start = int(hashlib.sha256(seed.encode()).hexdigest()[:8], 16) % span
for i in range(span):
    port = pmin + (start + i) % span
    if port in claimed:
        continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            continue
    print(port)
    sys.exit(0)
sys.exit("Sin puerto libre en %d-%d" % (pmin, pmax))
PY
}

in_range() { # valor min max
  [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}

env_is_valid() {
  [ -f "$ENV_FILE" ] || return 1
  local name="$1" ws="" fe="" be="" k v
  while IFS='=' read -r k v; do
    v="${v%\"}"; v="${v#\"}"
    case "$k" in
      ORCA_WORKSPACE_NAME) ws="$v" ;;
      ORCA_FRONTEND_PORT) fe="$v" ;;
      ORCA_BACKEND_PORT) be="$v" ;;
    esac
  done < "$ENV_FILE"
  [ "$ws" = "$name" ] && in_range "$fe" "$FE_PORT_MIN" "$FE_PORT_MAX" && in_range "$be" "$BE_PORT_MIN" "$BE_PORT_MAX"
}

load_env() {
  [ -f "$ENV_FILE" ] || bash "$0" setup >/dev/null
  # shellcheck disable=SC1090
  source "$ENV_FILE"
}

proc_start() { # starttime (campo 22 de /proc/PID/stat); vacío si no existe
  local s
  s="$(cat "/proc/$1/stat" 2>/dev/null)" || return 0
  s="${s##*) }"
  set -- $s
  echo "${20}"
}

# Ejecuta un comando en su propio grupo de procesos, registra "pid starttime"
# en el PID file y limpia al terminar. Reenvía señales al grupo.
run_registered() { # pidfile cmd...
  local pidfile="$1"; shift
  if [ -f "$pidfile" ] && read -r opid ostart < "$pidfile" 2>/dev/null \
     && [ -n "${opid:-}" ] && [ "$(proc_start "$opid")" = "${ostart:-x}" ]; then
    echo "Ya hay un proceso registrado en $(basename "$pidfile") (pid $opid). Ejecuta 'archive' primero." >&2
    exit 1
  fi
  setsid "$@" &
  local pid=$!
  echo "$pid $(proc_start "$pid")" > "$pidfile"
  trap 'kill -TERM -- "-$pid" 2>/dev/null || true' INT TERM
  trap 'rm -f "$pidfile"' EXIT
  local rc=0
  wait "$pid" || rc=$?
  # Si la señal interrumpió wait, espera a que el grupo termine de verdad.
  while kill -0 "$pid" 2>/dev/null; do wait "$pid" 2>/dev/null || sleep 0.2; done
  exit "$rc"
}

# Detiene solo el proceso (y su grupo) registrado en un PID file.
stop_registered() { # pidfile etiqueta
  local pidfile="$1" label="$2" pid start
  [ -f "$pidfile" ] || return 0
  if read -r pid start < "$pidfile" 2>/dev/null && [[ "${pid:-}" =~ ^[0-9]+$ ]] \
     && [ -n "${start:-}" ] && [ "$(proc_start "$pid")" = "$start" ]; then
    # Grupo propio (lo creó setsid): se detiene el grupo; si no, solo el pid.
    local target="$pid"
    [ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$pid" ] && target="-$pid"
    kill -TERM -- "$target" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
    if kill -0 "$pid" 2>/dev/null; then kill -KILL -- "$target" 2>/dev/null || true; fi
    echo "Detenido $label (pid $pid)."
  else
    echo "PID file de $label obsoleto o inválido: no se mata nada."
  fi
  rm -f "$pidfile"
}

require_deps_npm() { [ -d "$ROOT/$BACKEND_DIR/node_modules" ] || npm --prefix "$ROOT/$BACKEND_DIR" ci; }
require_deps_pnpm() { [ -d "$ROOT/$FRONTEND_DIR/node_modules" ] || pnpm --dir "$ROOT/$FRONTEND_DIR" install --frozen-lockfile; }

cmd="${1:-setup}"
case "$cmd" in
  setup)
    cd "$ROOT"
    name="${ORCA_WORKSPACE_NAME:-$(basename "$ROOT")}"
    name="$(printf '%s' "$name" | tr -c 'A-Za-z0-9._-' '_')"
    if env_is_valid "$name"; then
      source "$ENV_FILE"
      echo "$PROJECT_NAME ya preparado ($name) — Frontend :$ORCA_FRONTEND_PORT · Backend :$ORCA_BACKEND_PORT"
      exit 0
    fi
    fe="$(pick_port "$name:fe" "$FE_PORT_MIN" "$FE_PORT_MAX" ORCA_FRONTEND_PORT)"
    be="$(pick_port "$name:be" "$BE_PORT_MIN" "$BE_PORT_MAX" ORCA_BACKEND_PORT)"
    tmp="$(mktemp "$ROOT/.orca-worktree.env.XXXXXX")"
    printf 'ORCA_WORKSPACE_NAME="%s"\nORCA_FRONTEND_PORT="%s"\nORCA_BACKEND_PORT="%s"\n' "$name" "$fe" "$be" > "$tmp"
    mv "$tmp" "$ENV_FILE"
    echo "$PROJECT_NAME preparado ($name) — Frontend :$fe · Backend :$be"
    ;;

  info)
    cd "$ROOT"
    load_env
    cat <<EOF
============================================================
$PROJECT_NAME — worktree: $ORCA_WORKSPACE_NAME
  Frontend Nuxt  reservado: http://127.0.0.1:$ORCA_FRONTEND_PORT  (rango $FE_PORT_MIN-$FE_PORT_MAX)
  Backend Strapi reservado: http://127.0.0.1:$ORCA_BACKEND_PORT  (rango $BE_PORT_MIN-$BE_PORT_MAX)

Comandos (instalan dependencias solo si faltan):
  bash scripts/orca-worktree.sh dev-backend    # Strapi develop
  bash scripts/orca-worktree.sh dev-frontend   # Nuxt dev
  bash scripts/orca-worktree.sh test-backend   # Jest ($BACKEND_DIR)
  bash scripts/orca-worktree.sh test-frontend  # Vitest ($FRONTEND_DIR)
  bash scripts/orca-worktree.sh archive        # detiene solo lo que inició este script
============================================================
EOF
    ;;

  dev-backend)
    cd "$ROOT"
    load_env
    require_deps_npm
    echo "Iniciando Strapi en http://127.0.0.1:$ORCA_BACKEND_PORT (frontend esperado en :$ORCA_FRONTEND_PORT) ..."
    export HOST=127.0.0.1 PORT="$ORCA_BACKEND_PORT" \
      PUBLIC_URL="http://127.0.0.1:$ORCA_BACKEND_PORT" \
      FRONTEND_URL="http://127.0.0.1:$ORCA_FRONTEND_PORT" \
      CORS_ALLOWED_ORIGINS="http://127.0.0.1:$ORCA_FRONTEND_PORT,http://localhost:$ORCA_FRONTEND_PORT"
    run_registered "$PID_BE" npm --prefix "$ROOT/$BACKEND_DIR" run develop
    ;;

  dev-frontend)
    cd "$ROOT"
    load_env
    require_deps_pnpm
    echo "Iniciando Nuxt en http://127.0.0.1:$ORCA_FRONTEND_PORT (API en :$ORCA_BACKEND_PORT) ..."
    export NUXT_PORT="$ORCA_FRONTEND_PORT" PORT="$ORCA_FRONTEND_PORT" \
      NUXT_PUBLIC_API_URL="http://127.0.0.1:$ORCA_BACKEND_PORT" \
      NUXT_PUBLIC_WEBSITE_URL="http://127.0.0.1:$ORCA_FRONTEND_PORT"
    run_registered "$PID_FE" pnpm --dir "$ROOT/$FRONTEND_DIR" run dev --host 127.0.0.1 --port "$ORCA_FRONTEND_PORT"
    ;;

  test-backend)
    cd "$ROOT"
    require_deps_npm
    exec npm --prefix "$ROOT/$BACKEND_DIR" test
    ;;

  test-frontend)
    cd "$ROOT"
    require_deps_pnpm
    exec pnpm --dir "$ROOT/$FRONTEND_DIR" run test:unit
    ;;

  archive)
    stop_registered "$PID_FE" frontend
    stop_registered "$PID_BE" backend
    rm -f "$ENV_FILE"
    echo "Worktree limpiado ($PROJECT_NAME): solo procesos registrados y archivos temporales."
    ;;

  *)
    echo "Uso: $0 {setup|info|dev-frontend|dev-backend|test-backend|test-frontend|archive}" >&2
    exit 1
    ;;
esac
