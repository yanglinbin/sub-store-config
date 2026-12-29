# 性能基线与 urltest 选值（阶段一）

> 历史记录，保留当时版本与测量值。当前分流、规则集数量及验证方式见 [1.15 配置说明](../README.md)。

日期：2026-12-21
基线提交：`c2c2909`（`origin/main`，含 PR #5 自适应双栈）
环境：ali 生产机（sing-box 1.14.3，systemd，未重启、未改配置）；本机 macOS（sing-box 1.14.10，用于构建/冒烟）

> 本文只记录**只读观测**与**可复现模拟**。没有在生产上执行 `restart`、`switch`、`reload`，
> 也没有把未验证的激进参数直接推到线上。所有时间单位为 ms，DNS 的 P50/P95 由样本排序后取最近秩。

## 1. 阶段一结论

| 项 | 改前 | 改后（本次提交） | 依据 |
|---|---|---|---|
| 地区组节点数 | 22 个节点，8 个进地区组 | 22 个节点，22 个进地区组（过滤仍保留） | ali `/proxies` 的 `all` 字段；旧正则 `下载专用\|x0\.01\|电信` |
| 地区组 | 香港 2、台湾 1、日本 2、美国 1、新加坡 2 | 香港 4、台湾 2、日本 4、美国 2、新加坡 4（按 ali 节点名静态计算） | 22 个节点名 + `config/regions.yaml`；不把“电信”当低倍率（静态重算） |
| url-test 间隔/容差 | 300s / 500ms | 180s / 80ms | `config/urltest.yaml`；源码语义与模拟见下 |
| 空闲停止探测 | 模板未显式写（sing-box 1.14.3 默认 30m） | 15m（显式 `idle_timeout: 900`） | sing-box 1.14.3 `protocol/group/urltest.go` |
| 切换时是否断连接 | 模板选择器 `interrupt_exist_connections: true`，urltest 未显式写 | urltest 显式 `false`；选择器保持原值 | 避免健康检查切换打断已有连接；选择器行为未改 |
| DNS 冷/热查询 | 只有零散 spot check | 有 7 个热样本/查询的 P50/P95 | ali `/dns/query`，见 §4 |

**没有改**：节点池（`kitty`/`cxy`/`lxy` 等订阅源）、自适应双栈逻辑、`final`/`direct` 默认直连、
`f1tv` 默认美国、规则集顺序与 `singbox-ipv4` 兼容入口。

## 2. 22 个节点只有 8 个地区组成员：原因与修正

ali 当前生效配置（只读）：

```text
22 个 VLESS 节点
proxies 组 28 个成员（5 个地区组 + 22 个节点 + DIRECT）
地区 urltest：香港 2、台湾 1、日本 2、美国 1、新加坡 2
```

节点名分为 `•电信01/02` 与 `•移联01/02` 两类。旧 `config/node-filter.yaml` 的
`region_exclude_regex` 含 `电信`，而该正则只作用于**地区组**，所以：

- 14 个带 `电信` 的节点被排除出地区 url-test；
- 8 个 `移联` 节点留下；
- 22 个节点仍全部在 `proxies` 组里，可手动选。

这不是机场掉线，也不是地区识别失败；是过滤规则把**接入方式**误当成了“下载专用/低倍率”语义。
本次保留 `下载专用|x0\.01`（真正的吞吐/倍率筛选），移除 `电信`。按 ali 当前节点名重算：

| 地区 | 改前地区组成员 | 改后地区组成员 |
|---|---:|---:|
| 香港 | 2 | 4 |
| 台湾 | 1 | 2 |
| 日本 | 2 | 4 |
| 美国 | 1 | 2 |
| 新加坡 | 2 | 4 |
| 合计 | 8 | 22 |

> 这是**静态重算**，不是线上切换后的 `/proxies` 结果；生产要等下次 `sbc-update` 拉到新脚本/模板后才会变化。
> 上表按 `ali` 当前 22 个节点名逐条归类；未出现的“香港中转”类节点不计入。
> 如果后续实测某个 `电信` 入口确实长期劣化，应写更精确的节点名片段（例如 `•电信01`）并在 benchmark 里有样本支持，
> 不要再用单个接入方式关键词整类排除。

## 3. urltest 候选比较（模拟，非线上）

脚本：`npm run benchmark:simulate -- --seconds 3600 --probes 5`（seed `20261221`，5 个节点，
每分钟至少一条新连接，故障/变快/抖动时间线相同）。

模拟复刻 sing-box 1.14.3 `Select()`：当前选中节点先作为基线，只有 `delay + tolerance` 严格更小才替换。

| interval | tolerance | idle_timeout | 切换次数 | 每小时探测轮数 | 说明 |
|---:|---:|---:|---:|---:|---|
| 300 | 500 | 900 | 0 | 13 | 节点变快/故障时几乎不跟随，长期保留旧选择 |
| 180 | 50 | 900 | 3 | 21 | 跟随快，但抖动导致反复切换 |
| 180 | 80 | 900 | 1 | 21 | 既跟随明显变化，又过滤小抖动（本次选值） |
| 180 | 120 | 900 | 1 | 21 | 同样稳定，但恢复/变快时更迟钝 |
| 180 | 80 | 1800 | 1 | 21 | 与 15m 的切换结果相同；空闲探测窗口更长，省不了多少流量 |

结论：**180s / 80ms / 15m / 不打断已有连接** 是延迟跟随与切换稳定性的折中；120ms 也可用，但对“快 80~119ms”的改善不响应。
模拟不能替代线上统计，下一轮应在 ali 的 `/proxies` history 里累计至少 24h 的样本再复核。

## 4. DNS 冷/热查询（ali 实测）

采集方式：通过 SSH 本地端口转发到 ali 的 `127.0.0.1:9090`，只调用 `/dns/query`；
每个 `(name,type)` 先记 1 次 cold（本进程首查，未清 sing-box 缓存），再连续 7 次 warm。
`cold` 可能已经是热缓存，因此只作参考；`warm.n=7`。

| 查询 | cold | warm P50 | warm P95 | 备注 |
|---|---:|---:|---:|---|
| `www.google.com` A | 33.3 | 17.5 | 37.0 | 代理域名 → FakeIP v4 |
| `www.google.com` AAAA | 20.1 | 19.4 | 50.4 | ali 当前无公网 IPv6，AAAA 空答；不触发 v6 探针 |
| `mmbiz.qpic.cn` A | 15.6 | 18.1 | 49.1 | 国内直连域名 → local-dns |
| `mmbiz.qpic.cn` AAAA | 68.6 | 17.4 | 99.5 | 空答，长尾来自上游/控制面抖动 |
| `api.openai.com` A | 16.7 | 17.1 | 58.1 | 代理域名 → FakeIP v4 |
| `claude.ai` A | 18.8 | 16.8 | 46.4 | 代理域名 → FakeIP v4 |
| `gemini.google.com` A | 17.1 | 17.8 | 58.4 | 代理域名 → FakeIP v4 |
| `github.com` A | 15.7 | 16.9 | 41.0 | 代理域名 → FakeIP v4 |

**超时回退**：ali 当前默认接口只有 Docker/TUN 的 ULA 与链路本地地址，没有 `2000::/3` 公网 IPv6，
因此地址门直接对 AAAA 空答，不进入 `v6-probe` 的 1s 超时分支。纯 IPv4/黑洞/切网的真实运行验证需要
Linux root + `ip netns`，见 §5；本次没有在 ali 上伪造网络状态。

**IPv6 探针开销**：地址门不通过时开销接近 0（不发起 v6 查询）；只有默认接口出现公网 IPv6 地址时，
才会为每个 AAAA 付一次只走 IPv6 的 DoH 往返，最坏受 `V6_PROBE_TIMEOUT=1s` 约束。该路径的实测数字
应来自隔离 netns 的 `probe:adaptive`，而不是本表。

## 5. 隔离运行验证（纯 IPv4 / 双栈 / 黑洞 / 切网）

`npm run probe:adaptive` 在 Linux root + network namespace 内启动 sing-box 1.14.3，覆盖：

- 纯 IPv4：AAAA 立即空答、不发起 v6 探针、IPv6 字面量/reject；
- 正常双栈：v6-probe 通过后代理域名 FakeIP v6、直连域名真实 AAAA；
- IPv6 黑洞：有地址无连通时 AAAA 在约 1s 后回退，A/FakeIP v4 不受影响；
- 切网：移除全局 IPv6 后重新按纯 IPv4 处理；
- 旧 `ipv4=1` 入口：双栈环境下仍强制 IPv4。

本机（macOS）无法跑 `ip netns`，本次只能在 CI/ali 的 Linux 环境执行。命令与断言在
`build/probe-adaptive.mjs`；它不修改生产网络，只在隔离 namespace 内运行。

## 6. 复现命令

```sh
# 模拟候选（本地，无网络）
npm run benchmark:simulate -- --seconds 3600 --probes 5

# ali 只读运行基线（通过 SSH 隧道；不要在服务器上装 node）
ssh -N -L 19090:127.0.0.1:9090 ali &
node build/benchmark-runtime.mjs --api http://127.0.0.1:19090 --rounds 7 \
  --groups 香港,台湾,日本,美国,新加坡 --out /tmp/ali-baseline.json

# 隔离网络验证（Linux root / CI）
npm run build
sudo npm run probe:adaptive
```

## 7. 局限

- `ali` 的 `/proxies` history 只保留最近一次探测（sing-box 1.14 的 `history` 结构），无法直接导出 24h 分位数；
  需要后续加监控采样或定期抓取，才能给出长期 P50/P95。
- DNS 表是单次采集的 7 个热样本，受当时上游 DNS/控制面负载影响；不是全年统计。
- 模拟的节点延迟/故障是人工时间线，只用于比较参数相对差异，不代表真实机场质量。
- 本次没有生产变更；`电信` 节点进入地区组的效果要等新配置下发后由 `/proxies` 复核。

## 8. 阶段四监控（离线）

- `server/sbc-monitor.sh --simulate`：去重/30m 冷却/恢复状态机，输出 `预期=1/1/2`，不发送真实通知。
- `tests/sbc-monitor.test.mjs`：覆盖健康、无当前节点、冷却去重、IPv6 缺探针、dry-run 不写状态。
- `probe:adaptive` 已在隔离 netns 内用 sing-box 1.14.3 跑通纯 IPv4/双栈/黑洞/切网/旧入口。
- 未安装 `sbc-monitor.timer`、未配置/触发真实 webhook；这是部署步骤，不是本次已完成的生产变更。

## 9. AI 选择器合并（Owner 新要求）

- OpenAI/Claude/Gemini/Copilot 四类规则仍分开维护（域名边界不变），但路由统一落到一个 `ai`
  手动选择器；成员顺序为 美国 → 新加坡 → 日本 → 其他地区组 → `proxies` → `DIRECT`。
- 默认只取前三者中**首个实际有节点**的地区；三组全缺时默认 `proxies`，不自动直连。
  `DIRECT` 只在成员末位供手动选择。
- 静态默认回退 ≠ 运行时故障切换：地区 url-test 失败时，`ai` 不会自动换到下一个国家；
  地区组内部仍按 180s/80ms 在同地区节点间测速。

## 10. 监控误报修正（2026-12-21 18:10）

- 现象：台湾/日本/美国/新加坡在 18:10 报“结果过期”，18:40 冷却后再次报；DNS 同时报 3/9 失败。
- 原因：`idle_timeout=900` 会在组内无新连接时停止 ticker，旧 history 过期并不等于节点故障；
  旧监控直接把过期当故障。DNS 告警则来自探测请求/上游抖动，而不是预期 AAAA 空答。
- 修正：过期组先通过只读 `clash_api /group/<name>/delay` 主动复核；成功视为空闲，连续 2 次失败才告警。
  DNS 每个样本连续 2 次失败才告警，空 AAAA 不算失败。同轮多组异常合并为一条 webhook。
- 该结论来自 18:10–18:44 的脱敏日志与 18:43 的实时 `/proxies`/DNS 复核；18:41 前的 DNS ERROR
  主要是 `anywhere.spider.ecs.aliyuncs.com`（阿里内部域名）与 webhook 主机 `hooks.orca.dev` 的超时，
  不是四类 AI 域名或 AAAA 空答。
