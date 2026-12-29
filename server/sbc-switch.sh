#!/bin/sh
# 切换服务器生效的 sing-box 配置：
#   adaptive（默认，推荐）= 单份自适应双栈配置（sbc-update 每天更新到 config.adaptive.json）
#   ipv4（旧兼容入口）   = 只在显式切换时按需拉取 singbox-server-ipv4，不参与每日下载
#   rollback [备份文件]   = 回滚到指定/最近一份 /etc/sing-box/config.json.bak.*
#
# 本脚本只负责选择/拉取并安装成 /etc/sing-box/config.json，结果记在 /etc/default/sbc-switch。
# 起不来自动回滚到切换前的配置。
#
# 用法：sbc-switch.sh                   （显示当前模式）
#       sbc-switch.sh adaptive|dual
#       sbc-switch.sh ipv4
#       sbc-switch.sh rollback [备份文件]
set -u

DEFAULTS_FILE="${SBC_UPDATE_DEFAULTS:-/etc/default/sbc-update}"
if [ -r "$DEFAULTS_FILE" ]; then
    # shellcheck disable=SC1090
    . "$DEFAULTS_FILE"
fi
SUBSTORE_FILE_URL="${SUBSTORE_FILE_URL:-https://sub-store.yilabao.top/cdc1dc50c1a6799f49c87914ef77def3/api/file/singbox-server}"
SUBSTORE_FILE_URL_IPV4="${SUBSTORE_FILE_URL_IPV4:-}"
if [ -z "$SUBSTORE_FILE_URL_IPV4" ]; then
    case "$SUBSTORE_FILE_URL" in
        */api/file/*)
            SUBSTORE_FILE_URL_IPV4="${SUBSTORE_FILE_URL%%/api/file/*}/api/file/singbox-server-ipv4?noCache=true"
            ;;
    esac
fi
REQUIRE_AUTO_REDIRECT="${REQUIRE_AUTO_REDIRECT:-1}"

CFG="${SBC_CFG:-/etc/sing-box/config.json}"
CFG_DIR="${SBC_CFG_DIR:-$(dirname "$CFG")}"
CFG_STASH="${SBC_STASH:-/var/lib/sbc-update}"
CFG_ADAPTIVE="$CFG_STASH/config.adaptive.json"
CFG_IPV4="$CFG_STASH/config.ipv4.legacy.json"
CFG_SWITCHBAK="$CFG_STASH/config.switchbak.json"
MODE_FILE="${SBC_MODE_FILE:-/etc/default/sbc-switch}"
BAK_GLOB="${SBC_BAK_GLOB:-$CFG.bak}"
MIN_NODES="${SBC_MIN_NODES:-5}"
SING_BOX="${SBC_SING_BOX:-sing-box}"
SYSTEMCTL="${SBC_SYSTEMCTL:-systemctl}"
POLL_SECONDS="${SBC_POLL_SECONDS:-1}"

fail() {
    echo "[FAIL] $*" >&2
    exit 1
}

install_priv() {
    if [ "${SBC_SKIP_CHOWN:-0}" = 1 ]; then
        install -m 600 "$1" "$2"
    else
        install -o root -g sing-box -m 640 "$1" "$2"
    fi
}

current_mode() {
    MODE=adaptive
    [ -r "$MODE_FILE" ] && . "$MODE_FILE"
    case "${MODE:-adaptive}" in
        ipv4|6) echo ipv4 ;;
        *) echo adaptive ;;
    esac
}

wait_active() {
    i=0
    while [ "$i" -lt 10 ]; do
        sleep "$POLL_SECONDS"
        i=$((i + 1))
        "$SYSTEMCTL" is-active --quiet sing-box || return 1
    done
    "$SYSTEMCTL" is-active --quiet sing-box
}

validate_sensitive_routes() {
    file=$1
    jq -e '
      (.outbounds // []) as $outbounds
      | ([$outbounds[] | select(.type == "selector") | .tag] | unique) as $selectors
      | (.route.rules // []) as $rules
      | (["ai", "f1tv"] | all(. as $selector |
          ($selectors | index($selector)) != null
          and ([ $rules[] | select(
                ($selector == "ai" and (.rule_set | tostring | test("^ai-(openai|claude|gemini|copilot)(--ai-(openai|claude|gemini|copilot))*$")))
                or ($selector == "f1tv" and ((.rule_set == "f1tv") or (.rule_set == ["f1tv"])))
              ) ] | length) >= 1
          and ([ $rules[] | select(
                ($selector == "ai" and (.rule_set | tostring | test("^ai-(openai|claude|gemini|copilot)(--ai-(openai|claude|gemini|copilot))*$")))
                or ($selector == "f1tv" and ((.rule_set == "f1tv") or (.rule_set == ["f1tv"])))
              ) | .outbound ] | all(. == $selector))
        ))
    ' "$file" >/dev/null 2>&1 || fail "敏感服务（AI/F1TV）必须路由到专用选择器，未切换"
}

check_kind() {
    file=$1
    kind=$2
    head -c 16 "$file" | tr -d '[:space:]' | grep -q '^{' || fail "下载内容不是以 { 开头"
    grep -q '"outbounds"' "$file" || fail "下载内容没有 outbounds"
    grep -q '"route"' "$file" || fail "下载内容没有 route"
    nodes=$(grep -o '"server_port"' "$file" | wc -l)
    [ "$nodes" -ge "$MIN_NODES" ] || fail "节点数只有 $nodes 个（< ${MIN_NODES}）"
    if [ "$REQUIRE_AUTO_REDIRECT" = 1 ]; then
        grep -q '"auto_redirect": *true' "$file" || fail "配置里没有 auto_redirect（服务器必须使用 singbox-server* 文件）"
    fi
    if [ "$kind" = adaptive ]; then
        grep -q '"tag": *"v6-probe"' "$file" || fail "自适应配置缺少 v6-probe"
        grep -q '"default_interface_address"' "$file" || fail "自适应配置缺少 default_interface_address"
    else
        grep -q '"strategy": *"ipv4_only"' "$file" || fail "旧 IPv4 兼容配置不是 ipv4_only（脚本参数漏了 ipv4=1？）"
        if grep -q '"tag": *"v6-probe"' "$file" || grep -q '"default_interface_address"' "$file"; then
            fail "旧 IPv4 兼容配置不应包含自适应 IPv6 规则（应使用 ipv4=1）"
        fi
    fi
    "$SING_BOX" check -c "$file" || fail "$file 未通过 sing-box check"
}

fetch_to() {
    url=$1
    dest=$2
    kind=$3
    [ -n "$url" ] || fail "未配置 $kind 的订阅源"
    tmp=$(mktemp /tmp/sbc-switch.XXXXXX) || fail "mktemp 失败"
    if ! curl -fsS --retry 3 --connect-timeout 10 --max-time 120 -o "$tmp" "$url"; then
        rm -f "$tmp"
        if [ -s "$dest" ]; then
            echo "[WARN] 下载 $kind 失败，沿用已有文件：$dest" >&2
            return 0
        fi
        fail "下载 $kind 失败：$url"
    fi
    if ! (check_kind "$tmp" "$kind"); then
        rm -f "$tmp"
        fail "$kind 下载产物校验失败，保留旧文件"
    fi
    mkdir -p "$CFG_STASH" || { rm -f "$tmp"; fail "创建 $CFG_STASH 失败"; }
    install_priv "$tmp" "$dest" || { rm -f "$tmp"; fail "写入 $dest 失败"; }
    rm -f "$tmp"
}

activate() {
    src=$1
    want=$2
    [ -s "$src" ] || fail "$src 不存在"
    "$SING_BOX" check -c "$src" || fail "$src 未通过 sing-box check，未切换"
    validate_sensitive_routes "$src"
    prev_mode=$(current_mode)
    mkdir -p "$CFG_STASH" || fail "创建 $CFG_STASH 失败"
    if [ -f "$CFG" ]; then
        install_priv "$CFG" "$CFG_SWITCHBAK" || fail "备份当前配置到 $CFG_SWITCHBAK 失败"
    fi
    install_priv "$src" "$CFG" || fail "写入 $CFG 失败"
    printf 'MODE=%s\n' "$want" > "$MODE_FILE" || fail "写入 $MODE_FILE 失败"
    "$SYSTEMCTL" restart sing-box 2>/dev/null
    if wait_active; then
        echo "[OK] 已切到 $want 模式并重启"
        return 0
    fi
    if [ -f "$CFG_SWITCHBAK" ]; then
        echo "[WARN] $want 模式起不来，回滚到切换前的配置" >&2
        install_priv "$CFG_SWITCHBAK" "$CFG" || fail "回滚写入 $CFG 失败"
        printf 'MODE=%s\n' "$prev_mode" > "$MODE_FILE" || true
        "$SYSTEMCTL" restart sing-box 2>/dev/null
        wait_active || fail "回滚后仍起不来，需要人工介入（journalctl -u sing-box -n 100）"
    fi
    fail "切换到 $want 失败，已回滚（journalctl -u sing-box -n 50）"
}

want="${1:-}"

if [ -z "$want" ] || [ "$want" = status ]; then
    echo "当前模式：$(current_mode)"
    for f in "$CFG_ADAPTIVE" "$CFG_IPV4"; do
        [ -f "$f" ] && echo "  $f  $(wc -c < "$f" | tr -d ' ') 字节"
    done
    [ -f "$CFG" ] && echo "  生效配置：$CFG  $(wc -c < "$CFG" | tr -d ' ') 字节"
    ls -1t "$BAK_GLOB".* 2>/dev/null | head -3 | sed 's/^/  备份：/'
    exit 0
fi

case "$want" in
    adaptive|dual)
        if [ ! -s "$CFG_ADAPTIVE" ]; then
            fetch_to "$SUBSTORE_FILE_URL" "$CFG_ADAPTIVE" adaptive
        fi
        activate "$CFG_ADAPTIVE" adaptive
        ;;
    ipv4|6)
        fetch_to "$SUBSTORE_FILE_URL_IPV4" "$CFG_IPV4" ipv4
        activate "$CFG_IPV4" ipv4
        ;;
    rollback)
        src="${2:-}"
        if [ -z "$src" ]; then
            src=$(ls -1t "$BAK_GLOB".* 2>/dev/null | head -1)
        fi
        [ -n "$src" ] || fail "没有可回滚的备份（$BAK_GLOB.*）"
        [ -s "$src" ] || fail "$src 不存在或为空"
        if grep -q '"tag": *"v6-probe"' "$src"; then
            rollback_mode=adaptive
        elif grep -q '"strategy": *"ipv4_only"' "$src"; then
            rollback_mode=ipv4
        else
            rollback_mode=$(current_mode)
        fi
        activate "$src" "$rollback_mode"
        ;;
    *)
        fail "用法：sbc-switch.sh [adaptive|ipv4|rollback [备份文件]|status]"
        ;;
esac
