# 规则集回归矩阵

本文记录 2026-12-21 两阶段优化的设计边界、代表性分流结果和反例。

- 审计基线：`main` = `59d772f`（PR #2 合并后）
- 第一阶段：`6f583fc`（proxy 同出口去重、FakeIP 与 lancidr 隔离、F1TV DNS 视图、`sbc-sync-dist` 预检）
- 第二阶段：本文件所在提交（Apple/iCloud/gfw/direct 同出口去重、`copilot.microsoft.com` 覆盖修正、Steam CIDR 最小化）
- 验证方式：解包实际编译后的 `.srs` 逐条匹配，并与渲染后的 route/DNS 规则顺序对照；所有数字来自构建产物，不代表真实流量或用户访问频率。

## 设计约束

1. 同出口去重只删除能被**更早的同出口** `DOMAIN` / `DOMAIN-SUFFIX` 或**本模块更短后缀**严格覆盖的条目；关键字、正则、跨出口项和无法证明等价的条目全部保留。
2. `direct-pinned` 仍由**去重前的原始** `direct ∩ proxy` 派生，不参与去重，保持原有优先级与例外。
3. 默认出口仍为 `final` 组，`final` 选择器默认 `DIRECT`；DNS 未命中任何域名表时仍走本地 + 境外并发竞速，`dns.final` 仍为 `local-dns`。
4. 不改变节点来源、选择器结构、订阅源和地区偏好；不把共享域名整类直连，不凭猜测扩展 Apple/Xbox/Steam 商店或新增地区业务规则。
5. F1TV 的 DNS 视图只投影域名字段，排除 `MultiViewer.exe` 进程条件；路由规则中的进程 OR 语义保持不变。

## 代表性域名与 IP 回归表

“改前”指 `59d772f`，改后指两阶段完成后的当前产物。DNS 列仅列 A 记录首条命中；AAAA/HTTPS 的细节见下一节。

| 域名 / IP | 改前路由 | 改后路由 | 改后 DNS(A) | 最终出口 | 说明 |
|---|---|---|---|---|---|
| `copilot.microsoft.com` | `microsoft -> direct` | `overrides -> proxies` | `overrides -> fakeip` | `proxies` | 修正 `gfw` 与 `microsoft` 的明确冲突 |
| `api.copilot.microsoft.com` | `microsoft -> direct` | `overrides -> proxies` | `overrides -> fakeip` | `proxies` | 后缀边界覆盖子域 |
| `notcopilot.microsoft.com` | `microsoft -> direct` | `microsoft -> direct` | `microsoft-dns -> local-dns` | `direct` | 反例：不得误命中 `copilot.microsoft.com` |
| `copilot.microsoft.com.evil` | `microsoft -> direct` | `microsoft -> direct` | `microsoft-dns -> local-dns` | `direct` | 反例：后缀不得跨标签匹配 |
| `www.microsoft.com` | `microsoft -> direct` | `microsoft -> direct` | `microsoft-dns -> local-dns` | `direct` | Microsoft 主范围不变 |
| `microsoft365.com` | `microsoft -> direct` | `microsoft -> direct` | `microsoft-dns -> local-dns` | `direct` | 未扩大到整类共享域 |
| `www.apple.com` | `apple -> direct` | `apple -> direct` | `apple -> local-dns` | `direct` | 现有直连保持 |
| `apple.com` | `proxy -> proxies` | `proxy -> proxies` | `proxy -> fakeip` | `proxies` | 根域策略未擅自改动，待用户决定 |
| `icloud.com` | `icloud -> direct` | `icloud -> direct` | `icloud -> local-dns` | `direct` | 现有直连保持 |
| `xbox.com` / `xboxlive.com` | `proxy -> proxies` | `proxy -> proxies` | `proxy -> fakeip` | `proxies` | 原有业务出口偏好未改动 |
| `store.steampowered.com` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | 商店/社区现有代理路径保持 |
| `api.steampowered.com` | `steam -> direct` | `steam -> direct` | `steam-dns -> local-dns` | `direct` | Steam 直连域名保持 |
| `steamcdn-a.akamaihd.net` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | CDN 现有代理路径保持 |
| `formula1.com` | `f1tv -> f1tv` | `f1tv -> f1tv` | `f1tv-dns -> fakeip` | `f1tv` | F1TV 路由与选择器不变，DNS 走 FakeIP |
| `api.multiviewer.dev` | `f1tv -> f1tv` | `f1tv -> f1tv` | `f1tv-dns -> fakeip` | `f1tv` | `MultiViewer.exe` 只影响路由，不进入 DNS 视图 |
| `f1.com` | `proxy -> proxies` | `proxy -> proxies` | `proxy -> fakeip` | `proxies` | 是否并入 F1TV 属偏好，未擅自扩展 |
| `openai.com` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | AI 服务现有代理覆盖保持 |
| `gemini.google.com` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | AI 服务现有代理覆盖保持 |
| `api.openai.com` | `gfw -> proxies` | `ai-openai -> ai` | `ai-openai -> fakeip` | `ai`（默认美国→新加坡→日本首个有节点） | 四类 AI 共用选择器；仍优先美国/新加坡/日本 |
| `claude.ai` | `gfw -> proxies` | `ai-claude -> ai` | `ai-claude -> fakeip` | `ai`（默认美国→新加坡→日本首个有节点） | 官方 Claude 后缀；不含第三方 `chatbotclaude` 猜测 |
| `copilot.microsoft.com` | `overrides -> proxies` | `ai-copilot -> ai` | `ai-copilot -> fakeip` | `ai`（默认美国→新加坡→日本首个有节点） | Copilot 共用 AI 组；Microsoft 主范围不变 |
| `githubcopilot.com` | `gfw -> proxies` | `ai-copilot -> ai` | `ai-copilot -> fakeip` | `ai`（默认美国→新加坡→日本首个有节点） | Copilot 专用域名 |
| `gemini.google.com` | `gfw -> proxies` | `ai-gemini -> ai` | `ai-gemini -> fakeip` | `ai`（默认美国→新加坡→日本首个有节点） | 具体主机精确匹配，不扩 `google.com` |
| `api.deepseek.com` | `final -> final` | `ai-cn -> direct` | `ai-cn -> local-dns` | `direct` | 国内 AI API 按实际域名直连 |
| `openai-hub.com` | `direct -> direct` | `direct -> direct` | `direct -> local-dns` | `direct` | 反例：第三方域名不得进 AI 组 |
| `gemini-galaxy.com` | `direct -> direct` | `direct -> direct` | `direct -> local-dns` | `direct` | 反例：不得按 `gemini` 关键词误收 |
| `github.com` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | GitHub 主站保持代理，不进 AI 组 |
| `t.me` / `telegram.org` | `gfw -> proxies` | `gfw -> proxies` | `gfw -> fakeip` | `proxies` | Telegram 域名保持代理 |
| `replicate.com` | `final -> final` | `final -> final` | `fallback: race` | `final`（默认 `DIRECT`） | 无明确代理证据，未盲目扩充 AI 清单 |
| `192.168.1.1` / `10.0.0.1` | `lancidr -> direct` | `lancidr -> direct` | — | `direct` | 普通局域网仍直连 |
| `198.18.0.1` / `198.19.255.254` | `lancidr -> direct` | `final -> final` | — | `final`（默认 `DIRECT`） | 已从 lancidr 扣除 FakeIP 地址池 |
| `fc00::1` | `lancidr -> direct` | `final -> final` | — | `final`（默认 `DIRECT`） | 扣除 `fc00::/18` FakeIP IPv6 前缀 |
| `fc40::1` / `fd12::1` | `lancidr -> direct` | `lancidr -> direct` | — | `direct` | 其余 ULA 不被误删 |
| `155.133.240.1` | `steam -> direct` | `steam -> direct` | — | `direct` | Steam CIDR 并集等价 |
| `149.154.167.50` | `telegramcidr -> proxies` | `telegramcidr -> proxies` | — | `proxies` | 其他 IP 规则不变 |
| `1.1.8.1` | `cncidr -> direct` | `cncidr -> direct` | — | `direct` | 其他 IP 规则不变 |
| `8.8.8.8` | `final -> final` | `final -> final` | — | `final`（默认 `DIRECT`） | 默认兜底语义不变 |

> `lancidr` 扣除 FakeIP 地址池后，未命中域名规则的 FakeIP 流量仍可能落到 `final=DIRECT` 默认兜底。本次只修正地址空间归属，避免把合成地址当作局域网直连，不宣称已消除真实流量泄漏。

> AI 组的默认地区是运行时脚本根据节点组生成的；模板骨架只有一个 `ai` 选择器，不含地区成员。
> 默认顺序是美国 → 新加坡 → 日本，取首个有节点的地区；三者都缺时退到 `proxies`，不会自动直连。
> `DIRECT` 只在成员末位供手动选择。运行时某个地区 url-test 失败**不会**自动跨区切换。

## 故障切换与敏感服务边界

- 地区 url-test 的成员只来自**同一地区**；`f1tv`/`ai` 的自动默认只在首选地区组内切换。
  成员列表里的 `proxies`/`DIRECT` 是手动兜底，不是自动跨区或静默直连。
- `ai` 与 `f1tv` 在 `order.yaml` 中禁止 `allow_cross_region_fallback: true`；构建校验、dist 校验、
  `sbc-update` 与 `sbc-switch` 都会检查 AI 四模块落到 `ai`、F1TV 落到 `f1tv`，发现被改成 `DIRECT`/`proxies`
  时拒绝替换并保留旧配置。
- 规则冲突检测新增：AI 四模块必须落到 `ai`、F1TV 必须落到 `f1tv`；`cache_file.enabled` 必须为 true，
  保护 FakeIP/DNS 与选择器状态。更新仍保留上游哈希与模板引用一致性校验（`build-info.json`
  的 `inputs`、`dist` 同步前逐项检查规则文件）。

## DNS 行为核对

| 域名类别 | A | AAAA | HTTPS / SVCB |
|---|---|---|---|
| 首个 direct 模块之前（`overrides`、`subscription`） | `fakeip` | `fakeip` | `fallback: race` |
| 首个 direct 模块之后、代理出口（`google`、`gfw`、`proxy`） | `fakeip` | `predefined: NOERROR` | `fallback: race` |
| 直连出口（`selfhost`、`private`、`microsoft`、`apple`、`icloud`、`steam`、`direct-pinned`、`direct`） | `evaluate: local-dns`（失败转 `local-dns-2`） | 同 A | 同 A |
| F1TV（`f1tv-dns`） | `fakeip` | `predefined: NOERROR` | `fallback: race` |
| 未命中任何域名表 | 本地 + 境外并发竞速 | 同上 | 同上 |

`ipv4=1` 模式会把所有送往 FakeIP 的 AAAA 改为明确空答并移除 `inet6_range`；F1TV 规则在双栈和 IPv4 模式下都不会把 AAAA 送往无 IPv6 地址池的 FakeIP，选择器结构不变。

## 量化结果（实际构建产物）

### 第一阶段

- `proxy`：26,871 → 22,316 条（-4,555）；Mihomo list 节省 70,546 B；SRS 节省 24,095 B。
- `build-info.builtEntries`：145,892 → 141,346（-4,546，其中 `lancidr` 因拆分 +9）。
- `direct-pinned`：保持 106 条；解包 `.srs` 对 4,555 个被删条目检查 8,958 个样本，路由与 DNS 首条类别 0 差异。
- `lancidr`：28 → 37 条，移除 FakeIP 地址空间；`f1tv-dns` 新增 97 B。

### 第二阶段

| 模块 | 条数变化 | list 字节变化 | SRS 字节变化 |
|---|---:|---:|---:|
| `apple` | 165 → 128（-37） | -1,470 B | -397 B |
| `icloud` | 53 → 52（-1） | -24 B | -5 B |
| `gfw` | 4,493 → 4,466（-27，含移入 overrides 的 `copilot.microsoft.com`） | -656 B | -234 B |
| `direct` | 108,295 → 108,137（-158） | -2,646 B | -983 B |
| `steam` | 44 → 21（CIDR 40 → 17，集合不变） | -569 B | 0 B |
| `overrides` | 3 → 4（+1） | +24 B | +20 B |

- 合计 `builtEntries`：141,346 → 141,101（-245）。
- 合计 Mihomo list：2,126,646 → 2,121,305 B（-5,341 B）。
- 合计 SRS：621,515 → 619,916 B（-1,599 B）。
- 第二阶段共移除 223 个条目（185 条后缀 + 38 条精确域名，按脚本构造 593 个样本）。除 `gfw` 中 `copilot.microsoft.com` 的预期覆盖修正（2 个样本）外，其余 222 个条目在 591 个根域/子域/反例样本上路由与 A/AAAA/HTTPS/SVCB/TXT DNS 均为 0 差异。

## 未改动但需用户决定的偏好

- `apple.com`、`mzstatic.com`、`cdn-apple.com`、`itunes.com` 根域仍在 `proxy`；是否将整个 Apple 根域改为直连会扩大共享域范围，本次不改。
- `xbox.com`、`xboxlive.com`、`xboxservices.com`、`gamepass.com`、`xboxgamepass.com` 仍走 `proxy`；若希望 Xbox/Game Pass 直连需明确确认。
- Steam 商店/社区/CDN 仍走 `gfw`/`proxy`，仅下载域名与 IP 段直连；若希望商店直连需明确确认。
- `f1.com` 仍走 `proxy`，未并入 `f1tv` 选择器；如 F1TV 需要覆盖该域应单独确认。
- `replicate.com` 等落 `final` 的 AI 域名没有明确代理证据，未扩充清单。

## 可复核验证

```sh
npm test
npm run build
npm run validate
sing-box check -c dist/singbox/template.json -D dist/singbox
npm run probe
```

产物比对方法：用 `sing-box rule-set decompile` 解包前后两版 `.srs`，按 `order.yaml` 和 `dns.rules` 顺序模拟首条命中；再对每条被删规则构造根域、子域和反例样本，确认路由出口与各查询类型的首个 DNS 动作一致。
