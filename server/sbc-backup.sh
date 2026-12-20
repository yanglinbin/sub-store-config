#!/bin/sh
# 备份 Sub-Store 的数据目录（/data/sub-store-data → /var/backups/sbc），
# 只保留最近 KEEP 份。备份目录 700、备份文件 600（里面有订阅与设置，属敏感数据）。
#
# 用法：sbc-backup.sh   （由 sbc-backup.timer 每天 04:20 调用，也可手动跑）
#
# 恢复（先停容器，再解开归档，再起容器）：
#   docker stop sub-store
#   tar -xzf /var/backups/sbc/sub-store-data-<时间戳>.tar.gz -C /data
#   chown -R root:root /data/sub-store-data && chmod 700 /data/sub-store-data && chmod 600 /data/sub-store-data/*
#   docker start sub-store
set -u
SRC=/data/sub-store-data
SRC_PARENT=/data
DEST=/var/backups/sbc
KEEP=30
PREFIX=sub-store-data

fail() {
    echo "[FAIL] $*" >&2
    exit 1
}

[ -d "$SRC" ] || fail "找不到 $SRC"
[ -s "$SRC/sub-store.json" ] || fail "找不到 $SRC/sub-store.json 或为空"
install -d -o root -g root -m 700 "$DEST" || fail "创建 $DEST 失败"

ts=$(date +%Y%m%d-%H%M%S)
tmp=$(mktemp "$DEST/.$PREFIX.XXXXXX") || fail "mktemp 失败"
trap 'rm -f "$tmp"' EXIT INT TERM

tar -czf "$tmp" -C "$SRC_PARENT" sub-store-data || fail "tar 打包失败"
tar -tzf "$tmp" 2>/dev/null | grep -q '^sub-store-data/sub-store\.json$' \
    || fail "备份校验失败：包里没有 sub-store.json"
chmod 600 "$tmp" || fail "chmod 失败"

out="$DEST/$PREFIX-$ts.tar.gz"
mv -f "$tmp" "$out" || fail "写入 $out 失败"
echo "[OK] 已备份 $out（$(du -h "$out" | cut -f1)，保留最近 $KEEP 份）"

ls -1t "$DEST/$PREFIX"-[0-9]*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
