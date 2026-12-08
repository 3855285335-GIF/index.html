# Chatter SEC 编号严格映射与原始 2026-11-19 安全台账对齐表

原则声明：**严禁重新定义原始 `SEC-01..12` 编号来变相销账**。本表将 r11 新增的前端安全测试明确重命名为 `SEC-FE-01..08`，并与 `docs/CHATTER_MASTER_REQUIREMENTS.md` 中 2026-11-19 原始历史安全台账建立一一映射。

## 一、原始历史安全台账（`SEC-01..12`，后端与全站，严禁提前销账）

| 原始编号 | 历史台账审计项 | 当前状态 | 验证边界与下一步 |
| :--- | :--- | :--- | :--- |
| SEC-01..12（后端核心项） | 2026-11-19 全站安全复核：TRUNCATE 权限收口、`profiles` RLS、Storage 桶策略、`SECURITY DEFINER` 函数 `search_path` 锁定、`session_alive` 兜底、Edge Function 鉴权与限流 | **待隔离/只读后端核查（未销账）** | 严禁直接压测生产库 `uaoiqbxptnbrvkzjwguc`；使用同目录 `sec-backend-matrix-runner.mjs` 在独立隔离 Supabase 测试项目执行实测，并配合生产库只读 SQL 核对权限清单 |

## 二、前端静态与函数级对抗测试（明确归类为 `SEC-FE-01..08`，不替代 `SEC-01..12`）

| 前端编号 | 对应测试 | 验证性质 | 状态 |
| :--- | :--- | :--- | :--- |
| SEC-FE-01/02 | `esc()` / `linkify()` / `mentionify()` OWASP XSS 载荷转义 | 真实抽取函数动态执行 | 已通过（仅覆盖前端转义） |
| SEC-FE-03 | `parseSafeHttpUrl()` 危险协议拦截 | 真实抽取函数动态执行 | 已通过（仅覆盖前端校验） |
| SEC-FE-04 | 9 个前端文件危险汇聚点零残留（`eval`/`document.write`/`*` postMessage） | 静态源码扫描 | 已通过（静态检查，非完整动态渗透） |
| SEC-FE-05/06 | 原生桥接白名单与多账号本地存储/历史隔离 | 静态 + Node/Chromium 动态验证 | 阶段通过（待真机端到端复验） |
| SEC-FE-07/08 | `sw.js` 缓存凭据隔离与群邀请 18 位 token 正则 | 静态 + 源码校验 | 已通过（待真实后端联调） |
