# 服务器运维资产（阿里云 Linux + sing-box systemd + nginx 容器）

这里的全部内容只影响**这台服务器怎么跑**，不影响规则语义、也不改 `dist` 的发布流程
（CI 仍然构建并强推 `dist` 分支，见 `.github/workflows/build.yml`）。

服务器前提：

| 项 | 值 |
|---|---|
| sing-box | systemd 托管，unit 自带 `User=sing-box`，启动参数 `-C /etc/sing-box`，配置 `/etc/sing-box/config.json`，TUN 接口 `tun0` |
| Docker | 网段 `172.17.0.0/16` `172.18.0.0/16` `172.19.0.0/16` |
| nginx | 容器，宿主 `/data/nginx/html` → 容器 `/usr/share/nginx/html`，站点配置 `/data/nginx/conf/*.conf`，`sub-store.yilabao.top` 已有 443 server 块 |

## 清单

更新与切换脚本共用同目录下的 `sbc-sensitive.jq` 校验 AI 和 F1TV 的分流目标。使用安装脚本同步部署这三个文件。

| 文件 | 做什么 |
|---|---|
| `defaults/sbc-update` | 装到 `/etc/default/sbc-update`（**600 root:root**，含 token，只有 root 可读）：主订阅源为服务器专用自适应文件（`…/api/file/singbox-server`，`redirect=1`）；`singbox-server-ipv4` 仅作为旧 IPv4 兼容入口，由 `sbc-switch.sh ipv4` 按需使用 |
| `defaults/sbc-alert` | 装到 `/etc/default/sbc-alert`（600 root:root）：可选配置 `ALERT_WEBHOOK_URL`；已存在就不覆盖（重装不会改本地 webhook） |
| `sbc-update.sh` | 每天只拉**一份**自适应双栈主配置（`singbox-server`），过闸（下载 / 形状 / 节点数≥5 / `auto_redirect` / `v6-probe` 与 `default_interface_address` 自适应标记 / `sing-box check` / `/etc/sing-box` 下不许有额外 `*.json`）后暂存到 `/var/lib/sbc-update/config.adaptive.json` 并原子替换/重启；内容没变不重启；失败保留旧配置。**不再**每日下载或独立维护 `config.dual.json` / `config.ipv4.json`。暂存目录不能放 `/etc/sing-box`（`-C` 会合并所有 `*.json`）。`MODE=ipv4` 旧兼容模式下只暂存自适应配置，不覆盖生效文件。订阅源优先级：环境变量 > `/etc/default/sbc-update` > 内置默认 |
| `defaults/sbc-switch` | 装到 `/etc/default/sbc-switch`：`MODE=adaptive`（默认，推荐）或 `ipv4`（旧兼容）；已存在就不覆盖（重装不会改回默认） |
| `sbc-switch.sh` | `adaptive`（默认）切回单份自适应配置；`ipv4` 旧入口**按需**拉取 `singbox-server-ipv4` 并切换；`rollback [备份文件]` 回滚到指定/最近 `/etc/sing-box/config.json.bak.*`；`status` 查看当前模式与备份。切换/回滚后重启失败自动恢复切换前配置与模式 |
| `sbc-sync-dist.sh` | 把 `dist` 分支（单 commit，强推）同步到 `/data/nginx/html/sbc`，让客户端从本站拉 `.srs`；工作副本在 `/opt/sbc-dist`（可随时删掉重建）；部署前按 `singbox/template.json` 逐项校验本地规则引用（缺失、空文件、越界路径、符号链接均失败），并以 `.srs` 数量阈值兜底；失败时不触碰旧站点 |
| `sbc-backup.sh` | 把 `/data/sub-store-data` 打包成 `/var/backups/sbc/sub-store-data-<时间戳>.tar.gz`（先校验包里含 `sub-store.json`）；备份目录 700、备份文件 600；只保留最近 30 份；恢复命令见脚本头注释 |
| `sbc-alert.sh` | systemd `OnFailure` 告警入口（参数是失败单元名）：摘要写入 journal（`logger -t sbc-alert`，订阅 URL/token 已脱敏）；若 `/etc/default/sbc-alert` 配了 `ALERT_WEBHOOK_URL`，再 POST JSON 给 Orca webhook |
| `sbc-monitor.sh` | 每 5 分钟只读检查 urltest 当前节点/失败率、节点组健康、同步新鲜度、sing-box 异常退出、IPv6 探针质量；告警复用 `sbc-alert`，自带 30m 冷却/去重/恢复；`--simulate` 离线演示，不发送真实通知 |
| `install.sh` | 幂等安装：脚本 → `/usr/local/bin`（700）、单元 → `/etc/systemd/system`、`defaults/sbc-update` → `/etc/default/`（600，覆盖）、`defaults/sbc-switch` 与 `defaults/sbc-alert` → `/etc/default/`（已存在不覆盖）、`daemon-reload`、启用 4 个 timer |
| `systemd/sbc-update.service` | `oneshot`，跑 `sbc-update.sh`；带 `OnFailure=sbc-alert@%n.service` |
| `systemd/sbc-update.timer` | `OnCalendar=*-*-* 05:00:00`、`Persistent=true`、`RandomizedDelaySec=300` |
| `systemd/sbc-sync-dist.service` | `oneshot`，跑 `sbc-sync-dist.sh`；带 `OnFailure=sbc-alert@%n.service` |
| `systemd/sbc-sync-dist.timer` | 同上，`OnCalendar=*-*-* 04:40:00`（早于更新，先刷静态站点） |
| `systemd/sbc-backup.service` | `oneshot`，跑 `sbc-backup.sh`；带 `OnFailure=sbc-alert@%n.service` |
| `systemd/sbc-backup.timer` | `OnCalendar=*-*-* 04:20:00`、`Persistent=true`、`RandomizedDelaySec=120`（早于 04:40 同步与 05:00 更新，先留好当天更新前的数据） |
| `systemd/sbc-alert@.service` | `oneshot` 模板单元，`%i` 是失败单元名，跑 `sbc-alert.sh %i` |
| `systemd/sbc-monitor.service` | `oneshot`，跑 `sbc-monitor.sh`；带 `OnFailure=sbc-alert@%n.service` |
| `systemd/sbc-monitor.timer` | `OnCalendar=*:0/5`、`Persistent=true`、`RandomizedDelaySec=30` |
| `nginx/sbc-static.conf` | 片段：`location /sbc/` 别名到静态目录 |

> `sbc-update.service`、`sbc-sync-dist.service`、`sbc-backup.service` 都带 `OnFailure=sbc-alert@%n.service`：
> 任一单元失败时会启动 `sbc-alert@<单元名>.service`，把告警写进 journal 并按配置推送 webhook。

### 轻量健康监控

`sbc-monitor.timer` 每 5 分钟只读检查一次，不重启、不改配置：

| 指标 | 判定 | 恢复 |
|---|---|---|
| 控制面 | `/version` 不可达 | 下次可达自动清除 |
| 延迟/失败率 | urltest `now` 为空，或成员没有任何探测结果 | 有可用成员即恢复 |
| 节点组健康 | urltest 的成员为空/无探测结果 | 成员恢复即恢复 |
| 同步新鲜度 | `config.adaptive.json` 超过 48h 未更新 | 文件更新即恢复 |
| 异常退出 | sing-box 单元 inactive；`NRestarts` 增长 | 单元 active 即恢复 |
| IPv6 探测质量 | 默认接口有公网 IPv6 但配置缺 `v6-probe` | 补回探针即恢复 |
| DNS 质量 | 固定样本 3 域名，每个连续 2 次失败；空 AAAA 属预期 | 全部成功即恢复 |
| AI 选择器 | `ai` 当前出口不在允许的地区组/`proxies`/`DIRECT` 内 | 回到允许出口即恢复 |
| 测速空闲 | urltest 结果过期时主动调用只读 `/group/<name>/delay` 复核；成功视为空闲停止 | 复核成功即恢复 |
| 测速真实故障 | 主动复核连续 2 次失败；不把单次超时当故障 | 下一次复核成功即恢复 |

告警先写 `/var/lib/sbc-monitor/state.json`（600），同 key 30 分钟冷却；同一轮多个组异常合并成一条
webhook，恢复时只清 active 标记。单次运行有 120s 超时和 256M 内存上限，避免拖垮定时任务。
真正的外发仍走 `sbc-alert.sh` 的 `ALERT_WEBHOOK_URL`，monitor 不直接 POST。离线验证：

```sh
sudo /usr/local/bin/sbc-monitor.sh --simulate   # 只演示去重/冷却/恢复，不发送真实通知
sudo /usr/local/bin/sbc-monitor.sh --dry-run    # 只读检查，不写状态
```

局限：`/proxies` 只给最近一次延迟，monitor 用“当前节点为空/探测结果不新鲜”近似失败率，
不做长期分位数；真正的失败率需要另建采样存储。`--simulate` 只验证告警状态机，不验证真实
webhook 投递；本轮没有在 ali 上安装 timer 或发送通知。

## 流量分层

```
                         ┌──────────────────────────────────────────────────────┐
  宿主进程（curl 等）     │  nft: inet sing-box 打 mark ─┐                        │
  容器（172.17/18/19）    │  出网在 PREROUTING 即被接管 ─┤→ ip rule 9000+ → 表 2022 │──► tun0 ──► 节点
                         │  （按 mark，不按网段）       ┘                        │
                         │                                                      │
  外部访问容器发布端口    │  nft: ct status dnat → mark 0x233 → 命中 "local" 表    │──► eth0 直出
                         └──────────────────────────────────────────────────────┘
```

三类流量：宿主和容器**出网**走 tun0 → 节点；被 DNAT 过的**端口回程**走主表直出
（否则回包会从节点出口回去，TCP 直接断）；容器访问私网同样落在主表。

这是 sing-box 官方的 `auto_redirect`（1.10+，仅 Linux，需要 `auto_route`）：用 nftables + mark 实现，
启动时自动插入 Docker 兼容规则（`ct status dnat → mark 0x233`）。规则全在 sing-box 里，重启即重建：

- `ip rule`：`9000/9001/9002/32768`（sing-box 维护，**不再有** 90/98/100）
- `nft`：`table inet sing-box` + `ip mangle` 里的 Docker 兼容规则
- 新增容器网段无需改任何脚本

这是**唯一方案**。早期手写的 `ip rule` + `conntrack mark` 脚本（`docker-via-tun.sh`）已删除 ——
需要时从 git 历史取回，但先确认内核/`nft` 为什么不可用。


## 安装（三步）

```bash
# 1. 装脚本与单元（幂等，升级后重跑一次即可）
sudo ./server/install.sh

# 2. 把 nginx 片段贴进 sub-store.yilabao.top 的 443 server 块（location / 之前），重载
#    server/nginx/sbc-static.conf 的内容：
#    location /sbc/ { alias /usr/share/nginx/html/sbc/; ... }
docker exec <nginx 容器名> nginx -t && docker exec <nginx 容器名> nginx -s reload

# 3. 手动跑一次，确认输出是 [OK]
sudo /usr/local/bin/sbc-sync-dist.sh
sudo /usr/local/bin/sbc-update.sh
```

`install.sh` 的告警（找不到 `git`/`rsync`/`sing-box`/`tar`/`jq` 等）只是提示，对应脚本运行时才会真失败。

## 日常运维

| 想做的事 | 命令 |
|---|---|
| 立刻刷新静态站点 | `sudo systemctl start sbc-sync-dist.service`（或 `sudo /usr/local/bin/sbc-sync-dist.sh`） |
| 立刻重拉配置 | `sudo systemctl start sbc-update.service`（或 `sudo /usr/local/bin/sbc-update.sh`） |
| 查看当前模式/暂存/备份 | `sudo /usr/local/bin/sbc-switch.sh status` |
| 切回自适应双栈 | `sudo /usr/local/bin/sbc-switch.sh adaptive` |
| 强制旧 IPv4 兼容模式 | `sudo /usr/local/bin/sbc-switch.sh ipv4`（按需下载，不参与每日更新） |
| 回滚到上一份备份 | `sudo /usr/local/bin/sbc-switch.sh rollback` |
| 手动备份 Sub-Store 数据 | `sudo systemctl start sbc-backup.service`（或 `sudo /usr/local/bin/sbc-backup.sh`） |
| 查看备份 | `ls -la /var/backups/sbc`（目录 700、文件 600；只保留最近 30 份） |
| 恢复 Sub-Store 数据 | 先 `sudo docker stop sub-store`；再 `sudo tar -xzf /var/backups/sbc/sub-store-data-<时间戳>.tar.gz -C /data && sudo chown -R root:root /data/sub-store-data && sudo chmod 700 /data/sub-store-data && sudo chmod 600 /data/sub-store-data/*`；最后 `sudo docker start sub-store` |
| 查看失败告警 | `journalctl -t sbc-alert -n 20`（同一次失败也可看 `journalctl -u <失败的 unit>`） |
| 配置告警 webhook | 编辑 `/etc/default/sbc-alert` 的 `ALERT_WEBHOOK_URL=...`（600，仅 root；不配则只写 journal） |
| 看重启/同步日志 | `journalctl -u sbc-update -u sbc-sync-dist -u sbc-backup -n 100` / `journalctl -u sing-box -n 100` |
| 看定时器下次触发 | `systemctl list-timers 'sbc-*'` |
| 临时换订阅源/仓库 | `SUBSTORE_FILE_URL=… sbc-update.sh`、`REPO=… sbc-sync-dist.sh` |
| 回滚配置 | `sudo /usr/local/bin/sbc-switch.sh rollback`，或手工 `sudo install -o root -g sing-box -m 640 /etc/sing-box/config.json.bak.<时间戳> /etc/sing-box/config.json && sudo systemctl restart sing-box` |
| 备份清单 | `ls -1t /etc/sing-box/config.json.bak.*`（只保留最近 3 份） |
| 静态目录直接看 | `ls /data/nginx/html/sbc`、`curl -I https://sub-store.yilabao.top/sbc/build-info.json` |

## 升级 sing-box

2026-12-29 已在宿主机部署 `v1.15.0-beta.6`，保留 systemd 和自适应模式。部署使用 `main` 的 `c1cf8d5` 和 `dist` 的 `e0b925f`。当次验证覆盖 14 个远程规则集、22 个节点、两条 Linux `bypass` 规则，以及自适应和强制 IPv4 两份服务器配置。

保留宿主机 systemd 和 `User=sing-box`。先从仓库根目录运行 `sudo ./server/install.sh` 更新脚本，尤其是识别合并 AI 标签的更新和切换脚本。确认新版 dist 已发布、Sub-Store 的模板和脚本同版。安排维护窗口并保留独立的服务器控制台连接。

在 root Bash 中执行。先核对 `ExecStart` 指向下方 `bin`，如路径不同请按实际路径设置。备份目录含订阅密钥，应仅允许 root 访问。

```bash
set -euo pipefail
systemctl show sing-box -p ExecStart -p User
bin=$(readlink -f "$(command -v sing-box)")
cfg=/etc/sing-box/config.json
site=/data/nginx/html/sbc
backup=$(mktemp -d /root/sbc-upgrade.XXXXXXXX)
echo "记录回滚目录 $backup 和程序路径 $bin"
cd "$backup"
version=1.15.0-beta.6
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) exit 1 ;;
esac
pkg="sing-box-$version-linux-$arch"
url="https://github.com/SagerNet/sing-box/releases/download/v$version"
curl -fL --retry 3 "$url/$pkg.tar.gz" -o "$pkg.tar.gz"
sha256sum "$pkg.tar.gz"
```

与官方发布页的相应架构 SHA-256 核对一致后继续。记录原来启用的定时器，维护期间暂停同步和更新，确认两个 service 均已结束。

```bash
tar -xzf "$pkg.tar.gz" "$pkg/sing-box"
"$pkg/sing-box" version
"$pkg/sing-box" check -c "$cfg"
systemctl stop sbc-sync-dist.timer sbc-update.timer
systemctl is-active sbc-sync-dist.service sbc-update.service && exit 1
cp -a "$bin" sing-box.old
cp -a "$cfg" config.old
cp -a "$site" site.old
mkdir -m 700 stash.old
if test -d /var/lib/sbc-update; then
  cp -a /var/lib/sbc-update/. stash.old/
fi
if test -f /etc/default/sbc-switch; then
  cp -a /etc/default/sbc-switch mode.old
fi
MODE=adaptive
if test -f mode.old; then . ./mode.old; fi
install -m 755 "$pkg/sing-box" "$bin.new"
mv -f "$bin.new" "$bin"
/usr/local/bin/sbc-sync-dist.sh
SBC_SING_BOX="$bin" /usr/local/bin/sbc-update.sh
# 强制 IPv4 模式下更新脚本只暂存自适应配置，另拉并激活新版 IPv4 文件。
case "$MODE" in
  ipv4|6) SBC_SING_BOX="$bin" /usr/local/bin/sbc-switch.sh ipv4 ;;
esac
jq -e 'any(.inbounds[]; .type == "tun" and .auto_redirect == true)
  and ([.route.rules[] | select(.action == "bypass")] |
    length == 2 and all(has("outbound") | not) and
    (map(.rule_set) | sort) == ["lancidr","proxy-apps"])' "$cfg"
"$bin" check -c "$cfg"
systemctl restart sing-box
systemctl is-active sing-box
journalctl -u sing-box -n 60 --no-pager
```

确认没有 FATAL，测试宿主与容器的直连、代理和 DNS。服务器文件使用 `redirect=1`，TUN 启用 `auto_redirect`，只有 `proxy-apps` 与 `lancidr` 改成不带 outbound 的 `bypass`。实际转发需在 Linux 上验证。桌面端省略该参数。`ipv4=1` 可叠加。EasyTier 的 `10.126.126.0/24` 与 `100.100.100.101/32` 绕过 TUN，`et.net` 优先交给该 MagicDNS。验证通过后用 `systemctl start sbc-sync-dist.timer sbc-update.timer` 恢复原先在用的定时器。

任一步失败时停止升级。若已替换程序，用记录的目录和路径重新设置 `backup`、`bin`，确认备份齐全后执行以下回滚。同步目录会恢复为备份快照。先保持定时器停用，待发布源与旧版兼容再恢复。

```bash
set -eu
cd "$backup"
test -x sing-box.old && test -s config.old && test -d site.old && test -d stash.old || exit 1
systemctl stop sbc-sync-dist.timer sbc-update.timer sing-box
install -m 755 sing-box.old "$bin.old"
mv -f "$bin.old" "$bin"
rsync -a --delete site.old/ /data/nginx/html/sbc/
mkdir -p /var/lib/sbc-update
rsync -a --delete stash.old/ /var/lib/sbc-update/
if test -f mode.old; then cp -a mode.old /etc/default/sbc-switch; fi
install -o root -g sing-box -m 640 config.old /etc/sing-box/config.json
"$bin" check -c /etc/sing-box/config.json
systemctl start sing-box
systemctl is-active sing-box
journalctl -u sing-box -n 40 --no-pager
```

## Sub-Store 容器与日志限额

Sub-Store 以独立容器跑在 `sub_store_net` 里（nginx 容器也在这个网络内，反向代理到 `sub-store`）：

| 项 | 值 |
|---|---|
| 容器名 | `sub-store` |
| 镜像 | 固定本地 tag `xream/sub-store:20261229-1801b7047881`，Sub-Store v2.46.1 |
| 数据 | 宿主 `/data/sub-store-data` → 容器 `/opt/app/data`（`sbc-backup.sh` 备份的就是它） |
| 网络 | `sub_store_net`（bridge） |
| 日志 | `--log-driver json-file --log-opt max-size=10m --log-opt max-file=3`（单容器最多约 30 MB） |
| 重启策略 | `unless-stopped` |

2026-12-29 升级时核对了 Docker Hub 的 Linux amd64 清单摘要 `sha256:1801b704788131a94417c8e61819272eeb496a28d7c381c9555a955138067f9f`。原容器已停止并保留为 `sub-store-pre115`，旧镜像为 `xream/sub-store:20261021`。两个容器共享宿主机数据目录，不能同时启动。新版沿用原有环境变量、网络和日志限额。

升级前确认备份可用。下面用 root Bash 保存旧容器和数据快照，按日期和镜像 ID 生成可追踪的本地 tag。核对环境变量与端口、挂载、网络，保留自定义参数。环境文件含敏感值，不要提交或写入日志。

```bash
set -euo pipefail
umask 077
work=$(mktemp -d /root/sub-store-upgrade.XXXXXXXX)
cd "$work"
echo "记录回滚目录 $work"
docker inspect sub-store > old.json
jq -r '.[0].Config.Env[] | select(startswith("SUB_STORE_") or startswith("TIME_ZONE="))' old.json > env
docker pull xream/sub-store:latest
id=$(docker image inspect xream/sub-store:latest --format '{{.Id}}')
tag="xream/sub-store:$(date +%Y%m%d)-${id:7:12}"
docker tag "$id" "$tag"
docker image inspect "$tag" --format '{{.Id}} {{json .RepoDigests}}' > image.txt
echo "$tag" >> image.txt
docker stop sub-store
cp -a /data/sub-store-data data.old
docker rename sub-store sub-store-old
docker run -d --name sub-store --restart unless-stopped \
  --network sub_store_net --env-file env \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  -v /data/sub-store-data:/opt/app/data "$tag"
docker inspect sub-store --format '{{.Config.Image}} {{json .HostConfig.LogConfig}}'
docker logs --tail 30 sub-store
```

从前端检查订阅、文件和脚本，验证 `singbox-server` 能生成可用配置。把 `image.txt` 中的 tag、镜像 ID、摘要和升级时间记入运维日志，更新上表。验证前保留旧容器，注意旧容器的自动重启策略，避免两个实例同时写入数据目录。

若新容器启动或数据验证失败，先停止并移走新容器，然后恢复数据快照与旧容器。仅在旧容器已改名后执行。

```bash
cd "$work"
docker inspect sub-store-old >/dev/null
if docker inspect sub-store >/dev/null 2>&1; then
  docker stop sub-store
  docker rename sub-store sub-store-failed
fi
rsync -a --delete data.old/ /data/sub-store-data/
docker rename sub-store-old sub-store
docker start sub-store
```

## 自托管规则集

- 仓库变量 `RULES_BASE_URL = https://sub-store.yilabao.top/sbc` → CI 构建时 `BASE_URL` 用它，
  客户端配置里的 `rule_set.url` 全部指向自己域名，当前为 14 个合并规则集，MIN_SRS=14。
- 因此 `sbc-sync-dist.sh` 必须跑在**构建之后**。定时器按**服务器本地时间**：04:40 同步 dist、05:00 拉配置；
  CI 的日构建是 04:00 UTC（服务器 UTC+8 时＝当天 12:00），push 后可手动 `systemctl start sbc-sync-dist.service` 立刻生效。
- `sbc-sync-dist.sh` 在 `rsync` 前读取 `build-info.json` 与 `singbox/template.json`，逐项确认该基址下的规则文件存在、非空、
  可读且位于 `singbox/rules/` 安全路径内；任何一项不通过都保留旧版静态目录，避免模板先引用 404 文件。
- 规则集采用默认的一天更新周期和本地缓存（`/var/lib/sing-box/cache.db`）：同步新 `dist` 后仅重启 sing-box 可能复用旧规则集，
  应核对 `journalctl -u sing-box` 里 `updated rule-set` 是否覆盖全部模板引用；需要立即生效时，先备份并移走 `cache.db`（含 FakeIP 映射）
  再重启，确认全部规则集重新加载且日志无 `FATAL`。本次 2026-12-21 优化同步即按此流程处理。
- 静态站点挂了不会让客户端起不来：`.srs` 有 `cache_file` 本地缓存；
  真出事可把 `RULES_BASE_URL` 改回 jsDelivr 的 `https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist` 重跑 CI。
- Sub-Store 里 `singbox-server` / `singbox` 两个文件的模板与脚本 URL 也已指向自己域名，
  `singbox` 使用**直连变体** `template.json`（规则集就在本机 nginx，不需要经代理下载），
  因此 sing-box 启动不再依赖「节点必须活着」。

## 故障模式

| 症状 | 原因 | 处理 |
|---|---|---|
| 客户端能连上但 DNS 结果全 `198.18.x` 却打不开网页 | fakeip 必须配 TUN：只用 `mixed-in` 而关掉 tun 时，fakeip 域名没有设备承载 | 保留 tun 入站；或用 `noCache=true` 且不启用 fakeip 的变体 |
| 外部访问容器发布的端口（80/443）连上就断 | DNAT 回程包被拉进 tun，从节点出口回去 | 确认 `nft list ruleset \| grep "ct status dnat"` 有 Docker 兼容规则、`table inet sing-box` 存在；`systemctl restart sing-box` 会重建 |
| 容器完全断网 | 订阅源指错成桌面共用文件（配置里没有 `auto_redirect`），容器悄悄退回直连 | `sbc-update` 有强制闸会拒绝这种配置；手工排查：`grep -c '"auto_redirect": true' /etc/sing-box/config.json` 应为 1 |
| 客户端 Windows 上配置 `FATAL`：`auto_redirect is only supported on Linux` | `auto_redirect` 仅 Linux 支持，写进共用模板会让桌面端失败 | 模板保持不带该字段，只在服务器链接上用 `&redirect=1` 注入（见主 README） |
| `sbc-update` 天天 `[FAIL] 节点数只有 0 个` | 订阅失效/机场面板改路径 | 修 Sub-Store 订阅；脚本不会替换旧配置，服务仍在跑 |
| `sbc-update` 报缺少 `v6-probe` / `default_interface_address` | 订阅源还指向旧模板/旧文件，或 `sbc-sync-dist` 没同步 | 先同步 `dist`，确认 `singbox-server` 使用同一自适应模板与脚本；失败会保留旧配置 |
| 服务器想临时强制 IPv4 | 自适应在“有地址无连通”下已回退 IPv4；如需彻底关闭 IPv6 | `sudo /usr/local/bin/sbc-switch.sh ipv4`，恢复用 `adaptive` |
| 站点 404 `/sbc/...` | nginx 片段没贴或没 reload，或 `sbc-sync-dist` 没跑过 | `curl -I …/sbc/build-info.json`；`journalctl -u sbc-sync-dist` |
| `sbc-update` / `sbc-sync-dist` / `sbc-backup` 定时任务失败 | systemd 触发 `OnFailure=sbc-alert@%n.service` | 看 `journalctl -t sbc-alert -n 20` 与 `journalctl -u <unit>`；配了 `ALERT_WEBHOOK_URL` 还会推送告警 |
