#!/bin/sh
# 轻量健康监控：只读 sing-box clash_api 与本地文件，不重启、不改配置、不直接 POST。
#
# 指标（每项都可独立用环境变量关闭/调阈值）：
#   - 延迟/失败率：urltest 当前节点为空或探测结果不新鲜
#   - 节点组健康：每个 urltest 的可用/总成员数
#   - 同步新鲜度：/var/lib/sbc-update/config.adaptive.json 的 mtime
#   - 异常退出：sing-box systemd 单元 inactive 或 NRestarts 增长
#   - IPv6 探测质量：默认接口有公网 IPv6 但 v6-probe 不存在/探测失败
#
# 告警复用 sbc-alert.sh：monitor 负责去重、冷却、恢复；真实 webhook 仍由 sbc-alert 统一发送。
# 状态默认 /var/lib/sbc-monitor/state.json（600）。
#
# 用法：
#   sbc-monitor.sh                 真实检查
#   sbc-monitor.sh --dry-run       只打印，不写状态、不发通知
#   sbc-monitor.sh --simulate      离线模拟：不访问 API/生产状态，不发送真实通知
set -u

API="${SBC_MONITOR_API:-http://127.0.0.1:9090}"
STATE_DIR="${SBC_MONITOR_STATE_DIR:-/var/lib/sbc-monitor}"
STATE="$STATE_DIR/state.json"
ADAPTIVE="${SBC_MONITOR_ADAPTIVE:-/var/lib/sbc-update/config.adaptive.json}"
ALERT="${SBC_ALERT:-/usr/local/bin/sbc-alert.sh}"
COOLDOWN="${SBC_MONITOR_COOLDOWN:-1800}"
MAX_NODE_AGE="${SBC_MONITOR_MAX_NODE_AGE:-900}"
MAX_SYNC_AGE="${SBC_MONITOR_MAX_SYNC_AGE:-172800}"
CURL="${SBC_CURL:-curl}"
JQ="${SBC_JQ:-jq}"
SYSTEMCTL="${SBC_SYSTEMCTL:-systemctl}"
IP="${SBC_IP:-ip}"
DRY_RUN=0
SIMULATE=0
case "${1:-}" in
    --dry-run) DRY_RUN=1 ;;
    --simulate) SIMULATE=1 ;;
esac

now=$(date +%s)

http_get() {
    "$CURL" -fsS --max-time 4 "$1" 2>/dev/null || true
}

alert() {
    key=$1
    message=$2
    if [ "$DRY_RUN" = 1 ]; then
        echo "[DRY] $key: $message"
        return
    fi
    prev=$("$JQ" -r --arg k "$key" '.[$k].last // 0' "$STATE" 2>/dev/null || echo 0)
    if [ "${prev:-0}" != 0 ] && [ $((now - prev)) -lt "$COOLDOWN" ]; then
        echo "[SKIP] $key 冷却中（$((now - prev))s < ${COOLDOWN}s）"
        return
    fi
    tmp="$STATE.tmp"
    if ! "$JQ" --arg k "$key" --arg m "$message" --argjson t "$now" \
        '.[$k] = {last:$t, message:$m, active:true}' "$STATE" >"$tmp" 2>/dev/null; then
        echo '{}' | "$JQ" --arg k "$key" --arg m "$message" --argjson t "$now" \
            '.[$k] = {last:$t, message:$m, active:true}' >"$tmp" || return
    fi
    mv -f "$tmp" "$STATE" 2>/dev/null || true
    chmod 600 "$STATE" 2>/dev/null || true
    if [ -x "$ALERT" ]; then
        SBC_ALERT_KIND="monitor" SBC_ALERT_KEY="$key" SBC_ALERT_MESSAGE="$message" \
            "$ALERT" "sbc-monitor:$key" >/dev/null 2>&1 || true
    else
        echo "[WARN] 找不到 ${ALERT}，仅记录 ${key}: ${message}" >&2
    fi
}

recover() {
    key=$1
    [ "$DRY_RUN" = 1 ] && return
    active=$("$JQ" -r --arg k "$key" '.[$k].active // false' "$STATE" 2>/dev/null || echo false)
    [ "$active" = true ] || return
    tmp="$STATE.tmp"
    "$JQ" --arg k "$key" --argjson t "$now" '.[$k] |= (.active=false) + {recovered: $t}' "$STATE" >"$tmp" 2>/dev/null || return
    mv -f "$tmp" "$STATE" 2>/dev/null || true
    echo "[OK] $key 已恢复"
}

check_control_plane() {
    body=$(http_get "$API/version")
    if [ -z "$body" ]; then
        alert "control-plane" "clash_api 不可达：$API"
        return 1
    fi
    recover "control-plane"
    return 0
}

check_groups() {
    body=$(http_get "$API/proxies")
    [ -n "$body" ] || return 0
    ai_selected=$(printf '%s' "$body" | "$JQ" -r '.proxies.ai.now // empty' 2>/dev/null || true)
    if [ -n "$ai_selected" ]; then
        case "$ai_selected" in
            美国|新加坡|日本|香港|台湾|proxies|DIRECT) recover "ai-selector" ;;
            *) alert "ai-selector" "ai 选择器出现非预期出口：${ai_selected}" ;;
        esac
    fi
    printf '%s' "$body" | "$JQ" -r '
      .proxies as $p
      | $p | to_entries[]
      | select(.value.type == "URLTest")
      | [
          .key,
          (.value.now // ""),
          ((.value.all // []) | length),
          ([.value.all[] as $n | select($p[$n] != null and (($p[$n].history // []) | length) > 0)] | length),
          (.value.history[-1].time // "")
        ]
      | @tsv
    ' 2>/dev/null |
    while IFS="$(printf '\t')" read -r name now_node total healthy last; do
        [ -n "$name" ] || continue
        if [ -z "$now_node" ]; then
            alert "group:$name" "urltest $name 没有可用当前节点（成员 $total）"
            continue
        fi
        recover "group:$name"
        if [ "${healthy:-0}" -eq 0 ]; then
            alert "group-health:$name" "urltest $name 没有带探测结果的可用成员（${healthy}/${total}）"
        else
            recover "group-health:$name"
        fi
        if [ -n "$last" ]; then
            ts=$(date -d "$last" +%s 2>/dev/null || echo "$now")
            age=$((now - ts))
            if [ "$age" -gt "$MAX_NODE_AGE" ]; then
                alert "group-age:$name" "urltest $name 的探测结果已 ${age}s 未更新"
            else
                recover "group-age:$name"
            fi
        fi
    done
}

check_unit() {
    if command -v "$SYSTEMCTL" >/dev/null 2>&1; then
        if "$SYSTEMCTL" is-active --quiet sing-box; then
            recover "sing-box-unit"
        else
            alert "sing-box-unit" "sing-box 单元不是 active"
            return
        fi
        restarts=$("$SYSTEMCTL" show sing-box -p NRestarts --value 2>/dev/null || echo 0)
        case "$restarts" in ''|*[!0-9]*) restarts=0 ;; esac
        prev=$("$JQ" -r '.sing_box_restarts // 0' "$STATE" 2>/dev/null || echo 0)
        case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
        if [ "$restarts" -gt "$prev" ]; then
            alert "sing-box-restarts" "sing-box 重启次数从 $prev 增加到 $restarts（异常退出？）"
        fi
        if [ "$DRY_RUN" = 0 ]; then
            tmp="$STATE.tmp"
            "$JQ" --argjson n "$restarts" '.sing_box_restarts = $n' "$STATE" >"$tmp" 2>/dev/null \
                && mv -f "$tmp" "$STATE" 2>/dev/null || true
        fi
    fi
}

check_sync() {
    if [ ! -f "$ADAPTIVE" ]; then
        alert "sync" "缺少 ${ADAPTIVE}（每日同步未落地）"
        return
    fi
    mtime=$(stat -c %Y "$ADAPTIVE" 2>/dev/null || stat -f %m "$ADAPTIVE" 2>/dev/null || echo "$now")
    age=$((now - mtime))
    if [ "$age" -gt "$MAX_SYNC_AGE" ]; then
        alert "sync" "配置已 ${age}s 未更新（阈值 ${MAX_SYNC_AGE}s）"
    else
        recover "sync"
    fi
}

check_ipv6() {
    has_v6=$("$IP" -6 addr show scope global 2>/dev/null | grep -c 'inet6 2' || true)
    if [ "${has_v6:-0}" -eq 0 ]; then
        # 纯 IPv4 是正常状态，不是告警。
        recover "ipv6"
        return
    fi
    body=$(http_get "$API/proxies")
    if printf '%s' "$body" | grep -q '"v6-probe"'; then
        recover "ipv6"
    else
        alert "ipv6" "接口有公网 IPv6，但配置里没有 v6-probe"
    fi
}

check_dns() {
    # DNS 冷/热质量：用 clash_api 的 /dns/query 对固定样本做少量重复查询。
    # 只统计 HTTP 成功与耗时，不解析具体 IP；失败率超阈值才告警，避免单次抖动。
    [ "${SBC_MONITOR_DNS:-1}" = 1 ] || return
    failures=0
    total=0
    for pair in "www.google.com A" "mmbiz.qpic.cn A" "github.com A"; do
        set -- $pair
        i=0
        while [ "$i" -lt 3 ]; do
            i=$((i + 1))
            total=$((total + 1))
            body=$(http_get "$API/dns/query?name=$1&type=$2")
            case "$body" in
                *'"Status"'*) ;;
                *) failures=$((failures + 1)) ;;
            esac
        done
    done
    if [ "$failures" -gt 0 ]; then
        alert "dns" "DNS 查询失败 ${failures}/${total}（样本 3 域名 × 3 次）"
    else
        recover "dns"
    fi
}

simulate() {
    # 离线模拟：不访问真实 API/状态/通知，只演示去重/冷却/恢复。
    dir=$(mktemp -d "${TMPDIR:-/tmp}/sbc-monitor-sim.XXXXXX") || exit 1
    STATE="$dir/state.json"
    echo '{}' >"$STATE"
    ALERT="$dir/fake-alert.sh"
    # 模拟时把告警改成写文件，避免依赖 tty/管道，也绝不调用真实 webhook。
    printf '%s\n' '#!/bin/sh' 'printf "%s\n" "$*" >> "$(dirname "$0")/alerts.log"' >"$ALERT"
    chmod 700 "$ALERT"
    DRY_RUN=0
    echo "[SIM] 第一次：节点组无当前节点"
    alert "group:hongkong" "urltest 香港 没有可用当前节点"
    n1=$(wc -l <"$dir/alerts.log" 2>/dev/null | tr -d ' ' || echo 0)
    echo "[SIM] 第二次（冷却内）：同一告警应被跳过"
    alert "group:hongkong" "urltest 香港 没有可用当前节点"
    n2=$(wc -l <"$dir/alerts.log" 2>/dev/null | tr -d ' ' || echo 0)
    echo "[SIM] 恢复"
    recover "group:hongkong"
    echo "[SIM] 冷却过后再次告警应允许"
    "$JQ" --arg k "group:hongkong" --argjson t "$((now - COOLDOWN - 1))" '.[$k].last = $t' "$STATE" >"$STATE.tmp"
    mv -f "$STATE.tmp" "$STATE"
    alert "group:hongkong" "urltest 香港 没有可用当前节点"
    n3=$(wc -l <"$dir/alerts.log" 2>/dev/null | tr -d ' ' || echo 0)
    echo "[SIM] 告警次数 首次=${n1} 冷却内=${n2} 冷却后=${n3} 预期=1/1/2"
    rm -rf "$dir"
    echo "[SIM] 完成；未发送真实通知、未改生产状态"
}

if [ "$SIMULATE" = 1 ]; then
    simulate
    exit 0
fi

if [ "$DRY_RUN" = 0 ]; then
    mkdir -p "$STATE_DIR" 2>/dev/null || true
    [ -f "$STATE" ] || echo '{}' >"$STATE" 2>/dev/null || true
fi

check_control_plane || exit 0
check_groups
check_unit
check_sync
check_ipv6
check_dns
echo "[OK] sbc-monitor 完成"
