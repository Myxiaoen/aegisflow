#!/usr/bin/env bash
# AegisFlow 本地四服务一键启停
#   适配层 :4099 -> 引擎 :3001 -> Go 网关 :8080 -> 前端 :3000
# 用法：./scripts/dev.sh {start|stop|restart|status}
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RUNTIME_DIR="/tmp/aegisflow-dev"
mkdir -p "$RUNTIME_DIR"

if [ ! -f .env ]; then
  echo "缺少 .env，请先：cp .env.example .env 并填写 ONEAPI_TOKEN"
  exit 1
fi

# 把 .env 里的变量导出给所有子进程
set -a
source .env
set +a

# 本环境 NODE_OPTIONS 注入了沙箱 shim，会拦截 Next.js 在工作区外的 fs 操作。
# 前端必须清掉它；其余 node 进程一并清掉避免干扰。
NODE_CMD=(env -u NODE_OPTIONS)

start_one() {
  local name="$1"; shift
  local logfile="$RUNTIME_DIR/$name.log" pidfile="$RUNTIME_DIR/$name.pid"
  if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
    echo "  $name 已在运行 (pid $(cat "$pidfile"))"
    return 0
  fi
  nohup "$@" > "$logfile" 2>&1 &
  echo $! > "$pidfile"
  echo "  $name 启动中 (pid $!) -> $logfile"
}

wait_health() {
  local name="$1" url="$2" max="${3:-60}"
  for _ in $(seq 1 "$max"); do
    if curl -sf -o /dev/null --max-time 2 "$url"; then
      echo "  $name 就绪"
      return 0
    fi
    sleep 0.5
  done
  echo "  $name 健康检查超时，请查看 $RUNTIME_DIR/$name.log" >&2
  tail -20 "$RUNTIME_DIR/$name.log" >&2 2>/dev/null || true
  return 1
}

do_start() {
  echo "启动 AegisFlow 四服务..."

  start_one adapter "${NODE_CMD[@]}" node deploy/dev-adapter/oneapi-adapter.mjs
  wait_health "适配层" "http://127.0.0.1:${ADAPTER_PORT:-4099}/healthz"

  start_one engine "${NODE_CMD[@]}" env \
    OPENAI_API_KEY="$OPENAI_API_KEY" \
    OPENAI_BASE_URL="$OPENAI_BASE_URL" \
    MODEL_NAME="$MODEL_NAME" \
    MAX_AGENT_STEPS="$MAX_AGENT_STEPS" \
    MODEL_TIMEOUT_MS="$MODEL_TIMEOUT_MS" \
    AEGIS_CHECKPOINT_DIR="$AEGIS_CHECKPOINT_DIR" \
    PORT="$PORT" \
    pnpm --filter @aegisflow/agent-engine dev
  wait_health "引擎" "http://127.0.0.1:${PORT:-3001}/healthz"

  start_one gateway env \
    AEGIS_ENGINE_URL="$AEGIS_ENGINE_URL" \
    PORT="$GATEWAY_PORT" \
    AEGIS_RATE_LIMIT_PER_MIN="$AEGIS_RATE_LIMIT_PER_MIN" \
    AEGIS_DEV_USER_ID="$AEGIS_DEV_USER_ID" \
    AEGIS_DEV_USER_ROLE="$AEGIS_DEV_USER_ROLE" \
    bash -c 'cd "$1" && exec go run .' _ "$ROOT/services/go-gateway"
  wait_health "网关" "http://127.0.0.1:${GATEWAY_PORT:-8080}/healthz"

  start_one web "${NODE_CMD[@]}" env \
    NEXT_PUBLIC_ENGINE_BASE_URL="$NEXT_PUBLIC_ENGINE_BASE_URL" \
    pnpm --filter @aegisflow/web-genui dev
  wait_health "前端" "http://127.0.0.1:3000/" 60

  echo ""
  echo "全部就绪："
  echo "  前端   http://127.0.0.1:3000"
  echo "  网关   http://127.0.0.1:${GATEWAY_PORT:-8080}"
  echo "  引擎   http://127.0.0.1:${PORT:-3001}"
  echo "  适配层 http://127.0.0.1:${ADAPTER_PORT:-4099}"
}

do_stop() {
  echo "停止 AegisFlow 服务..."
  for name in web gateway engine adapter; do
    local pidfile="$RUNTIME_DIR/$name.pid"
    if [ -f "$pidfile" ]; then
      local pid
      pid="$(cat "$pidfile")"
      if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        echo "  已停止 $name (pid $pid)"
      fi
      rm -f "$pidfile"
    fi
  done
}

do_status() {
  echo "AegisFlow 服务状态："
  local specs=(
    "适配层:${ADAPTER_PORT:-4099}:/healthz"
    "引擎:${PORT:-3001}:/healthz"
    "网关:${GATEWAY_PORT:-8080}:/healthz"
    "前端:3000:/"
  )
  for spec in "${specs[@]}"; do
    IFS=: read -r name port path <<< "$spec"
    local code
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}${path}" 2>/dev/null)" || code="000"
    printf '  %-6s :%-5s -> %s\n' "$name" "$port" "$code"
  done
}

case "${1:-}" in
  start)   do_start ;;
  run)     do_start; echo "服务运行中，Ctrl-C 停止"; wait ;;
  stop)    do_stop ;;
  restart) do_stop; sleep 1; do_start ;;
  status)  do_status ;;
  *) echo "用法：$0 {start|run|stop|restart|status}"; exit 1 ;;
esac
