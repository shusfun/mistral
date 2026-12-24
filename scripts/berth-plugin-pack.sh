#!/usr/bin/env sh
set -eu

REPO_ROOT="$(git rev-parse --show-toplevel)"
STAGE_DIR="${STAGE_DIR:-$REPO_ROOT/dist/berth-plugin/stage/mistral}"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/dist/berth-plugin/out}"
STREAM="${BERTH_PLUGIN_STREAM:-local:mistral}"
GOOS_TARGET="${GOOS_TARGET:-darwin}"

if [ -z "${GOARCH_TARGET:-}" ]; then
  MACHINE="$(uname -m)"
  case "$MACHINE" in
    arm64|aarch64) GOARCH_TARGET="arm64" ;;
    x86_64|amd64) GOARCH_TARGET="amd64" ;;
    *)
      echo "不支持的架构: $MACHINE（请通过 GOARCH_TARGET 指定）" >&2
      exit 1
      ;;
  esac
fi

MANIFEST_PATH="$REPO_ROOT/berth/berth-plugin.json"
PAGE_PATH="$REPO_ROOT/berth/page/index.html"
test -f "$MANIFEST_PATH"
test -f "$PAGE_PATH"

mkdir -p "$STAGE_DIR/bin" "$STAGE_DIR/page"

cd "$REPO_ROOT"

if [ "$GOOS_TARGET" = "darwin" ]; then
  CGO_MISTRAL=1
else
  CGO_MISTRAL=0
fi

echo "Building mistral ($GOOS_TARGET/$GOARCH_TARGET, CGO_ENABLED=$CGO_MISTRAL)"
CGO_ENABLED="$CGO_MISTRAL" GOOS="$GOOS_TARGET" GOARCH="$GOARCH_TARGET" \
  go build -trimpath -ldflags="-s -w" -o "$STAGE_DIR/bin/mistral" ./cmd/mistral

echo "Building mistral-berth-sidecar ($GOOS_TARGET/$GOARCH_TARGET, CGO_ENABLED=0)"
CGO_ENABLED=0 GOOS="$GOOS_TARGET" GOARCH="$GOARCH_TARGET" \
  go build -trimpath -ldflags="-s -w" -o "$STAGE_DIR/bin/mistral-berth-sidecar" ./cmd/berth-sidecar

chmod +x "$STAGE_DIR/bin/mistral" "$STAGE_DIR/bin/mistral-berth-sidecar"
cp -f "$MANIFEST_PATH" "$STAGE_DIR/berth-plugin.json"
cp -f "$PAGE_PATH" "$STAGE_DIR/page/index.html"

echo "Stage ready: $STAGE_DIR"

if [ -n "${BERTH_PLUGIN_SIGNING_DIR:-}" ] && command -v berth >/dev/null 2>&1; then
  ROOT_KEY="$BERTH_PLUGIN_SIGNING_DIR/root.key"
  PUB_KEY="$BERTH_PLUGIN_SIGNING_DIR/publisher.key"
  if [ ! -f "$ROOT_KEY" ] || [ ! -f "$PUB_KEY" ]; then
    echo "BERTH_PLUGIN_SIGNING_DIR 缺少 root.key 或 publisher.key: $BERTH_PLUGIN_SIGNING_DIR" >&2
    exit 1
  fi
  mkdir -p "$OUT_DIR"
  berth plugin pack \
    --manifest "$STAGE_DIR/berth-plugin.json" \
    --stage "$GOOS_TARGET/$GOARCH_TARGET=$STAGE_DIR" \
    --stream "$STREAM" \
    --root-key "$ROOT_KEY" \
    --publisher-key "$PUB_KEY" \
    --out "$OUT_DIR"
  echo "Signed bundle ready: $OUT_DIR"
else
  echo "未签名 stage 已产出（未同时检测到 BERTH_PLUGIN_SIGNING_DIR 与 PATH 上的 berth）。"
  echo "本地开发安装: berth plugin add \"$STAGE_DIR\""
fi
