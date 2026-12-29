#!/bin/sh
# 每天从 Sub-Store 拉一份 sing-box **自适应双栈** 配置，通过多道闸后原子替换并重启 sing-box。
#
# 设计原则：宁可继续用旧配置，也不用半份坏配置。任何一道闸没过都只 echo [FAIL] + exit 1，
# /etc/sing-box/config.json 一个字节都不动（替换是最后一步的 install）。
#
# 只下载一份配置：singbox-server（同一模板 + redirect=1）。纯 IPv4 / 双栈 / IPv6 黑洞与切网
# 都由配置内的运行时规则判断，不再每天维护 dual / ipv4 两份文件。旧 IPv4 兼容入口保留在
# singbox-server-ipv4，仅由 sbc-switch.sh ipv4 按需拉取，不参与每日更新。
#
# 用法：sbc-update.sh            （由 sbc-update.timer 每天 05:00 调用，也可手动跑）
#       SUBSTORE_FILE_URL=... sbc-update.sh
set -u

DEFAULTS_FILE="${SBC_UPDATE_DEFAULTS:-/etc/default/sbc-update}"
# 订阅源优先级：环境变量 > /etc/default/sbc-update > 内置默认
if [ -r "$DEFAULTS_FILE" ]; then
    _env_url="${SUBSTORE_FILE_URL:-}"
    _env_req="${REQUIRE_AUTO_REDIRECT:-}"
    # shellcheck disable=SC1090
    . "$DEFAULTS_FILE"
    [ -n "$_env_url" ] && SUBSTORE_FILE_URL="$_env_url"
    [ -n "$_env_req" ] && REQUIRE_AUTO_REDIRECT="$_env_req"
    unset _env_url _env_req
fi
SUBSTORE_FILE_URL="${SUBSTORE_FILE_URL:-}"
SUBSTORE_FILE_URL="${SUBSTORE_FILE_URL:-https://sub-store.yilabao.top/cdc1dc50c1a6799f49c87914ef77def3/api/file/singbox-server}"
# 缺少 /etc/default/sbc-update 时默认也要求 auto_redirect，避免静默装入桌面配置
REQUIRE_AUTO_REDIRECT="${REQUIRE_AUTO_REDIRECT:-1}"

CFG="${SBC_CFG:-/etc/sing-box/config.json}"
CFG_DIR="${SBC_CFG_DIR:-$(dirname "$CFG")}"
CFG_STASH="${SBC_STASH:-/var/lib/sbc-update}"
CFG_ADAPTIVE="$CFG_STASH/config.adaptive.json"
MODE_FILE="${SBC_MODE_FILE:-/etc/default/sbc-switch}"
BAK_GLOB="${SBC_BAK_GLOB:-$CFG.bak}"
MIN_NODES="${SBC_MIN_NODES:-5}"   # 少于这么多个节点说明机场掉线或脚本出错，不能替换
KEEP_BAK="${SBC_KEEP_BAK:-3}"     # 只保留最近几份备份
SING_BOX="${SBC_SING_BOX:-sing-box}"
SYSTEMCTL="${SBC_SYSTEMCTL:-systemctl}"
POLL_SECONDS="${SBC_POLL_SECONDS:-1}"

fail() {
    echo "[FAIL] $*" >&2
    echo "[FAIL] 配置未替换，sing-box 继续使用旧配置" >&2
    exit 1
}

install_priv() {
    if [ "${SBC_SKIP_CHOWN:-0}" = 1 ]; then
        install -m 600 "$1" "$2"
    else
        install -o root -g sing-box -m 640 "$1" "$2"
    fi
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

restart_or_rollback() {
    "$SYSTEMCTL" restart sing-box 2>/dev/null
    # Type=simple 的 restart 在 fork 后就返回，进程可能在几百毫秒后才退出，采样一次会漏判
    wait_active && return 0
    # 起不来就回滚到上一份，避免整机因为一份坏配置长时间断网
    prev=$(ls -1t "$BAK_GLOB".* 2>/dev/null | head -1)
    [ -n "$prev" ] || fail "重启后 sing-box 未处于 active，且没有可回滚的备份（检查 journalctl -u sing-box -n 50）"
    echo "[WARN] 新配置起不来，回滚到 $prev" >&2
    install_priv "$prev" "$CFG" || fail "回滚写入 $CFG 失败"
    "$SYSTEMCTL" restart sing-box 2>/dev/null
    wait_active || fail "回滚后仍起不来，需要人工介入（journalctl -u sing-box -n 100）"
    fail "新配置导致 sing-box 无法启动，已自动回滚到 $prev"
}

validate_sensitive_routes() {
    file=$1
    # 敏感服务必须落到专用选择器；不能用 jq 之外的东西解析，保持与运行时一致。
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
    ' "$file" >/dev/null 2>&1 || fail "敏感服务（AI/F1TV）必须路由到专用选择器，未替换"
}

# MODE=adaptive 是正常模式；MODE=ipv4 是旧 IPv4 兼容模式：只暂存自适应配置，不覆盖当前生效文件
MODE=adaptive
[ -r "$MODE_FILE" ] && . "$MODE_FILE"
case "$MODE" in
    ipv4|6) MODE=ipv4 ;;
    *) MODE=adaptive ;;
esac

mkdir -p "$CFG_STASH" || fail "创建 $CFG_STASH 失败"
if [ "${SBC_SKIP_CHOWN:-0}" != 1 ]; then
    chmod 700 "$CFG_STASH" || fail "设置 $CFG_STASH 权限失败"
fi

TMP=$(mktemp /tmp/sbc-update.XXXXXX) || { echo "[FAIL] mktemp 失败" >&2; exit 1; }
trap 'rm -f "$TMP"' EXIT INT TERM

# 闸 1：下载。--retry 3 让偶发 5xx/超时自愈，-f 让 4xx/5xx 变成非零退出码
curl -fsS --retry 3 --connect-timeout 10 --max-time 120 -o "$TMP" "$SUBSTORE_FILE_URL" || fail "下载失败：$SUBSTORE_FILE_URL"

# 闸 2：形状。Sub-Store 出错时会返回 HTML 错误页或 JSON 报错体，先挡住
head -c 16 "$TMP" | tr -d '[:space:]' | grep -q '^{' || fail "响应不是以 { 开头（Sub-Store 报了 HTML？）"
grep -q '"outbounds"' "$TMP" || fail "响应里没有 outbounds 字段"
grep -q '"route"' "$TMP" || fail "响应里没有 route 字段"

# 闸 3：节点数。注意只能数 server_port：rule_set 里也有 "type": "remote"，
# 旧版用 grep -c '"type": "remote"' 会把它当成节点，节点全掉光也照样替换
# 用 grep -o + wc -l 数"出现次数"：grep -c 数的是行数，紧凑 JSON 会永远得到 1
nodes=$(grep -o '"server_port"' "$TMP" | wc -l)
[ "$nodes" -ge "$MIN_NODES" ] || fail "节点数只有 $nodes 个（< ${MIN_NODES}），疑似订阅异常"

# 闸 4：服务器模式必须带 auto_redirect。不校验的话，订阅源指错成桌面共用文件时，
# 新配置会静默生效 —— 容器从此不再走代理（且没有任何报错），这正是最难查的故障
if [ "$REQUIRE_AUTO_REDIRECT" = 1 ]; then
    grep -q '"auto_redirect": *true' "$TMP" || fail "配置里没有 auto_redirect（订阅源应指向 singbox-server 文件，而不是桌面共用的 singbox）"
fi

# 闸 5：必须是自适应双栈产物，避免旧模板被缓存后静默退回两套配置/无自适应逻辑
grep -q '"tag": *"v6-probe"' "$TMP" || fail "配置里没有 v6-probe（订阅源不是自适应双栈模板？）"
grep -q '"default_interface_address"' "$TMP" || fail "配置里没有 default_interface_address（订阅源不是自适应双栈模板？）"

# 闸 6：语法。sing-box 自己说能加载才算数（还能顺带挡住端口/字段改错）
"$SING_BOX" check -c "$TMP" || fail "sing-box check 未通过"

# 闸 6b：敏感服务不能静默直连或回退到通用代理组
validate_sensitive_routes "$TMP"

# 闸 7：/etc/sing-box 下只能有 config.json 一个 *.json。服务单元是 `sing-box -C /etc/sing-box`，
# 会把目录里所有 *.json 合并加载 —— 多放一份就会 "duplicate inbound tag: tun-in" 起不来
strays=$(find "$CFG_DIR" -maxdepth 1 -name '*.json' ! -name "$(basename "$CFG")" 2>/dev/null | head -n 5)
[ -z "$strays" ] || fail "$CFG_DIR 下有额外 *.json（会被 -C 合并加载）：$(echo "$strays" | tr '\n' ' ')"

# 暂存自适应主配置：失败不覆盖旧暂存文件
if [ -f "$CFG_ADAPTIVE" ] && cmp -s "$TMP" "$CFG_ADAPTIVE"; then
    echo "[OK] 自适应配置无变化：${CFG_ADAPTIVE}（$nodes 个节点）"
else
    install_priv "$TMP" "$CFG_ADAPTIVE" || fail "写入 $CFG_ADAPTIVE 失败"
    echo "[OK] 自适应配置已暂存：${CFG_ADAPTIVE}（$nodes 个节点）"
fi

if [ "$MODE" = ipv4 ]; then
    echo "[OK] 当前为 MODE=ipv4 旧兼容模式；自适应配置已暂存，切回请运行 sbc-switch.sh adaptive"
    exit 0
fi

# 内容没变就别重启：重启会掐断所有连接，没必要
if [ -f "$CFG" ] && cmp -s "$CFG_ADAPTIVE" "$CFG"; then
    echo "[OK] 配置无变化（$nodes 个节点，MODE=adaptive），跳过重启"
    exit 0
fi

# 备份（只留最近 KEEP_BAK 份）
if [ -f "$CFG" ]; then
    BAK="$BAK_GLOB.$(date +%Y%m%d-%H%M%S)"
    cp -p "$CFG" "$BAK" || fail "备份到 $BAK 失败"
    # shellcheck disable=SC2012  # 备份名里的时间戳可直接排序，不需要 find -printf
    ls -1t "$BAK_GLOB".* 2>/dev/null | tail -n +$((KEEP_BAK + 1)) | xargs -r rm -f
    echo "[OK] 已备份旧配置：$BAK"
fi

# 替换：属主 root:sing-box 640，sing-box 服务（User=sing-box）才能读到
install_priv "$CFG_ADAPTIVE" "$CFG" || fail "写入 $CFG 失败"

restart_or_rollback

echo "[OK] 配置已更新并重启：$nodes 个节点（MODE=adaptive）"
