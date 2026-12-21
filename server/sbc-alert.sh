#!/bin/sh
# systemd OnFailure 失败告警（由 sbc-alert@.service 调用，参数 %i 是失败的单元名）。
#
# 1) 一定把摘要写进 journal（logger -t sbc-alert），用 journalctl -t sbc-alert 查看
# 2) 如果 /etc/default/sbc-alert 配了 ALERT_WEBHOOK_URL，再 POST 一份 JSON 给 Orca webhook
#    日志里可能出现带 token 的订阅 URL，外发前先脱敏
set -u
UNIT="${1:-unknown}"
CFG=/etc/default/sbc-alert

WEBHOOK_URL=""
ALERT_WEBHOOK_URL=""
if [ -r "$CFG" ]; then
    # shellcheck disable=SC1090
    . "$CFG"
fi
WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"
KIND="${SBC_ALERT_KIND:-unit}"
KEY="${SBC_ALERT_KEY:-$UNIT}"
MSG="${SBC_ALERT_MESSAGE:-}"

RESULT=$(systemctl show "$UNIT" -p Result --value 2>/dev/null || true)
EXIT_CODE=$(systemctl show "$UNIT" -p ExecMainStatus --value 2>/dev/null || true)
WHEN=$(date -Is)
DETAIL=$(journalctl -u "$UNIT" -n 30 --no-pager -o cat 2>/dev/null \
    | sed -E 's#https?://[^ ]*/api/file/[^ ]*#<订阅接口已隐藏>#g; s#(token|Token|TOKEN)=[^ &"]*#\1=<已隐藏>#g' \
    | tail -n 10 | tr '\n' ' ' | cut -c1-800)

if [ -n "$MSG" ]; then
    DETAIL="$MSG ${DETAIL}"
fi
LINE="SBC_ALERT kind=$KIND key=$KEY unit=$UNIT result=${RESULT:-unknown} exit=${EXIT_CODE:-?} time=$WHEN detail=$DETAIL"
logger -t sbc-alert -- "$LINE"
echo "$LINE"

if [ -z "$WEBHOOK_URL" ]; then
    echo "[INFO] 未配置 $CFG 的 ALERT_WEBHOOK_URL，只写 journal" >&2
    exit 0
fi

host=$(hostname 2>/dev/null || echo ali)
payload=$(jq -nc \
    --arg host "$host" \
    --arg kind "$KIND" \
    --arg key "$KEY" \
    --arg unit "$UNIT" \
    --arg result "${RESULT:-unknown}" \
    --arg exit_code "${EXIT_CODE:-}" \
    --arg time "$WHEN" \
    --arg detail "$DETAIL" \
    '{host: $host, kind: $kind, key: $key, unit: $unit, result: $result, exit: $exit_code, time: $time, detail: $detail}' 2>/dev/null) || payload=""
if [ -z "$payload" ]; then
    echo "[WARN] 构造告警 JSON 失败（缺 jq？），已写入 journal" >&2
    exit 0
fi

if curl -fsS --max-time 10 -H 'Content-Type: application/json' -X POST -d "$payload" "$WEBHOOK_URL" >/dev/null 2>&1; then
    echo "[OK] 告警已推送到 webhook"
else
    echo "[WARN] webhook 推送失败，已写入 journal" >&2
fi
exit 0
