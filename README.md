# sub-store-config

用 Sub-Store 一条链接下发**完整可跑的配置**（sing-box 1.15），规则集自建、模块化、可 git 追溯。

- 节点：只来自你的机场订阅，Sub-Store 负责过滤/去重/排序
- sing-box：只维护**一份自适应双栈配置**；纯 IPv4 网络自动只跑 IPv4，正常双栈优先 IPv4 并保留可用 IPv6，IPv6 有地址无连通/切网时自动回退（旧 `singbox-ipv4` 链接保留为强制 IPv4 兼容入口）
- 规则：唯一上游 `Loyalsoldier/clash-rules`，分流定义见 `rules/order.yaml` 和 `rules/modules.yaml`
- 策略组：极简 `proxies` / `f1tv` / `ai` / `direct` / `final` + 按地区自动生成的节点组
- 产物：CI 构建后推 `dist` 分支，Sub-Store 直接引用

## 规则与 DNS 分流

客户端和服务器使用 **sing-box v1.15.0-beta.6**。先按 [服务器升级与回滚](server/README.md#升级-sing-box) 更新程序和同步脚本，再切换订阅。旧版无法读取新版缓存和证书固定字段。

在 `rules/modules.yaml` 维护来源，在 `rules/order.yaml` 维护匹配顺序。构建先计算原始 `direct ∩ proxy` 得到 `direct-pinned`，再做同分流目标去重。相邻、同目标、同类型的模块合并，标签用 `--` 连接。精确域名与后缀共用一条规则，IP、进程、关键词和正则各自独立匹配。

当前 25 个模块生成 14 个二进制规则集，服务器同步下限也为 14。下表每行对应一个规则集，按命中顺序排列。

| 来源模块 | 分流目标 |
|---|---|
| overrides、subscription | proxies |
| ai-openai、ai-claude、ai-gemini、ai-copilot | ai |
| ai-cn、selfhost、private | direct |
| f1tv（仅域名） | f1tv |
| microsoft、apple、icloud、steam-domain | direct |
| proxy-apps（防回环进程） | direct |
| google、gfw | proxies |
| direct-pinned | direct |
| proxy | proxies |
| direct | direct |
| steam-ip、selfhost-ip | direct |
| lancidr（排除 FakeIP 地址池） | direct |
| cncidr | direct |
| telegramcidr | proxies |

未命中时使用 `final`。首个 IP 规则集前执行不指定服务器的 `resolve`，让 mixed 入站和嗅探还原出的域名同样经过 DNS 分流。节点自身的域名仍由 `local-dns` 直连解析，避免依赖代理启动。

1. EasyTier 的 `et.net` 后缀优先使用 `100.100.100.101` 的 UDP MagicDNS。TUN 排除该地址和 `10.126.126.0/24`，防回环清单覆盖核心与 GUI 进程及其 Windows 版本。未运行 EasyTier 时这些地址仍被排除，使用重叠网段或自定义 MagicDNS 时请同步修改模板。
2. 内网后缀走本地解析。对公网 AAAA 查询，默认接口须有公网 IPv6 地址且通过 `v6-probe`，否则返回空答。NTP 域名走本地解析。
3. 域名分段依上表顺序匹配。`proxy` 先于含裸 `cn` 后缀的 `direct`，避免境外 .cn 域名被抢先直连。直连先用阿里 DNS，1 秒内有响应即返回，否则交给 DNSPod，允许真实 AAAA。代理、AI 和 F1TV 的 A 请求使用 FakeIP，AAAA、HTTPS 和 SVCB 返回 NOERROR 空答。
4. 未知域名也对 AAAA、HTTPS 和 SVCB 空答。A 请求并发查询本地和两路境外 DNS，本地答案命中直连 IP 集时可抢先返回，否则使用境外结果。其余查询类型交给本地 DNS。

缓存启用 `buffer_size: 1MB` 和 `flush_interval: 10s`。Sub-Store 保留节点的 `tls.certificate_sha256` 与 `tls.client_certificate_sha256`，实测 beta.6 的 Hysteria2 出站支持前者，后者用于入站校验客户端证书。若订阅将后者写入出站，`sing-box check` 会报 `unknown field`。请在订阅源修正字段方向，脚本保留原值。

### 让 Docker 容器也走代理（仅 Linux 服务器）

用 sing-box 官方的 `auto_redirect`（1.10+，仅 Linux，需 `auto_route`）。官方文档原话：
*auto_redirect is always recommended on Linux … avoids conflicts between TUN and Docker bridge networks* ——
它按 **mark** 接管宿主机和容器的出网（不看网段，新增 Docker 网络无需改任何脚本），
并自动插入 Docker 兼容规则把这些包排除在 tun 之外：

```
ip rule 9000 / 9001 / 9002 / 32768      ← sing-box 启动时自己维护
table inet sing-box  +  ip mangle       ← ct status dnat → mark 0x233（端口回程走主表直出）
```

该字段**只支持 Linux**，写进共用模板会让 Windows 客户端直接 `FATAL`
（非 Linux 环境：`initialize inbound[0]: auto_redirect is only supported on Linux`）。
所以 Sub-Store 里是**两份文件、同一个模板**：

| 文件 | 脚本参数 | 谁用 |
|---|---|---|
| `singbox-server` | `…#name=default&noCache=true&redirect=1` | 服务器（`/etc/default/sbc-update` 指过去） |
| `singbox` | `…#name=default&noCache=true` | Windows / 桌面 |

这是**唯一方案**：早期手写的 `ip rule` + `conntrack mark` 脚本已删除（需要时见 git 历史）。

## 策略组

| 组（按显示顺序） | 成员顺序 | 默认 |
|---|---|---|
| `proxies` | 地区组 → 全部节点 → `DIRECT` | 第一个地区组 |
| `f1tv` | `美国` → 其他地区组 → `proxies` → `DIRECT` | `美国` |
| `ai` | `美国` → `新加坡` → `日本` → 其他地区组 → `proxies` → `DIRECT` | 美国→新加坡→日本中首个有节点的地区（全缺退 `proxies`） |
| `direct` | `DIRECT` → 地区组 → `proxies` | `DIRECT` |
| `final` | `DIRECT` → `proxies` → 地区组 | `DIRECT`（未命中默认直连） |
| 地区组（排最后） | 该地区节点（url-test） | — |

- 地区组只保留常用 5 个：**香港 / 台湾 / 日本 / 美国 / 新加坡**（`config/regions.yaml`）。
  其余国家（阿根廷、澳大利亚、加拿大、法国、印度、俄罗斯、土耳其、乌克兰…）**不单独建组**，
  节点仍在 `proxies` 组里可手动选。
- 测速：`interval 180s`、`tolerance 80ms`、`idle_timeout 15m`。
  sing-box 的 urltest 默认 `interrupt_exist_connections: false`，切换时不打断已有连接。健康检查是
  outbound 内部连接，不经过路由规则，命中规则与否无影响。选值依据与模拟/实测见
  `docs/performance-baseline.md`。
- `config/node-filter.yaml` 的 `region_exclude_regex`（默认 `下载专用|x0\.01`）会把这类节点
  **只从地区组里剔除**，仍保留在 `proxies`，避免 url-test 选中它们承载日常流量。
  2026-12-21 起不再把 `电信` 当排除词：它只是接入方式，旧规则把 22 个节点里的 14 个误筛出地区组。

### 境外 AI 服务

`rules/custom/ai-*.yaml` 只收各厂商官方域名，四类规则分别保留（`ai-openai` / `ai-claude` /
`ai-gemini` / `ai-copilot`），但 route 全部落到同一个 `ai` 选择器。成员按
美国 → 新加坡 → 日本 → 其他地区组 → `proxies` → `DIRECT` 排列；默认取前三个地区中
**第一个实际有节点的组**，三组全缺时退到 `proxies`，不会自动落到 `DIRECT`。手动选择始终保留。

`ai` 只做**静态默认选择**：运行中某个地区 url-test 失败时，sing-box 不会自动把
`ai` 切到下一个国家；用户可手动改选。地区组内部仍按各自 url-test 在同地区节点间测速切换。
这是“默认地区回退”与“运行时跨区故障切换”的明确区别。

国内 AI API 在 `rules/custom/ai-cn.yaml` 按实际域名直连（DeepSeek/Moonshot/百炼/智谱/千帆/火山方舟/
MiniMax/百川等 API 主机），不在这里列整域，避免扩大共享域名。

不使用 `openai`/`gemini` 关键词整类匹配：上游 `direct` 里有 `openai-hub.com`、`openai.wf`、
`gemini-galaxy.com` 等第三方域名，整类匹配会把它们误收进 AI 组。GitHub Copilot 也只收
`githubcopilot.com`、`copilot.microsoft.com` 等专用域名，不扩大 `github.com` / `microsoft.com`。

## 目录

```
config/regions.yaml     地区关键词表（组名/旗帜/关键词）—— 唯一真相
config/node-filter.yaml 地区组排除正则（信息节点过滤在 Sub-Store 里配）
rules/modules.yaml      模块定义：上游 / 自定义 / behavior
rules/order.yaml        规则顺序 + 目标组 —— 唯一真相
rules/custom/*.yaml     自建清单，包括 AI、Microsoft、Steam、F1TV 与防回环进程
templates/*.tpl         sing-box 配置和 Sub-Store 脚本模板
lib/grouping.mjs        纯函数：地区识别 + 策略组成员
build/*.mjs             抓取 / 解析 / 构建规则集 / 渲染 / 校验 / 冒烟
server/                 服务器运维资产：容器分流 / 拉配置 / 同步静态站点 / systemd 单元
                        （只影响本机部署，不影响规则语义与 CI 发布）
dist/                   产物（gitignore，CI 推 dist 分支）
```

## 本地构建

```bash
npm ci
npm test        # 单测（node --test）
npm run build   # 生成 dist/（需要 sing-box 才能编 .srs）
npm run probe   # 冒烟：真跑 sing-box（本地 rule-set）
npm run probe:adaptive  # Linux root：隔离 network namespace 跑纯 v4/双栈/黑洞/切网同网段探测
npm run benchmark:runtime   # 只读查询 clash_api：地区组成员、节点历史延迟、DNS 冷/热 P50/P95
npm run benchmark:simulate  # 确定性模拟：比较 urltest interval/tolerance/idle_timeout 候选
npm run validate
```

`npm run build` 需要访问 `cdn.jsdelivr.net` 拉 clash-rules 文本；拉不到时用 `.cache/` 里上一份并告警。

### 两种基址（别混用）

| 用途 | 基址 | 谁在拉 |
|---|---|---|
| 模板与脚本（`singbox/template.json`、`scripts/*.js`） | `https://raw.githubusercontent.com/yanglinbin/sub-store-config/dist` | Sub-Store 服务器（raw 缓存 5 分钟，改完即生效） |
| 规则集（`*.srs`） | `https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist` | 客户端（jsDelivr 在国内可达；分支缓存 ≤12h） |

## 服务器部署与运维

适用于「阿里云 Linux + sing-box（systemd，unit 自带 `User=sing-box`、`-C /etc/sing-box`、TUN `tun0`）
+ Docker 三网段 + nginx 容器」这套自建环境。脚本全部在 `server/`，只影响这台机器怎么跑，
**不改规则语义、也不改 CI 推 `dist` 的逻辑**。详细版见 `server/README.md`。

### 流量分层：宿主机 vs 容器

```
                     ┌───────────────────────────────────────────────────────┐
  宿主机进程           │  nft: inet sing-box 打 mark ─┐                         │
  Docker 容器          │  出网在 PREROUTING 即被接管 ─┤→ ip rule 9000+ → 表 2022 │──► tun0 ──► 节点
                     │  （按 mark，不看网段）        ┘                         │
                     │                                                       │
  外部访问容器端口      │  nft: ct status dnat → mark → 命中 local 表            │──► eth0 直出
                     └───────────────────────────────────────────────────────┘
```

`ip rule` 由 sing-box 自己维护（`9000/9001/9002/32768`），新增 Docker 网段不需要改任何东西。

### `server/` 里有什么

| 文件 | 一行说明 |
|---|---|
| `sbc-update.sh` | 每天只拉**一份**自适应双栈主配置（`singbox-server`），多道闸（下载 / 形状 / 节点数≥5 / `auto_redirect` / 自适应标记 / `sing-box check` / 无杂散 json）后暂存并原子替换，内容没变不重启；失败保留旧配置 |
| `sbc-switch.sh` | `adaptive`（默认）切回单份自适应配置；`ipv4` 旧兼容入口仅在显式切换时按需拉取 `singbox-server-ipv4`；`rollback [备份]` 回滚到 `config.json.bak.*`，失败自动回滚 |
| `sbc-sync-dist.sh` | 把 `dist` 分支（单 commit、强推）同步到 `/data/nginx/html/sbc` |
| `install.sh` | 幂等安装：脚本进 `/usr/local/bin`（700）、单元进 `/etc/systemd/system`、`enable --now` |
| `systemd/` | `sbc-update.{service,timer}`（05:00）+ `sbc-sync-dist.{service,timer}`（04:40，早于更新）+ `defaults/`（订阅源） |
| `nginx/sbc-static.conf` | `location /sbc/` 片段，贴进 `sub-store.yilabao.top` 的 443 server 块 |

### 安装三步

```bash
sudo ./server/install.sh                     # 1. 装脚本与单元，启用 1 service + 2 timer
                                             # 2. 贴 server/nginx/sbc-static.conf（location / 之前）
                                             #    然后 docker exec <nginx容器> nginx -t && … -s reload
sudo /usr/local/bin/sbc-sync-dist.sh         # 3. 手动跑一次两个脚本，确认输出 [OK]
sudo /usr/local/bin/sbc-update.sh
```

### 日常命令

| 想做的事 | 命令 |
|---|---|
| 手动刷新静态站点 | `sudo systemctl start sbc-sync-dist.service` |
| 手动重拉配置 | `sudo systemctl start sbc-update.service` |
| 看日志 | `journalctl -u sbc-update -u sbc-sync-dist -n 100` |
| 看下次触发 | `systemctl list-timers 'sbc-*'` |
| 查看当前模式 / 备份 | `sudo /usr/local/bin/sbc-switch.sh status` |
| 强制旧 IPv4 兼容模式 | `sudo /usr/local/bin/sbc-switch.sh ipv4`（按需拉取旧入口，不参与每日更新） |
| 切回自适应双栈 | `sudo /usr/local/bin/sbc-switch.sh adaptive` |
| 回滚配置 | `sudo /usr/local/bin/sbc-switch.sh rollback`，或手工 `install -o root -g sing-box -m 640 /etc/sing-box/config.json.bak.<时间戳> /etc/sing-box/config.json && sudo systemctl restart sing-box` |

配置备份只保留最近 3 份，`ls -1t /etc/sing-box/config.json.bak.*` 可查。
`sbc-update` 只维护 `/var/lib/sbc-update/config.adaptive.json` 一份主配置；`config.ipv4.legacy.json`
只在你显式 `sbc-switch ipv4` 时按需生成，不常驻、不每天下载。`MODE=ipv4` 时每日更新只暂存自适应配置，
不会覆盖当前生效文件，切回 `adaptive` 即可生效。

### 自托管规则集

仓库变量 **`RULES_BASE_URL = https://sub-store.yilabao.top/sbc`**（CI 里作为 job 级 `BASE_URL`）：
构建出的 `rule_set.url` 全部指向自己域名，客户端不再依赖 jsDelivr。

- 依赖 `sbc-sync-dist.timer`（04:40）比 CI 的日构建（04:00 UTC）之后落地；push 后可手动 `systemctl start sbc-sync-dist.service`。
- 站点挂掉客户端仍能起：`.srs` 有 `cache_file` 本地缓存；
  实在不行把 `RULES_BASE_URL` 改回 `https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist` 重跑 CI。

### 故障模式

| 症状 | 原因 | 处理 |
|---|---|---|
| 域名解析成 `198.18.x` 却打不开网页 | **fakeip 必须配 tun**：只有 `mixed-in` 没有设备承载 fakeip 地址 | 保留 tun 入站；或不用 fakeip |
| 外部访问容器发布端口连上就断 | DNAT 回程包被拉进 tun，从节点出口回去 | 确认 `nft list ruleset \| grep "ct status dnat"` 有 Docker 兼容规则、`table inet sing-box` 存在；`systemctl restart sing-box` 会重建 |
| 桌面端配置 `FATAL`：`auto_redirect is only supported on Linux` | **`auto_redirect` 仅 Linux**，写进共用模板会让 Windows 客户端整份配置失败 | 模板不带该字段；服务器用单独的 `singbox-server` 文件（脚本带 `redirect=1`） |
| 纯 IPv4 网络仍有 IPv6 尝试 | 检查 `default_interface_address` 是否匹配了物理默认接口（不是 tun0），且 `v6-probe` 是否确实超时 | 看 `sing-box` debug 日志里 `dns: match` 与 `exchange failed`；必要时用 `sbc-switch.sh ipv4` 强制旧入口 |

## 加规则 / 改顺序

| 想做的事 | 改哪里 |
|---|---|
| 加一条自定义域名/进程规则 | `rules/custom/*.yaml`（`domain` / `domain_suffix` / `domain_keyword` / `domain_regex` / `ip_cidr` / `process_name`） |
| 换某个模块的数据源 | `rules/modules.yaml` 的 `sources` |
| 调整规则顺序或目标组 | `rules/order.yaml`（目标只允许 `reject` / `direct` / `proxies` / `f1tv` / `ai`；`reject` 仍支持，但当前没有模块用它） |
| 加国家/地区组 | `config/regions.yaml` 加一行（有节点才生成） |
| 换客户端参数（端口/MTU/DNS） | `templates/singbox.json.tpl` |
| 改分组逻辑（默认项、成员顺序） | `lib/grouping.mjs`（脚本由它生成） |

改完 push 到 `main`，CI（push + 每日 04:00 UTC）会自动重建并更新 `dist` 分支。

---

## Sub-Store 配置（3 步）

> 前提：Node/Docker 版 Sub-Store，且设置环境变量 `SUB_STORE_FRONTEND_BACKEND_PATH=/`，
> 否则脚本无法执行。

### 1. 订阅（节点池）

新建「单条订阅」，名称 **`kitty`**（脚本按名称引用）：机场订阅 + UA `clash.meta/v1.19.99` + 超时 10000。

「节点操作」加三个自带算子（零脚本维护）：

| 顺序 | 算子 | 参数 |
|---|---|---|
| 1 | 正则筛选 Regex Filter | `keep` 关闭（丢弃命中），正则 `网址\|剩余\|流量\|重置\|套餐\|如遇\|永久\|官方\|群组\|欢迎\|官网\|频道\|个人\|到期\|续费\|免费` |
| 2 | 节点去重 Handle Duplicate | `delete`，字段 `name` + `server` + `port` |
| 3 | 节点排序 Sort | `asc` |

> 正则筛选默认 `keep: true`（只保留命中），留空正则会**把所有节点筛掉**。

### 2. 文件 `singbox`（单份自适应双栈）

| 配置项 | 值 |
|---|---|
| 类型 | 普通文件 |
| 来源 | 远程 `…/dist/singbox/template.json` |
| 处理 | 脚本操作：`…/scripts/singbox.js#name=kitty&noCache=true` |

脚本参数（写在脚本 URL 的 `#` 后面，用 `&` 分隔）：

| 参数 | 作用 |
|---|---|
| `name=kitty`（必填） | 订阅名或组合订阅名 |
| `type=col` | 源是组合订阅时写，默认单条订阅 |
| `redirect=1` | 给 tun 补 `auto_redirect`，将 `proxy-apps` 与 `lancidr` 改为无 outbound 的 `bypass`，**仅 Linux 服务器用**（Windows 上加会 FATAL） |
| `ipv4=1` | **旧版强制 IPv4 兼容入口**（保留给旧的 `singbox-ipv4` 链接）：tun 去掉 v6 地址、fakeip 去掉 `inet6_range`、顶部统一 AAAA 空答、路由无条件 reject IPv6。日常不再需要它，默认就是自适应 |

正常只需要两份文件（都指向同一份模板与同一份自适应脚本）：

| 文件 | 参数 | 节点源（ali 现状） | 作用 |
|---|---|---|---|
| `singbox` | `name=ikuuu&noCache=true` | `ikuuu` | 桌面自适应双栈（唯一日常入口） |
| `singbox-server` | `name=cxy&redirect=1&noCache=true` | `cxy` | 服务器自适应双栈（`sbc-update` 唯一主配置源） |

旧兼容入口**保留不删**，节点池也不合并：

| 文件 | 参数 | 节点源（ali 现状） | 说明 |
|---|---|---|---|
| `singbox-ipv4` | `ipv4=1&name=cxy&noCache=true` | `cxy` | 桌面旧强制 IPv4 链接 |
| `singbox-server-ipv4` | `ipv4=1&name=cxy&redirect=1&noCache=true` | `cxy` | 服务器旧强制 IPv4 链接，仅 `sbc-switch ipv4` 按需拉取 |
| `singbox-ipv4-lxy` | `ipv4=1&name=lxy&noCache=true` | `lxy` | 遗留兼容文件 |

### 3.（可选）Gist 同步

脚本不联网，一般不会超时；客户端若仍超时，把两个文件各建一个「同步」任务推到私有 Gist。

## 更换 / 新增订阅


- **A 原地换源**（最省事）：订阅名不变，只改远程 URL
- **B 新建订阅**：更新相应文件的脚本参数 `name`
- **C 组合订阅**：新建 `air` 把多个订阅放进去，
  `singbox` 脚本用 `#name=air&type=col&noCache=true`

## 缓存与生效时间

| 层 | 缓存 |
|---|---|
| GitHub raw（模板/脚本） | 5 分钟 |
| jsDelivr（规则集） | 分支缓存 ≤12h（规则每天更新，可接受） |
| Sub-Store 机场订阅 | 1 小时（前端刷新或 `?noCache=true`） |
| Sub-Store 远程脚本 | 1 小时 → 脚本 URL 已带 `#noCache=true`，已绕过 |
| Sub-Store 远程模板 | 1 小时 → 文件已设 `noCache: true`，已绕过 |
| sing-box rule_set | 默认更新周期 1 天 + `cache_file` |

## IPv6 开关与旧入口

sing-box 默认是**单份自适应双栈**：纯 IPv4 网络、有地址无连通、网络切换都会自动按 IPv4 处理，
正常双栈才放行直连域名的公网 AAAA 与 IPv6 出站。不需要再为“有没有 IPv6”维护两份链接。

需要彻底强制关闭 IPv6 时，旧入口仍然可用：

- sing-box 桌面：继续用旧的 `singbox-ipv4` 链接（脚本参数 `ipv4=1`）；等效于删 TUN v6 地址、
  删 fakeip `inet6_range`、顶部统一 AAAA 空答、`dns.strategy=ipv4_only`、路由无条件 reject IPv6
- sing-box 服务器：`sudo /usr/local/bin/sbc-switch.sh ipv4` 按需拉取旧 `singbox-server-ipv4` 并切换；
  `sudo /usr/local/bin/sbc-switch.sh adaptive` 切回单份自适应双栈

## 自适应双栈能力边界

- `default_interface_address`（sing-box 1.13+，官方文档标注 Linux/Windows/macOS）读取的是**默认物理出口**
  的当前地址；只匹配公网单播 `2000::/3`。链路本地 `fe80::/10`、ULA `fc00::/7`（包括 TUN 的 `fdfe::/16`）
  不算可用 IPv6。`auto_detect_interface` 负责把出站和 DNS 探针绑定到物理默认接口，避免绕回 TUN。
- 在平台不提供默认接口监视器的情况下（文档未承诺的移动端/非桌面平台），地址门会 fail-safe 成 IPv4-only，
  不会错误放行 IPv6；确实需要 IPv6 的平台请先验证客户端版本与接口监视行为。
- 真实连通性由 `v6-probe` 决定：它只解析 AAAA 并通过 IPv6 TCP/443 连到 `dns.alidns.com`；
  `disable_cache` 保证切网后重新测。若该 DoH 端点在你所在网络被拦截但 IPv6 实际可用，会得到保守的
  IPv4-only 结果（不会误放行黑洞 IPv6）；可改 `templates/singbox.json.tpl` 的探针端点。
- 纯 IPv4 时应用通过 DNS 拿不到 AAAA，IPv6 字面量/缓存地址走路由 reject；但**已经持有旧 AAAA 或绕过
  DNS 直连 IPv6 字面量**的应用在“有地址但黑洞”状态下仍由客户端协议栈自行超时回退（sing-box 原生
  路由条件无法按实时探针结果改写静态规则）；本配置不修改系统 IPv6 路由或防火墙。
- 路由 reject 只关闭 IPv6 出站；纯 IPv4 时 TUN 的 `fdfe:...` 本地地址与 fakeip `inet6_range` 静态保留，
  但不会下发 AAAA/FakeIP v6，也不会产生 IPv6 出站。实际无 IPv6 时是否分配由地址门 + 探针决定。
- 探针本身是一次额外的 IPv6 DoH 查询（仅 AAAA，且仅当地址门通过时）；A 查询与纯 IPv4 网络的 AAAA 不付这份延迟。

## 已知限制

- `PROCESS-NAME` / `process_name` 规则只在 Linux / Windows / macOS 生效
- `dist` 只发布编译后的 `.srs`（`.json` 源码在编译成功后删除）
- `npm run probe:adaptive` 需要 Linux root（`ip netns`）；CI 每次构建都会跑，覆盖纯 IPv4、双栈、IPv6 黑洞、
  切网、A/AAAA、FakeIP、节点解析与旧 `ipv4=1` 入口。它不修改生产网络，只在隔离 network namespace 内运行。
