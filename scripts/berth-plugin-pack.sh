#!/usr/bin/env sh
# 打包并按需签名 mistral Berth 原生插件制品。
# 默认本地签名密钥目录：$HOME/.berth-signing/mistral（含 root.key 与 publisher.key，由
# `berth plugin keygen --out "$HOME/.berth-signing/mistral"` 生成，仅当前用户可读，严禁提交到仓库）。
# 可通过 BERTH_PLUGIN_SIGNING_DIR 覆盖密钥目录，BERTH_EXE 指定离线 berth CLI，
# BERTH_PLUGIN_STAGE_ONLY=1 仅产出 stage，BERTH_PLUGIN_UNSIGNED=1 产出未签名归档。
set -eu

REPO_ROOT="$(git rev-parse --show-toplevel)"
STAGE_DIR="${STAGE_DIR:-$REPO_ROOT/dist/berth-plugin/stage/mistral}"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/dist/berth-plugin/out}"
GOOS_TARGET="${GOOS_TARGET:-darwin}"
SKIP_NATIVE_UI_BUILD="${SKIP_NATIVE_UI_BUILD:-0}"
UNSIGNED="${BERTH_PLUGIN_UNSIGNED:-0}"
STAGE_ONLY="${BERTH_PLUGIN_STAGE_ONLY:-0}"
BERTH_EXE="${BERTH_EXE:-}"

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
UPDATE_PUBLIC_KEY_FILE="$REPO_ROOT/berth/update-public-key.txt"
NATIVE_UI_DIR="$REPO_ROOT/berth/ui"
NATIVE_UI_ENTRY="$REPO_ROOT/berth/dist/ui/index.mjs"
NATIVE_UI_STYLE="$REPO_ROOT/berth/dist/ui/style.css"
test -f "$MANIFEST_PATH"
test -f "$UPDATE_PUBLIC_KEY_FILE"
test -f "$NATIVE_UI_DIR/package.json"

echo "[0/6] 校验核心接口与 sidecar 契约无漂移..."
go run "$REPO_ROOT/scripts/gen_sidecar_contract.go" --check

read_manifest_field() {
  field="$1"
  if command -v node >/dev/null 2>&1; then
    node -e "const m = require(process.argv[1]); console.log(m[process.argv[2]] || '');" "$MANIFEST_PATH" "$field"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import json, sys; print(json.load(open(sys.argv[1], encoding='utf-8')).get(sys.argv[2], ''))" "$MANIFEST_PATH" "$field"
  else
    echo "缺少 node 或 python3 以读取清单字段: $field" >&2
    exit 1
  fi
}

MANIFEST_VERSION="$(read_manifest_field version)"
MANIFEST_REPO="$(read_manifest_field repo)"
if [ -z "$MANIFEST_VERSION" ] || [ -z "$MANIFEST_REPO" ]; then
  echo "berth-plugin.json 缺少 version 或 repo" >&2
  exit 1
fi

DEFAULT_STREAM="github:$(printf '%s' "$MANIFEST_REPO" | tr '[:upper:]' '[:lower:]')"
STREAM="$(printf '%s' "${BERTH_PLUGIN_STREAM:-$DEFAULT_STREAM}" | tr '[:upper:]' '[:lower:]')"
VERSION="${VERSION:-$MANIFEST_VERSION}"
SUPPLEMENT_REPOSITORY="${SUPPLEMENT_REPOSITORY:-$MANIFEST_REPO}"
FILE_UPDATE_PUBLIC_KEY="$(tr -d '\r' < "$UPDATE_PUBLIC_KEY_FILE" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
if [ -z "$FILE_UPDATE_PUBLIC_KEY" ] || [ "$(printf '%s\n' "$FILE_UPDATE_PUBLIC_KEY" | wc -l | tr -d '[:space:]')" != "1" ]; then
  echo "错误: berth/update-public-key.txt 必须包含单行有效的 Base64 编码 32 字节 Ed25519 公钥。" >&2
  exit 1
fi
REQUESTED_UPDATE_PUBLIC_KEY="$(printf '%s' "${UPDATE_PUBLIC_KEY:-}" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
if [ -n "$REQUESTED_UPDATE_PUBLIC_KEY" ] && [ "$REQUESTED_UPDATE_PUBLIC_KEY" != "$FILE_UPDATE_PUBLIC_KEY" ]; then
  echo "错误: 传入的 UPDATE_PUBLIC_KEY 与 berth/update-public-key.txt 不一致，拒绝打包。" >&2
  exit 1
fi
UPDATE_PUBLIC_KEY="$FILE_UPDATE_PUBLIC_KEY"
if command -v python3 >/dev/null 2>&1; then
  python3 -c "import base64, sys; k = base64.b64decode(sys.argv[1].strip(), validate=True); assert len(k) == 32" "$UPDATE_PUBLIC_KEY" || {
    echo "错误: UPDATE_PUBLIC_KEY 不是有效的 32 字节 Base64 Ed25519 公钥。" >&2
    exit 1
  }
elif command -v node >/dev/null 2>&1; then
  node -e "const raw = (process.argv[1]||'').trim(); const b = Buffer.from(raw, 'base64'); if (b.length !== 32 || b.toString('base64') !== raw) process.exit(1);" "$UPDATE_PUBLIC_KEY" || {
    echo "错误: UPDATE_PUBLIC_KEY 不是有效的 32 字节 Base64 Ed25519 公钥。" >&2
    exit 1
  }
else
  echo "错误: 缺少 python3 或 node 以校验 UPDATE_PUBLIC_KEY。" >&2
  exit 1
fi

cd "$REPO_ROOT"

if [ "$SKIP_NATIVE_UI_BUILD" != "1" ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Building Berth native UI bundle..."
    if [ ! -d "$NATIVE_UI_DIR/node_modules" ]; then
      npm --prefix "$NATIVE_UI_DIR" install
    fi
    npm --prefix "$NATIVE_UI_DIR" run check
    npm --prefix "$NATIVE_UI_DIR" run build
  else
    echo "未检测到 npm，跳过 berth/ui 构建（需确保 berth/dist/ui 产物已预构建）。" >&2
  fi
fi

if [ ! -s "$NATIVE_UI_ENTRY" ]; then
  echo "缺少或为空的原生 UI 入口产物: $NATIVE_UI_ENTRY" >&2
  exit 1
fi
if [ ! -s "$NATIVE_UI_STYLE" ]; then
  echo "缺少或为空的原生 UI 样式产物: $NATIVE_UI_STYLE" >&2
  exit 1
fi

# Clean stage directory before building (guard against dangerous paths).
case "$STAGE_DIR" in
  ""|"/"|"$REPO_ROOT")
    echo "拒绝清空不安全的 STAGE_DIR: $STAGE_DIR" >&2
    exit 1
    ;;
esac
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR/bin" "$STAGE_DIR/dist/ui"

EXT=""
GUI_LDFLAG=""
if [ "$GOOS_TARGET" = "windows" ]; then
  EXT=".exe"
  GUI_LDFLAG="-H windowsgui"
fi

APP_PKG="github.com/shusfun/mistral/internal/app"
MISTRAL_LDFLAGS="-s -w ${GUI_LDFLAG} -X ${APP_PKG}.Version=${VERSION} -X ${APP_PKG}.SupplementRepository=${SUPPLEMENT_REPOSITORY} -X ${APP_PKG}.UpdatePublicKey=${UPDATE_PUBLIC_KEY}"

echo "Building mistral ($GOOS_TARGET/$GOARCH_TARGET, CGO_ENABLED=0, version=$VERSION, supplement=$SUPPLEMENT_REPOSITORY)"
CGO_ENABLED=0 GOOS="$GOOS_TARGET" GOARCH="$GOARCH_TARGET" \
  go build -trimpath -ldflags="$MISTRAL_LDFLAGS" -o "$STAGE_DIR/bin/mistral$EXT" ./cmd/mistral

echo "Building mistral-berth-sidecar ($GOOS_TARGET/$GOARCH_TARGET, CGO_ENABLED=0)"
CGO_ENABLED=0 GOOS="$GOOS_TARGET" GOARCH="$GOARCH_TARGET" \
  go build -trimpath -ldflags="-s -w" -o "$STAGE_DIR/bin/mistral-berth-sidecar$EXT" ./cmd/berth-sidecar

if [ "$GOOS_TARGET" != "windows" ]; then
  chmod +x "$STAGE_DIR/bin/mistral$EXT" "$STAGE_DIR/bin/mistral-berth-sidecar$EXT"
fi
cp -f "$MANIFEST_PATH" "$STAGE_DIR/berth-plugin.json"
cp -f "$NATIVE_UI_ENTRY" "$STAGE_DIR/dist/ui/index.mjs"
cp -f "$NATIVE_UI_STYLE" "$STAGE_DIR/dist/ui/style.css"

echo "Stage ready: $STAGE_DIR"

# Centralized Berth CLI pack invocation (K3 final CLI contract):
#   Phase 1 (unsigned): berth plugin pack --unsigned --manifest "$MANIFEST_PATH" --stage "$GOOS_TARGET/$GOARCH_TARGET=$STAGE_DIR" --out "$OUT_DIR"
#   Phase 2 (sign):     berth plugin sign --manifest "$MANIFEST_PATH" --artifacts <dir>... --stream "$STREAM" --root-key-file <f> --publisher-key-file <f> --out <dir> [--sequence N | --previous <dir>] [--expires <d>]
#   Single-step:        berth plugin pack --manifest "$MANIFEST_PATH" --stage "$GOOS_TARGET/$GOARCH_TARGET=$STAGE_DIR" --stream "$STREAM" --root-key-file <f> --publisher-key-file <f> --out "$OUT_DIR" [--sequence N | --previous <dir>] [--expires <d>]
invoke_berth_pack() {
  mode="$1"
  root_key_file="${2:-}"
  publisher_key_file="${3:-}"
  mkdir -p "$OUT_DIR"
  set -- plugin pack --manifest "$MANIFEST_PATH" --stage "$GOOS_TARGET/$GOARCH_TARGET=$STAGE_DIR" --out "$OUT_DIR"
  if [ "$mode" = "unsigned" ]; then
    set -- "$@" --unsigned
  else
    set -- "$@" --stream "$STREAM" --root-key-file "$root_key_file" --publisher-key-file "$publisher_key_file"
    if [ -n "${BERTH_PLUGIN_SEQUENCE:-}" ]; then
      set -- "$@" --sequence "$BERTH_PLUGIN_SEQUENCE"
    fi
    if [ -n "${BERTH_PLUGIN_PREVIOUS:-}" ]; then
      set -- "$@" --previous "$BERTH_PLUGIN_PREVIOUS"
    fi
    if [ -n "${BERTH_PLUGIN_EXPIRES:-}" ]; then
      set -- "$@" --expires "$BERTH_PLUGIN_EXPIRES"
    fi
  fi
  "$RESOLVED_BERTH_EXE" "$@"
}

DEFAULT_SIGN_DIR="${HOME:-}/.berth-signing/mistral"
SIGN_DIR="${BERTH_PLUGIN_SIGNING_DIR:-}"
USED_DEFAULT_SIGN_DIR=0
if [ "$UNSIGNED" != "1" ] && [ "$STAGE_ONLY" != "1" ] && [ -z "$SIGN_DIR" ] && [ -n "${HOME:-}" ]; then
  if [ -f "$DEFAULT_SIGN_DIR/root.key" ] && [ -f "$DEFAULT_SIGN_DIR/publisher.key" ]; then
    SIGN_DIR="$DEFAULT_SIGN_DIR"
    USED_DEFAULT_SIGN_DIR=1
  fi
fi

RESOLVED_BERTH_EXE=""
if [ -n "$BERTH_EXE" ]; then
  if [ ! -x "$BERTH_EXE" ]; then
    echo "错误: 指定的 BERTH_EXE 不存在或不可执行: $BERTH_EXE" >&2
    exit 1
  fi
  RESOLVED_BERTH_EXE="$BERTH_EXE"
elif command -v berth >/dev/null 2>&1; then
  RESOLVED_BERTH_EXE="$(command -v berth)"
fi

if [ "$STAGE_ONLY" = "1" ]; then
  echo "仅产出未签名 stage（BERTH_PLUGIN_STAGE_ONLY=1）。"
  echo "本地开发安装: berth plugin add --dev-native \"$STAGE_DIR\" --confirmed"
elif [ "$UNSIGNED" = "1" ]; then
  if [ -z "$RESOLVED_BERTH_EXE" ]; then
    echo "错误: 已请求 BERTH_PLUGIN_UNSIGNED=1，但未找到 berth CLI（可设 BERTH_EXE 或加入 PATH）。" >&2
    exit 1
  fi
  invoke_berth_pack unsigned
  echo "Unsigned artifact ready: $OUT_DIR"
elif [ -n "$SIGN_DIR" ]; then
  if [ -z "$RESOLVED_BERTH_EXE" ]; then
    if [ "$USED_DEFAULT_SIGN_DIR" = "1" ]; then
      echo "警告: 检测到默认签名目录 $SIGN_DIR，但未找到 berth CLI，仅保留 stage。可设 BERTH_EXE 或将 berth 加入 PATH 后重试。" >&2
      exit 0
    fi
    echo "错误: 已设置 BERTH_PLUGIN_SIGNING_DIR，但未找到 berth CLI（可设 BERTH_EXE 或加入 PATH）。" >&2
    exit 1
  fi
  ROOT_KEY="$SIGN_DIR/root.key"
  PUB_KEY="$SIGN_DIR/publisher.key"
  if [ ! -f "$ROOT_KEY" ] || [ ! -f "$PUB_KEY" ]; then
    echo "错误: 签名目录缺少 root.key 或 publisher.key: $SIGN_DIR" >&2
    exit 1
  fi
  invoke_berth_pack signed "$ROOT_KEY" "$PUB_KEY"
  echo "Signed bundle ready: $OUT_DIR (stream=$STREAM, signingDir=$SIGN_DIR)"
else
  echo "未签名 stage 已产出（未设置 BERTH_PLUGIN_SIGNING_DIR，且默认目录 $DEFAULT_SIGN_DIR 未找到密钥）。"
  echo "初始化本地签名密钥: berth plugin keygen --out \"$DEFAULT_SIGN_DIR\""
fi
