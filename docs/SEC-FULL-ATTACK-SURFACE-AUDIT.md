# Chatter r11 前端与桥接审计历史报告（SEC-FE-01..08）

> 2026-12-10 接管更正：本文件原前端行误用 SEC-01..08。以下仅校正编号与结论适用范围，保留历史测试描述；原 2026-11-19 SEC-01..12 全站/后端台账全部继续待逐项映射及隔离后端复验，不由本文件销账。原件仍可在固定 main 提交 2221b5a7b4a820710cfc14d8d7a75cf9ee42ea10 查询。

## 一、审计范围与方法
- **静态全量汇聚点扫描**：覆盖 `ci-isolated/web-candidate/` 下全部 9 个源码与页面文件（`app.js`、`chatter-native-bridge.js`、`music.js`、`search.js`、`navigation.js`、`sw.js`、`index.html`、`download.html`、`navigation.html`）以及 Android/iOS 原生桥接与策略文件（`ChatterBridge.kt`、`Site.kt`、`ChatterSitePolicy.swift`）。
- **真实函数可执行对抗测试**：由 `tests/sec-full-audit.mjs` 从 `app.js` 抽取真实 `esc()`、`linkify()`、`mentionify()`、`parseSafeHttpUrl()`，在独立 VM 中注入 OWASP XSS 与危险协议载荷实测验证。

## 二、逐项攻击面审计结论

| 编号 | 审计项 | 实测/审计状态 | 证据与防线 | 剩余边界 |
| :--- | :--- | :--- | :--- | :--- |
| SEC-FE-01 | HTML/属性转义 `esc()` | 已通过自动化对抗测试 | 8 组 OWASP XSS 载荷（`<script>`、`<img onerror>`、`<svg onload>`、引号逃逸）全部转义，无原始标签泄露 | 持续随新 UI 模板回归 |
| SEC-FE-02 | 消息链接与 @提及渲染 `linkify()` / `mentionify()` | 已通过自动化对抗测试 | 恶意 `@<img onerror=...>` 昵称及带引号 URL 均被转义，所有外链强制 `rel="noopener noreferrer"` | — |
| SEC-FE-03 | 安全网址校验 `parseSafeHttpUrl()` | 已通过自动化对抗测试 | 拦截 `javascript:`、`JaVaScRiPt:`、`vbscript:`、`data:`、`file:`、`blob:` 与协议相对路径 `//evil` | — |
| SEC-FE-04 | 危险执行汇聚点零残留 | 全量扫描 0 命中 | 9 个前端文件 0 处 `eval()`、0 处 `new Function()`、0 处 `document.write()`、0 处 `postMessage(..., '*')`、0 处 `href="javascript:"` | `innerHTML` 需持续保持所有动态插值经 `esc()` 过滤 |
| SEC-FE-05 | 原生桥接 Origin 白名单与 Fail-Closed | 已验证源码与单测 | Android `Site.trusted()` 仅放行生产域与 Debug 回环端口；iOS `ChatterSitePolicy` 严格限制同源；未实现动作返回 `ios_native_action_not_implemented` 不伪造成功 | 需在 Android/iOS CI 真机模拟器执行端到端复验 |
| SEC-FE-06 | 多账号本机存储与历史隔离 | 已通过 Node + 真实 Chromium 验证 | `ch2push:<uid>`、`ch2rmk:<uid>` 按账号隔离；`ch2navAuth` 校验 `uid + bootId + gen`；切号触发 `resetNativeNotifState()` 与 `__chatterClearNavHistory()`；r11 修复 `PRIV-R10-01` 与 `NAV-R10-01` | — |
| SEC-FE-07 | Service Worker 缓存与凭据隔离 | 已通过自动化验证 | `sw.js` 跨源媒体拉取强制 `credentials: 'omit'`；不显式缓存 `/auth/v1/` 或 `/rest/v1/` 接口；强制 `ch-manifest` SHA-256 验真 | — |
| SEC-FE-08 | 群邀请链接与深链账号绑定 | 已通过自动化验证 | 群邀请 token 严格校验 18 位十六进制 `&k=([0-9a-f]{18})`；`__chatterOpenConvById` 强制 `expectedAccountHash === ME()` | — |
| 原 SEC-01..12（待原始逐项映射） | 后端 Supabase RLS / Storage 权限 / Edge Function 越权与限流 | **待隔离后端实测（诚实边界）** | 本轮严格遵守红线，未触碰生产数据库或生产 Edge Function；需在独立测试 Supabase 项目按 RLS 矩阵逐表实测 | 不可在离线前端包中冒充已完成服务端渗透验收 |

## 三、复现命令
```bash
node --test tests/sec-full-audit.mjs
```
