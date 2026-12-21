# sub-store-config

用 Sub-Store 一条链接下发**完整可跑的配置**（mihomo / sing-box 各一条），规则集自建、模块化、可 git 追溯。

- 节点：只来自你的机场订阅，Sub-Store 负责过滤/去重/排序
- sing-box：只维护**一份自适应双栈配置**；纯 IPv4 网络自动只跑 IPv4，正常双栈优先 IPv4 并保留可用 IPv6，IPv6 有地址无连通/切网时自动回退（旧 `singbox-ipv4` 链接保留为强制 IPv4 兼容入口）
- 规则：唯一上游 `Loyalsoldier/clash-rules`，两端同源（`rules/order.yaml` + `rules/modules.yaml`）
- 策略组：极简 `proxies` / `f1tv` / `ai` / `direct` / `final` + 按地区自动生成的节点组
- 产物：CI 构建后推 `dist` 分支，Sub-Store 直接引用

设计文档：`docs/superpowers/specs/2026-10-23-substore-config-design.md`
实施计划：`docs/superpowers/plans/2026-10-23-substore-config.md`

---

## 规则集（19 个模块）

| # | 模块 | 来源 | 类型 | → 组 |
|---|---|---|---|---|
| 1 | `overrides` | 自建（手动覆盖清单） | domain | **proxies** |
| 2 | `subscription` | 自建 | domain | **proxies** |
| 3 | `selfhost` | 自建（`yilabao.top`） | domain | direct |
| 4 | `private` | clash-rules `private.txt` | domain | direct |
| 5 | `f1tv` | 自建 | classical | **f1tv** |
| 6 | `microsoft` | 自建（含 2 条 KEYWORD） | classical | direct |
| 7 | `apple` | clash-rules `apple.txt` | domain | direct |
| 8 | `icloud` | clash-rules `icloud.txt` | domain | direct |
| 9 | `steam` | 自建（4 域名 + 17 CIDR，原 40 条精确并集） | classical | direct |
| 10 | `proxy-apps` | `rules/custom/proxy-apps.yaml`（代理/隧道客户端，防回环） | classical | direct |
| 11 | `google` | clash-rules **`google.txt`**（112 条，大陆可连的 Google 域名） | domain | **proxies** |
| 12 | `gfw` | clash-rules `gfw.txt` | domain | **proxies** |
| 13 | `direct-pinned` | **构建期派生**（`direct` ∩ `proxy`） | domain | direct |
| 14 | `proxy` | clash-rules `proxy.txt` | domain | **proxies** |
| 15 | `direct` | clash-rules `direct.txt` | domain | direct |
| 16 | `selfhost-ip` | 自建（自有服务器的 IPv6 段，如 moonlight→Sunshine 的纯 IP 流量） | ipcidr | direct |
| 17 | `lancidr` | clash-rules `lancidr.txt` | ipcidr | direct |
| 18 | `cncidr` | clash-rules `cncidr.txt` | ipcidr | direct |
| 19 | `telegramcidr` | clash-rules `telegramcidr.txt` | ipcidr | **proxies** |

sing-box 还会为声明 `dns_domain: true` 的 classical 模块（当前为 `f1tv`、`microsoft`、`steam`）从同一份源派生
`<模块>-dns` 纯域名规则集。DNS 规则只引用这个视图，其中仅保留 `domain` / `domain_suffix` /
`domain_keyword` 等域名字段；IP 与进程条件不会进入 DNS。route 与 mihomo 仍使用原混合规则集，
因此不会把 Steam IP 条件扩大成域名，也不改变现有出口。

**`proxy` 为什么排在 `direct` 之前（一个真实踩过的坑）**：`direct.txt` 里有一条**裸 `cn` 通配**
（`domain_suffix: cn`），它会吞掉 `proxy.txt` 里那些"境外地理位置、但注册在 .cn 下"的域名
（`services.googleapis.cn`、`airbnb.cn`、`zoom.com.cn`、`bloomberg.cn` …共 40+ 个）。
把 `proxy` 整体提到 `direct` 之前，这一类问题**从根上消失**，不需要维护任何域名例外清单。

**`direct-pinned` 解决的是另一半问题**：两张表存在完全重叠的国内域名
（`alibabacloud.com`、`cnpmjs.org`、`265.com` …），`proxy` 提前后它们会被推去代理。
所以 `direct-pinned` 在**构建期**先用原始 `direct` 与 `proxy` 算精确交集，再排在两张表之前。
它保留现有优先级：更早的 `gfw` / `google` 仍可先行命中，不把所有交集域名都强行直连；
当前条数见 `dist/build-info.json` 的 `counts.pinnedEntries`。

**构建期同出口去重**：`proxy`、`apple`、`icloud`、`gfw`、`direct` 中一部分条目已被更早的同出口模块
（或自身更短后缀）完全覆盖。构建器在 `direct-pinned` 派生完成后，只删除能严格证明等价的
`DOMAIN` / `DOMAIN-SUFFIX`：后缀按域名标签边界匹配，不把 `badexample.com` 当作 `example.com` 子域；
关键字、正则、跨出口项全部保留。`direct-pinned` 仍由去重前的原始 `direct ∩ proxy` 派生，本身不参与去重。
删除后两端路由和 DNS 首个命中类别不变，Mihomo 策略组与顺序也不变。

**FakeIP 与 `lancidr` 隔离**：`lancidr` 在构建期用 CIDR 差集扣除 IPv4 `198.18.0.0/15` 与 IPv6 `fc00::/18`
（只扣除 FakeIP 子网，`fc00::/7` 其余 ULA 和普通局域网仍直连）。这避免合成的 FakeIP 被当作局域网命中；
但未命中域名规则的 FakeIP 流量仍会落到 `final=DIRECT` 默认兜底，因此这是地址空间隔离与防回归，不等同于修复已证实泄漏。


**`proxy-apps` 为什么只收代理/隧道客户端**：这个模块是**进程规则**（`process_name`），只看进程名、
不看域名，又排在所有域名规则之前，命中即直连。以前它直接吃上游 `applications.txt`（98 条，
代理客户端和下载器混在一起），于是用下载器（`Thunder` / `BitComet` / `NeatDM` / `DownloadService` /
`xdman` …）拉 GitHub release 资产时，`release-assets.githubusercontent.com` 明明在 `gfw` 和 `proxy` 里，
却因为进程命中被整条直连。现在拆成两半：

| 进程类别 | 去向 | 原因 |
|---|---|---|
| 代理/隧道客户端（`sing-box`、`v2ray`、`xray`、`hysteria`、`trojan*`、`tuic*`、`ss-local`、`Surge`、`tailscale`、`zerotier-one`、`frpc` … 共 64 条） | 固定直连，第 10 位 | **防回环**：它们自己连机场域名若被判成代理，就会自己代理自己 |
| 下载器 / P2P（`Thunder`、`BitComet`、`qBittorrent`、`Transmission`、`aria2`、`xdman` …） | 不进任何进程规则，**按连接本身分流** | 下 GitHub release、docker 镜像该走代理；跑 BT 时按 IP 落 `cncidr` 或 `final` |

清单在 `rules/custom/proxy-apps.yaml`，加进程只要往 `process_name` 里加一行。

**日常发现"该代理却没代理"怎么办**：加进 `rules/custom/overrides.yaml`（`domain_suffix` 列表），重新构建/同步即可。
它排在**第一条**，压过所有上游规则集——专门用来人工兜底，不用改上游、不用调顺序。

目前人工覆盖里的 `copilot.microsoft.com` 用于修正一个明确冲突：`gfw` 要求它走代理，但 `microsoft`
模块的宽泛直连规则排在 `gfw` 之前，会抢先命中并本地解析；这里用精确后缀改判代理并走 FakeIP DNS，
不改变 Microsoft 主范围。代表性域名/IP 的前后对照与反例见
`docs/ruleset-regression-matrix.md`。


未命中 → `final` 组。**两端都有兜底**：mihomo 末尾追加 `MATCH,final`，sing-box 用 `route.final: "final"`。

**Google 的走向**：`google` 模块直接引用上游 `google.txt`（112 条，官方维护的"Google 在大陆可直连域名"，
含 `2mdn-cn.net`、`admob-cn.com`、`redirector.xn--ngstr-lra8j.com` 等）→ `proxies`；
`gfw` 里另有 251 条 Google/YouTube 域名做补充。两者都排在所有 IP 规则之前。
唯一剩下的例外是 `gstatic.cn`（上游哪张表都没有，会被 `cncidr` 判成直连）。

**为什么 IP 规则排在所有域名规则之后**：sing-box 的 `{action: resolve}` 会强制解析目标域名
（fakeip 模式下必须解析才能匹配 `ipcidr`）。把它放在域名规则之后，只有"哪张域名表都没进"的连接才付这次解析，
同时避免把要代理的域名先送去本地 DNS 污染一遍——被污染的 IP 也就不会让 `cncidr` 把代理域名抢成直连。

sing-box 侧的前置/插入动作（不随 `order.yaml` 变化）：

```json
{"action":"sniff"},                        // 识别域名/协议
{"action":"hijack-dns","protocol":"dns"},  // 53 端口的 DNS 拉进 sing-box
{"domain_suffix":[...],"network":"udp","port":123,"action":"route","outbound":"direct"},
                                           // NTP 白名单，仅名单域名的 UDP 123 流量
...域名类规则...                             // 第 9/10/11/12/13 条之后自动插入 ↓
{"action":"resolve","server":"local-dns"}, // 只对没命中域名规则的连接生效
...lancidr / cncidr / telegramcidr...
```

NTP 规则与 DNS 白名单共用同一个 `NTP_HOSTS`，但 domain 条件依赖连接已有域名元数据；TUN 中只有目标 IP、
没有可嗅探域名的裸 IP 校时流量不会命中这条规则，这是该匹配方案的明确边界。

## DNS 分流与自适应双栈（sing-box 1.14 的 `evaluate` / `race`）

目标：**国内域名只问国内 DNS（主备切换），国外域名交给出口侧去问，两边都可能命中时并发问、谁先给出可用答案用谁；A/AAAA 与 IPv6 是否启用由运行时实测决定，网络切换后自动重新判断**。
DNS 规则由 `order.yaml` 的 `target` 派生（`build/render-singbox.mjs: buildDnsRules`），改顺序不用改模板。

六台上游（`templates/singbox.json.tpl` 的 `dns.servers`）：

| tag | 类型 | 地址 | 角色 |
|---|---|---|---|
| `local-dns` | DoH | 223.5.5.5 | 国内主用（阿里） |
| `local-dns-2` | DoH | doh.pub（用 `local-dns-udp` 解析它自己的域名） | 国内备用（DNSPod） |
| `local-dns-udp` | UDP | 223.6.6.6 | 只用来解析 `doh.pub`，兼 DoH 全挂时的最后一路 |
| `v6-probe` | DoH（仅 IPv6） | `dns.alidns.com`，`domain_resolver: {server: local-dns, strategy: ipv6_only}` | 真实 IPv6 连通性探针，不绕代理、不复用缓存 |
| `remote-dns` | DoH | 1.1.1.1，`detour: proxies` | 境外主用 |
| `remote-dns-2` | TLS | 8.8.8.8，`detour: proxies` | 境外备用 |

### 单份自适应双栈的判定顺序

1. **内网域名**（`.lan/.local/.direct/.localhost`）先走 `local-dns`，局域网 IPv6 不受公网 IPv6 判定影响。
2. **纯 IPv4 地址门**：`default_interface_address: ["2000::/3"]` 只匹配**物理默认接口**上的公网单播 IPv6。
   只有 `fe80::/10` 链路本地、`fc00::/7` ULA（含 TUN 的 `fdfe:...`）或地址为空时，直接对 `AAAA` 回
   `predefined(NOERROR)` 空答，不发起 v6 探针，也不分配 FakeIP v6。
3. **连通性证明**：接口上确实有公网 IPv6 地址时，还必须通过 `v6-probe` 完成一次**只解析 AAAA 并用 IPv6
   TCP/443 连到 `dns.alidns.com` 的真实往返**；探针 `disable_cache: true`，结果只代表当下这次判断。
   探针超时/失败（有地址但外网 IPv6 不通、黑洞、切换网络）同样把 `AAAA` 空答。
4. **双栈可用时**：`direct` 域名走 `local-dns` 保留真实 AAAA；`target=proxies`/`f1tv` 的域名把 A+AAAA
   交给 `fakeip`（代理走域名，FakeIP v6 只是本地虚拟地址）；未命中域名的 A/AAAA 走本地 + 境外并发。
5. **路由兜底**：默认接口没有公网 IPv6 时，`ip_version: 6` 与 `resolve` 之后的 `ip_cidr: ["::/0"]`
   两条逻辑规则直接 `reject`，避免缓存过的 AAAA / IPv6 字面量继续出站。
6. **防 TUN 绕行 / 节点解析环路**：`route.auto_detect_interface: true` 让出站与 DNS 探针绑定物理默认接口；
   `route.default_domain_resolver` 固定为直连的 `local-dns`，`v6-probe` 的域名解析也指向 `local-dns`，
   不会用 `detour: proxies` 的 `remote-dns` 解析节点域名。

> **地址 ≠ 连通性**：`default_interface_address` 只做便宜的地址门；`prefer_ipv4` 也只是排序偏好。
> 真正的连通性证明是第 3 步只走 IPv6 的 DoH 往返。链路本地地址、ULA、TUN 地址都不算公网 IPv6（只匹配 `2000::/3`）。
> 该字段官方文档标注支持 Linux/Windows/macOS；不支持它的平台上规则会 fail-safe 到 IPv4-only（能力边界见文末）。

| 查询 | 走哪 | 为什么 |
|---|---|---|
| `AAAA`（默认接口无公网 IPv6） | 立即空回答 `NOERROR` | 纯 IPv4 网络拿不到 AAAA，不会先赔一次 `network is unreachable` 的死等；也不分配 FakeIP v6 |
| `AAAA`（有地址但 `v6-probe` 超时/失败） | 最多约 1s 后空回答 `NOERROR` | 有地址无连通（黑洞/切网）时回退 IPv4；A 查询不受影响 |
| `AAAA`（双栈且探针成功） | 代理域名 → `fakeip`；直连/未命中域名 → 真实 AAAA | 正常双栈优先 IPv4，同时保留可用 IPv6 与 FakeIP v6 |
| `HTTPS` / `SVCB`（未被直连模块命中的域名） | 本地空回答 `NOERROR` | CDN 会在这条记录里塞 `ipv4hint`/`ipv6hint`，把客户端直接引到境外或劣质边缘，还绕过 fakeip 的域名分流；直连域名仍按原行为先交给本地 DNS |
| 内网域名（`.lan/.local/.direct`）、NTP 主机 | `local-dns` | 必须本地答，走代理直接不通 |
| `target=direct` 的域名模块 | `local-dns` → 1s 未答则 `local-dns-2` | 反正要直连，拿到真实 IP 可省掉连接期的一次 `resolve`；主 DNS 挂了也不至于解析失败 |
| `target=proxies` / `f1tv` 的域名模块 | A+AAAA → `fakeip`（无 IPv6 时已被前置门截获） | 域名交给出口，本地零等待；按 `order.yaml` 交错生成，后置 `direct` 不会抢先接管代理域名 |
| 其余查询类型（`TXT`/`SRV` 等） | `local-dns` | 跨洋问没有意义 |
| 哪张域名表都没进的 A/AAAA | 本地 + 境外两路**并发** | 见下 |

国内域名的主备切换（每个 direct 模块三条规则）：

```json
{"rule_set":["direct"],"action":"evaluate","server":"local-dns","timeout":"1s"},
{"rule_set":["direct"],"match_response":true,"action":"respond"},
{"rule_set":["direct"],"action":"route","server":"local-dns-2"}
```

> **不能写两条匿名 `evaluate` 做竞速**：匿名 evaluate 的响应只有一格，后一条会覆盖前一条
> （启动日志里是 `dns rule[N]: evaluated response is overwritten by dns rule[N+1] before any use`），
> 只会白白多打一次 DNS。要并行只能给每条 evaluate 起 `tag`，或像上面这样"主 + 兜底"串起来。

未命中分支用 1.14 才有的能力：

```json
{"action":"evaluate","server":"local-dns","timeout":"2s"},   // 并行发出，不阻塞规则匹配
{"action":"evaluate","server":"remote-dns","tag":"remote-answer"},
{"action":"evaluate","server":"remote-dns-2","tag":"remote-answer-2"},
{"match_response":true,"race":true,"rule_set":["lancidr","cncidr"],"action":"respond"},
{"match_response":"remote-answer","action":"respond"},
{"match_response":"remote-answer-2","action":"respond"}
```

- 带 `race` 的那条：本地一答复就判，**答案落在 CN/内网 IP 段就立刻返回**（实测 78ms，而不是等远端超时的 5s）。
- 本地答案不是国内 IP（或解析失败）时它不匹配，落到后面两条等远端——这才是要代理的流量。
- 后两条**故意不加 `race`**：加了就变成"远端先到就用远端"，会把本来就该直连的国内站点推去代理。
- `race` 与 `speculative` 互斥，且必须配 `match_response`（否则 sing-box 拒绝启动），所以这里不用 `speculative`。
- 三条 `evaluate` 必须排在 `race` 规则之前：`evaluate` 只有在"后面还有 pending 的 race 规则"时才会立即发出，顺序换了就退化成串行。
- 缓存与超时显式写死：`dns.timeout: "5s"`、`optimistic: true`、`cache_capacity: 8192`，不依赖默认值。
- DNS 域名模块按 `rules/order.yaml` 顺序逐条生成；`direct-pinned` 仍在其来源前，`selfhost`/内网等必要前置保持不变。
- `ipv4=1` 是保留给旧 `singbox-ipv4` / `singbox-server-ipv4` 的**强制 IPv4 兼容入口**：顶部统一 AAAA 空答、
  删除 `v6-probe` 与地址门、fakeip 去掉 `inet6_range`、`dns.strategy=ipv4_only`、路由无条件 reject IPv6。
- `f1tv` 的纯域名 DNS 视图不含 `MultiViewer.exe` 进程条件；自适应双栈下按代理策略走 A+AAAA fakeip（无 IPv6 时由前置门空答）。
  DNS 类别由路由目标决定，不随 `f1tv` 选择器当前选中的出口变化；把选择器切到 `DIRECT` 只改变最终出口，不会改写 DNS 规则。

**为什么用 `predefined` 而不是 `reject`**：`reject` 的 `method` 只有 `default`（回 REFUSED）和 `drop`（丢包）两种，
而且默认在 **50 次/30s 之后会自动退化成 `drop`** —— 浏览器对每个域名都会问 AAAA/HTTPS，轻易就触发，
结果就是"查询被丢掉、等超时"，比不加规则还慢。`predefined` 回的是空 `NOERROR`，客户端立刻按"没有该记录"处理。

本机实测（`clash_api` 的 `/dns/query`）：

| 查询 | 改前 | 改后 |
|---|---|---|
| `mmbiz.qpic.cn` A | 67ms（本地答） | 67ms（本地答，主 DNS） |
| `mmbiz.qpic.cn` AAAA（纯 IPv4 / 有地址无连通） | 走 `local-dns` 真实解析，返回腾讯 IPv6 | `NOERROR` 空回答，纯 v4 0.4ms / 黑洞约 1s |
| `mmbiz.qpic.cn` HTTPS | 经代理问 1.1.1.1，返回境外 hint | `NOERROR` 空回答，0.4ms |
| `www.google.com` A | `198.18.0.2`（fakeip） | 不变，19ms |
| `www.google.com` AAAA（正常双栈） | 空回答 | `fc00::2`（fakeip v6，探针通过） |
| 主 DNS 黑洞时 `mmbiz.qpic.cn` A | 解析失败 | 1.0s 后由 `local-dns-2` 答出（兜底生效） |

**已删除/替换的参数**（用户要求：不用将来会被弃用的写法）：

| 旧 | 新 | 原因 |
|---|---|---|
| `tun.stack: "mixed"` | 删掉 | 1.15 弃用、1.17 移除；删掉即用当前默认栈 |
| DNS 规则的 `strategy` | `dns.strategy` / 服务器级 `strategy` | 1.14 弃用 |
| `download_detour` | `http_clients` + `default_http_client` | 1.14 弃用 |
| `independent_cache` | -- | 1.14 弃用 |
| `store_rdrc` | -- | 1.14 弃用 |
| 无 `match_response` 的 `ip_cidr`/`ip_is_private`/`ip_accept_empty` | `match_response: true` | 1.14 弃用（1.16 移除） |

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
（实测 1.14.3：`initialize inbound[0]: auto_redirect is only supported on Linux`）。
所以 Sub-Store 里是**两份文件、同一个模板**：

| 文件 | 脚本参数 | 谁用 |
|---|---|---|
| `singbox-server` | `…#name=default&noCache=true&redirect=1` | 服务器（`/etc/default/sbc-update` 指过去） |
| `singbox` | `…#name=default&noCache=true` | Windows / 桌面 |

这是**唯一方案**：早期手写的 `ip rule` + `conntrack mark` 脚本已删除（需要时见 git 历史）。

### 三个常见"优化"建议的实测结论

| 建议 | 结论 | 依据 |
|---|---|---|
| `default_domain_resolver` 改 `remote-dns` | **驳回** | `remote-dns` 是 `detour: proxies` 的 DoH。拿它解析**代理服务器自己的域名**会形成 bootstrap 死锁（解析要代理、代理要解析）。mihomo 为此专门有 `proxy-server-nameserver`。本配置的 39 个节点域名必须用本地/直连解析器 |
| `resolve` 全局改成只作用于 `rule_set: [cncidr, telegramcidr]` | **采纳意图，改用更正确的做法** | 给 `resolve` 加 `rule_set` 是无效的：`ip_cidr` 规则集在"还不知道目标 IP"时无法匹配，会永不触发。正确做法是把 **所有域名规则前置**，`resolve` 自然只对剩余连接生效（已在 `order.yaml` 落地） |
| `strict_route: true` 在 Windows 会挡局域网 | **证据不足，保留 true** | 1.14 文档里 Windows 下 `strict_route` 只声明三件事：不支持的网络不可达、阻止多网卡 DNS 泄露、非 TUN 接口的 53 端口被封；**没有**"挡局域网"的描述。如果你实测访问 NAS/打印机异常，把模板里 `strict_route` 改 `false` 即可 |

> 规则集自托管在自己域名下（`RULES_BASE_URL`），只有 `config.yaml` / `template.json` 一份产物，
> 不再有「经代理下载」的变体 —— 启动不依赖节点是否可用。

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
- 测速：`interval 180s`、`tolerance 80ms`、`idle_timeout 15m`；mihomo 额外 `lazy: true`（闲置不探测）。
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

`ai` 只做**静态默认选择**：运行中某个地区 url-test 失败时，sing-box/mihomo 不会自动把
`ai` 切到下一个国家；用户可手动改选。地区组内部仍按各自 url-test 在同地区节点间测速切换。
这是“默认地区回退”与“运行时跨区故障切换”的明确区别。

国内 AI API 在 `rules/custom/ai-cn.yaml` 按实际域名直连（DeepSeek/Moonshot/百炼/智谱/千帆/火山方舟/
MiniMax/百川等 API 主机），不在这里列整域，避免扩大共享域名。

不使用 `openai`/`gemini` 关键词整类匹配：上游 `direct` 里有 `openai-hub.com`、`openai.wf`、
`gemini-galaxy.com` 等第三方域名，整类匹配会把它们误收进 AI 组。GitHub Copilot 也只收
`githubcopilot.com`、`copilot.microsoft.com` 等专用域名，不扩大 `github.com` / `microsoft.com`。

### 两端全局差异（有意为之）

| 项 | mihomo | sing-box |
|---|---|---|
| 分流入口 | 系统代理 `mixed-port 7890` | `tun`（`10.66.0.1/30` + `fdfe:dcba:9876::1/126`）+ `mixed 7890` |
| DNS | `fake-ip` + DoH（223.5.5.5 / doh.pub），`proxy-server-nameserver` 走本地 DoH | `local-dns`/`remote-dns`(detour proxies) + `fakeip` |
| 域名恢复 | `sniffer`（TLS/HTTP/QUIC + `parse-pure-ip`） | `{"action":"sniff"}` |
| 控制 API | `127.0.0.1:9090`（不暴露局域网） | `127.0.0.1:9090` |

> tun 网段用 `10.66.0.1/30` 而不是官方的 `172.19.0.1/30`：Docker 默认地址池是 `172.17–172.31`，
> 服务器上跑 Docker 时 `172.19.x` 极易冲突。若你的服务器/局域网本身占用 `10.66.x`，改成别的 `/30`。

## 目录

```
config/regions.yaml     地区关键词表（组名/旗帜/关键词）—— 唯一真相
config/node-filter.yaml 地区组排除正则（信息节点过滤在 Sub-Store 里配）
rules/modules.yaml      模块定义：上游 / 自定义 / behavior
rules/order.yaml        规则顺序 + 目标组 —— 唯一真相
rules/custom/*.yaml     自建清单：airport google microsoft steam f1tv
templates/*.tpl         两端配置模板 + 2 个 Sub-Store 脚本模板（mihomo.js / singbox.js）
lib/grouping.mjs        纯函数：地区识别 + 策略组成员（两端共享）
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
npm run probe   # 冒烟：真跑 sing-box（本地 rule-set）+ mihomo -t（本机已装 mihomo）
npm run probe:adaptive  # Linux root：隔离 network namespace 跑纯 v4/双栈/黑洞/切网同网段探测
npm run benchmark:runtime   # 只读查询 clash_api：地区组成员、节点历史延迟、DNS 冷/热 P50/P95
npm run benchmark:simulate  # 确定性模拟：比较 urltest interval/tolerance/idle_timeout 候选
npm run validate
```

`npm run build` 需要访问 `cdn.jsdelivr.net` 拉 clash-rules 文本；拉不到时用 `.cache/` 里上一份并告警。

### 两种基址（别混用）

| 用途 | 基址 | 谁在拉 |
|---|---|---|
| 模板与脚本（`mihomo/config.yaml`、`singbox/template.json`、`scripts/*.js`） | `https://raw.githubusercontent.com/yanglinbin/sub-store-config/dist` | Sub-Store 服务器（raw 缓存 5 分钟，改完即生效） |
| 规则集（`*/rules/*.list`、`*.srs`） | `https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist` | 客户端（jsDelivr 在国内可达；分支缓存 ≤12h） |

规则集没有改走 raw：那需要"用代理下载规则集"（mihomo `rule-providers.<名称>.proxy: proxies`、
sing-box `http_clients[].detour: proxies`），代价是**代理挂了规则集就下不到、客户端直接 FATAL**。
当前"直连 CDN"保证代理挂掉时客户端仍能启动。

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
构建出的 `rule_set.url` / `rule-provider.url` 全部指向自己域名，客户端不再依赖 jsDelivr。

- 依赖 `sbc-sync-dist.timer`（04:40）比 CI 的日构建（04:00 UTC）之后落地；push 后可手动 `systemctl start sbc-sync-dist.service`。
- 站点挂掉客户端仍能起：`.srs` 有 `cache_file` / `interval: 86400` 本地缓存；
  实在不行把 `RULES_BASE_URL` 改回 `https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist` 重跑 CI。
- Sub-Store 里两个文件（`clash` / `singbox`）的**模板 URL 与脚本 URL 也都指向自己域名**，
  `singbox` 用 `template.json`、`clash` 用 `mihomo/config.yaml`：规则集就在本机 nginx，直连即可。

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
| 调整规则顺序或目标组 | `rules/order.yaml`（目标只允许 `reject` / `direct` / `proxies` / `f1tv`；`reject` 仍支持，但当前没有模块用它） |
| 加国家/地区组 | `config/regions.yaml` 加一行（有节点才生成） |
| 换客户端参数（端口/MTU/DNS） | `templates/mihomo.yaml.tpl` / `templates/singbox.json.tpl` |
| 改分组逻辑（默认项、成员顺序） | `lib/grouping.mjs`（两份脚本由它生成） |

改完 push 到 `main`，CI（push + 每日 04:00 UTC）会自动重建并更新 `dist` 分支。

---

## Sub-Store 配置（4 步）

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

### 2. 文件 `clash`（mihomo）

| 配置项 | 值 |
|---|---|
| 类型 | `mihomoConfig` |
| 来源 | 远程 `https://raw.githubusercontent.com/yanglinbin/sub-store-config/dist/mihomo/config.yaml` |
| 处理 1 | 从订阅添加节点：`kitty`，位置 `replace` |
| 处理 2 | 脚本操作：`…/scripts/mihomo.js#name=kitty&noCache=true` |

### 3. 文件 `singbox`（单份自适应双栈）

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
| `redirect=1` | 给 tun 补 `auto_redirect`，**仅 Linux 服务器用**（Windows 上加会 FATAL） |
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
| `clash` | mihomo 脚本 | `lxy` | mihomo 文件，不受本次 sing-box 自适应改动影响 |

### 4.（可选）Gist 同步

脚本不联网，一般不会超时；客户端若仍超时，把两个文件各建一个「同步」任务推到私有 Gist。

## 更换 / 新增订阅

三处引用必须指向同一个名字，否则两端节点集合不一致：

| 位置 | 字段 |
|---|---|
| 文件 `clash` →「从订阅添加节点」 | `sourceName` + `sourceType` |
| 文件 `clash` → 脚本 | `#name=<名字>` |
| 文件 `singbox` → 脚本 | `#name=<名字>&type=sub|col` |

- **A 原地换源**（最省事）：订阅名不变，只改远程 URL
- **B 新建订阅**：改上面三处指针
- **C 组合订阅**：新建 `air` 把多个订阅放进去，`clash` 的指针选「组合订阅」，
  `singbox` 脚本用 `#name=air&type=col&noCache=true`

## 缓存与生效时间

| 层 | 缓存 |
|---|---|
| GitHub raw（模板/脚本） | 5 分钟 |
| jsDelivr（规则集） | 分支缓存 ≤12h（规则每天更新，可接受） |
| Sub-Store 机场订阅 | 1 小时（前端刷新或 `?noCache=true`） |
| Sub-Store 远程脚本 | 1 小时 → 脚本 URL 已带 `#noCache=true`，已绕过 |
| Sub-Store 远程模板 | 1 小时 → 文件已设 `noCache: true`，已绕过 |
| mihomo rule-provider | `interval: 86400` |
| sing-box rule_set | `update_interval: 1d` + `cache_file` |

## IPv6 开关与旧入口

sing-box 默认是**单份自适应双栈**：纯 IPv4 网络、有地址无连通、网络切换都会自动按 IPv4 处理，
正常双栈才放行 AAAA 与 IPv6 出站。不需要再为“有没有 IPv6”维护两份链接。

需要彻底强制关闭 IPv6 时，旧入口仍然可用：

- mihomo：`templates/mihomo.yaml.tpl` 里 `ipv6: true` → `false`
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
- mihomo `find-process-mode: strict` 才能命中进程规则（已默认开启）
- 本机没装 mihomo 时 `npm run probe` 会跳过 mihomo 那半（CI 里不会跳过）
- mihomo 的 rule-provider 用 `format: text`（一行一条），不再用 YAML `payload:`：
  实测 20 万条的 YAML 反序列化约 707ms，逐行切分约 26ms
- `dist` 只发布编译后的 `.srs`（`.json` 源码在编译成功后删除），分支体积约 9MB
- `npm run probe:adaptive` 需要 Linux root（`ip netns`）；CI 每次构建都会跑，覆盖纯 IPv4、双栈、IPv6 黑洞、
  切网、A/AAAA、FakeIP、节点解析与旧 `ipv4=1` 入口。它不修改生产网络，只在隔离 network namespace 内运行。
