#!/bin/sh
# 轻量健康监控：只读 sing-box clash_api 与本地文件，不重启、不改配置、不直接 POST。
#
# 指标（每项都可独立用环境变量关闭/调阈值）：
#   - 延迟/失败率：urltest 当前节点为空；结果过期时先主动复核，不把“空闲停止”直接当故障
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
PROBE_TIMEOUT_MS="${SBC_MONITOR_PROBE_TIMEOUT_MS:-6000}"
PROBE_MIN_INTERVAL="${SBC_MONITOR_PROBE_MIN_INTERVAL:-900}"
PROBE_FAILURES="${SBC_MONITOR_PROBE_FAILURES:-2}"
DNS_SAMPLES="${SBC_MONITOR_DNS_SAMPLES:-2}"
DNS_TIMEOUT_MS="${SBC_MONITOR_DNS_TIMEOUT_MS:-3000}"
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

now=${SBC_MONITOR_NOW:-$(date +%s)}

to_epoch() {
    value=$1
    if date -d "$value" +%s >/dev/null 2>&1; then
        date -d "$value" +%s
    elif date -j -f '%Y-%m-%dT%H:%M:%S' "${value%%.*}" +%s >/dev/null 2>&1; then
        date -j -f '%Y-%m-%dT%H:%M:%S' "${value%%.*}" +%s
    else
        echo "$now"
    fi
}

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
        if [ -n "${ALERT_BATCH_FILE:-}" ]; then
            printf '%s\t%s\n' "$key" "$message" >>"$ALERT_BATCH_FILE"
        else
            SBC_ALERT_KIND="monitor" SBC_ALERT_KEY="$key" SBC_ALERT_MESSAGE="$message" \
                "$ALERT" "sbc-monitor:$key" >/dev/null 2>&1 || true
        fi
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

flush_alerts() {
    [ -n "${ALERT_BATCH_FILE:-}" ] || return 0
    [ -s "$ALERT_BATCH_FILE" ] || return 0
    keys=$(cut -f1 "$ALERT_BATCH_FILE" | paste -sd, -)
    messages=$(cut -f2- "$ALERT_BATCH_FILE" | paste -sd ';' -)
    if [ -x "$ALERT" ]; then
        # 一次 webhook，带所有 key；仍由 sbc-alert 统一脱敏和投递。
        SBC_ALERT_KIND="monitor" SBC_ALERT_KEY="batch:${keys}" \
            SBC_ALERT_MESSAGE="监控告警 keys=${keys} details=${messages}" \
            "$ALERT" "sbc-monitor:batch" >/dev/null 2>&1 || true
    fi
    : >"$ALERT_BATCH_FILE"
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
    rows=$(printf '%s' "$body" | "$JQ" -r '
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
    ' 2>/dev/null)
    group_problems=""
    while IFS="$(printf '\t')" read -r name now_node total healthy last; do
        [ -n "$name" ] || continue
        if [ -z "$now_node" ]; then
            group_problems="$group_problems ${name}:无当前节点"
            continue
        fi
        if [ -z "$last" ]; then
            group_problems="$group_problems ${name}:无探测结果"
        else
            ts=$(to_epoch "$last")
            age=$((now - ts))
            if [ "$age" -gt "$MAX_NODE_AGE" ]; then
                # 过期不等于故障：先通过 clash_api 的只读 urltest 接口主动复核。
                # 结果成功说明只是空闲停止探测；失败才进入真实故障告警。
                probe_last=$("$JQ" -r --arg k "probe:$name" '.[$k].last // 0' "$STATE" 2>/dev/null || echo 0)
                probe_ok=$("$JQ" -r --arg k "probe:$name" '.[$k].ok // false' "$STATE" 2>/dev/null || echo false)
                probe_failures=$("$JQ" -r --arg k "probe:$name" '.[$k].failures // 0' "$STATE" 2>/dev/null || echo 0)
                if [ "${probe_last:-0}" = 0 ] || [ $((now - probe_last)) -ge "$PROBE_MIN_INTERVAL" ]; then
                    encoded=$("$JQ" -rn --arg v "$name" '$v|@uri')
                    probe=$("$CURL" -fsS --max-time $((PROBE_TIMEOUT_MS / 1000 + 2)) \
                        "$API/group/${encoded}/delay?timeout=${PROBE_TIMEOUT_MS}&url=http%3A%2F%2Fconnectivitycheck.gstatic.com%2Fgenerate_204" \
                        2>/dev/null || true)
                    if printf '%s' "$probe" | "$JQ" -e 'type=="object" and ([.[] | numbers] | length > 0)' >/dev/null 2>&1; then
                        probe_ok=true
                        probe_failures=0
                    else
                        probe_ok=false
                        probe_failures=$((probe_failures + 1))
                    fi
                    if [ "$DRY_RUN" = 0 ]; then
                        tmp="$STATE.tmp"
                        "$JQ" --arg k "probe:$name" --argjson t "$now" --argjson ok "$probe_ok" --argjson f "$probe_failures" \
                            '.[$k] = {last:$t, ok:$ok, failures:$f}' "$STATE" >"$tmp" 2>/dev/null \
                            && mv -f "$tmp" "$STATE" 2>/dev/null || true
                    fi
                fi
                if [ "$probe_ok" != true ] && [ "${probe_failures:-0}" -ge "$PROBE_FAILURES" ]; then
                    group_problems="$group_problems ${name}:连续主动复核失败"
                elif [ "$probe_ok" = true ] && [ "${healthy:-0}" -eq 0 ]; then
                    group_problems="$group_problems ${name}:无探测结果"
                fi
            fi
        fi
    done <<EOF
$rows
EOF
    if [ -n "$group_problems" ]; then
        alert "groups" "urltest 异常：${group_problems# }"
    else
        recover_group_alerts
    fi
}

recover_group_alerts() {
    [ "$DRY_RUN" = 1 ] && return
    active=$("$JQ" -r '
      [to_entries[]
       | select(.value.active == true)
       | select(.key == "groups"
         or .key == "group"
         or .key == "group-age"
         or (.key | startswith("group:"))
         or (.key | startswith("group-health:"))
         or (.key | startswith("group-age:")))]
      | length
    ' "$STATE" 2>/dev/null || echo 0)
    [ "${active:-0}" -eq 0 ] && return
    tmp="$STATE.tmp"
    "$JQ" --argjson t "$now" '
      to_entries
      | map(if (.key == "groups"
          or .key == "group"
          or .key == "group-age"
          or (.key | startswith("group:"))
          or (.key | startswith("group-health:"))
          or (.key | startswith("group-age:")))
        then .value |= (.active=false) + {recovered:$t}
        else . end)
      | from_entries
    ' "$STATE" >"$tmp" 2>/dev/null && mv -f "$tmp" "$STATE" 2>/dev/null || true
    echo "[OK] group alerts 已恢复"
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
    # DNS 冷/热质量：固定样本做少量重复查询。空 AAAA 是当前纯 IPv4 策略的预期结果，
    # 不是失败；只有 HTTP/解析失败才计入，并要求连续两次复核失败才告警。
    [ "${SBC_MONITOR_DNS:-1}" = 1 ] || return
    dns_failed=""
    for pair in "www.google.com A" "mmbiz.qpic.cn A" "github.com A"; do
        set -- $pair
        failed=0
        i=0
        while [ "$i" -lt "$DNS_SAMPLES" ]; do
            i=$((i + 1))
            body=$("$CURL" -fsS --max-time $((DNS_TIMEOUT_MS / 1000 + 1)) \
                "$API/dns/query?name=$1&type=$2" 2>/dev/null || true)
            case "$body" in
                *'"Status"'*)
                    if printf '%s' "$body" | "$JQ" -e '.Status == 0 or .Status == 3' >/dev/null 2>&1; then
                        failed=0
                        break
                    fi
                    failed=$((failed + 1))
                    ;;
                *) failed=$((failed + 1)) ;;
            esac
        done
        [ "$failed" -ge "$DNS_SAMPLES" ] && dns_failed="$dns_failed $1/$2"
    done
    if [ -n "$dns_failed" ]; then
        alert "dns" "DNS 查询连续失败：${dns_failed# }"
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
if [ "$DRY_RUN" = 0 ]; then
    ALERT_BATCH_FILE="$(mktemp "${TMPDIR:-/tmp}/sbc-monitor-alerts.XXXXXX")" || exit 1
    trap 'rm -f "$ALERT_BATCH_FILE"' EXIT INT TERM
fi
check_groups
check_unit
check_sync
check_ipv6
check_dns
flush_alerts
echo "[OK] sbc-monitor 完成"
