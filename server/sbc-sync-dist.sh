#!/bin/sh
# 把 dist 分支同步到 nginx 的静态目录，让客户端从自己的域名拉规则集
# （https://sub-store.yilabao.top/sbc/...），不再依赖 jsDelivr/GitHub raw。
#
# dist 分支是 CI 每天强推的「单 commit」分支，所以永远 --depth 1 -f 覆盖，
# 不做 merge、不保留历史。nginx 容器把宿主的 /data/nginx/html 挂成 /usr/share/nginx/html，
# 因此 DEST 在容器里看就是 /usr/share/nginx/html/sbc/。
#
# 用法：sbc-sync-dist.sh       （由 sbc-sync-dist.timer 每天 04:40 调用，也可手动跑）
set -u

REPO="${REPO:-https://github.com/yanglinbin/sub-store-config.git}"
BR="${BR:-dist}"
SRC="${SRC:-/opt/sbc-dist}"
DEST="${DEST:-/data/nginx/html/sbc}"
MIN_SRS=15   # 数量兜底；权威检查是下方逐项校验模板引用的规则文件

die() {
    echo "[FAIL] $*" >&2
    exit 1
}

command -v git >/dev/null 2>&1 || die "找不到 git"
command -v rsync >/dev/null 2>&1 || die "找不到 rsync"
command -v jq >/dev/null 2>&1 || die "找不到 jq"

# 1) 取分支：首次 clone，之后强制对齐到远端（dist 只有一个 commit）
#    git 走 sing-box 的 tun 出去；tun0 刚重建的几秒内 TCP 会悬着，
#    lowSpeedTime 让"连不上"在 20 秒内失败，再由外层重试
GIT="git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20"
export GIT_TERMINAL_PROMPT=0

fetch_once() {
    if [ -d "$SRC/.git" ]; then
        $GIT -C "$SRC" fetch --depth 1 --force origin "$BR" || return 1
        $GIT -C "$SRC" reset --hard FETCH_HEAD || return 1
        $GIT -C "$SRC" clean -fdx || return 1
    else
        mkdir -p "$(dirname "$SRC")" || return 1
        $GIT clone -b "$BR" --depth 1 "$REPO" "$SRC" || return 1
    fi
    git -C "$SRC" rev-parse --verify -q HEAD >/dev/null
}

i=0
while [ "$i" -lt 3 ]; do
    i=$((i + 1))
    fetch_once && break
    if [ "$i" -lt 3 ]; then
        echo "[WARN] 第 $i 次取 dist 失败（网络/tun 未就绪？），5 秒后重试" >&2
        sleep 5
    fi
done
[ -d "$SRC/.git" ] && git -C "$SRC" rev-parse --verify -q HEAD >/dev/null \
    || die "git fetch/clone 连续 3 次失败（网络或仓库地址不对）"

# 2) sanity：宁可让站点停在上一次的内容，也不 rsync 一份残缺产物（--delete 会把旧文件删光）
[ -f "$SRC/build-info.json" ] || die "$SRC/build-info.json 不存在，dist 分支产物不完整"
[ -f "$SRC/singbox/template.json" ] || die "$SRC/singbox/template.json 不存在，dist 分支产物不完整"
srs=$(find "$SRC/singbox/rules" -maxdepth 1 -type f -name '*.srs' 2>/dev/null | wc -l)
[ "$srs" -ge "$MIN_SRS" ] || die "$SRC/singbox/rules 只有 $srs 个 .srs（< $MIN_SRS），产物不完整"

# 3) 逐项校验模板引用的本地规则文件。任何一项失败都在 mkdir/rsync 前退出，旧站点保持不变。
base_url=$(jq -er '.baseUrl | select(type == "string" and length > 0)' "$SRC/build-info.json") \
    || die "$SRC/build-info.json 缺少合法的 baseUrl"
case "$base_url" in
    http://*|https://*) ;;
    *) die "$SRC/build-info.json 的 baseUrl 协议非法" ;;
esac
base_url="${base_url%/}"
[ -n "$base_url" ] || die "$SRC/build-info.json 的 baseUrl 不能为空"

remote_modules=$(jq -er '.counts.remoteModules // 0 | select(type == "number" and . >= 0)' \
    "$SRC/build-info.json") || die "$SRC/build-info.json 的 counts.remoteModules 非法"
jq -e '.route.rule_set | type == "array" and length > 0 and all(.[]; (.url | type) == "string" and (.url | length) > 0)' \
    "$SRC/singbox/template.json" >/dev/null \
    || die "$SRC/singbox/template.json 的 route.rule_set 为空或 URL 非法"

total_refs=$(jq -er '.route.rule_set | length' "$SRC/singbox/template.json") \
    || die "无法读取模板中的 rule_set 数量"
local_count=$(jq --arg base "$base_url/" \
    '[.route.rule_set[] | select(.url | startswith($base))] | length' \
    "$SRC/singbox/template.json") \
    || die "无法统计模板中的本地规则引用"
[ "$local_count" -ge 1 ] || die "模板没有引用 build-info.baseUrl 下的本地规则文件"
if [ "$remote_modules" -eq 0 ] && [ "$local_count" -ne "$total_refs" ]; then
    die "模板有 $((total_refs - local_count)) 个规则集 URL 不属于 build-info.baseUrl"
fi
foreign_rules=$(jq -r --arg base "$base_url/" \
    '.route.rule_set[] |
     select((.url | startswith($base)) | not) |
     select(.url | contains("/singbox/rules/")) | .url' \
    "$SRC/singbox/template.json") \
    || die "无法检查模板中的异常规则路径"
[ -z "$foreign_rules" ] || die "模板含不属于 build-info.baseUrl 的本地规则路径"

refs=$(jq -r --arg base "$base_url/" \
    '.route.rule_set[] | select(.url | startswith($base)) | .url | ltrimstr($base)' \
    "$SRC/singbox/template.json") \
    || die "无法提取模板中的规则文件引用"

checked=0
while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    case "$rel" in
        singbox/rules/*) name=${rel#singbox/rules/} ;;
        *) die "模板规则路径不在 singbox/rules 下: $rel" ;;
    esac
    case "$name" in
        ''|.|..|*/*|*\\*|*%*|*..*|*[!A-Za-z0-9._-]*)
            die "模板规则路径异常: $rel"
            ;;
        *.srs|*.json) ;;
        *) die "模板规则文件类型不支持: $rel" ;;
    esac
    file="$SRC/$rel"
    [ ! -L "$file" ] || die "模板规则文件不能是符号链接: $rel"
    [ -f "$file" ] || die "模板引用的规则文件缺失: $rel"
    [ -r "$file" ] || die "模板引用的规则文件不可读: $rel"
    [ -s "$file" ] || die "模板引用的规则文件为空: $rel"
    case "$name" in
        *.json) jq -e . "$file" >/dev/null || die "模板引用的 JSON 规则文件无效: $rel" ;;
    esac
    checked=$((checked + 1))
done <<EOF
$refs
EOF
[ "$checked" -eq "$local_count" ] \
    || die "模板引用校验数量不一致：期望 $local_count，实际 $checked"

# 4) 部署。--delete 让远端删掉的模块也从站点消失；排除 .git 免得把仓库历史暴露出去
mkdir -p "$DEST" || die "创建 $DEST 失败"
rsync -a --delete --exclude '.git' "$SRC/" "$DEST/" || die "rsync 到 $DEST 失败"
# nginx 容器里的 worker 是 nginx 用户，靠 o+rX 才读得到
chmod -R a+rX "$DEST" || die "chmod 失败"

echo "[OK] dist 已同步到 ${DEST}（${srs} 个 .srs，${checked} 个模板引用已校验，commit $(git -C "$SRC" rev-parse --short HEAD)）"
