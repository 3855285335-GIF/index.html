# Chatter 可复用资产索引（v1.0-final）

本文档仅记录 Chatter 项目中值得在新项目直接参考或复用的核心文件路径，不做重构抽离。

## 1. 实时通信与群消息推送去重

- `app.js`
  - 实时广播与数据库信令兜底：`bcast()`、`dbSignal()`、`onDbMsg()`、`onIncoming()`
  - 群消息双层去重（内存 + 持久化状态）与撤回状态覆盖：`grpRow()`
  - 客户端幂等发送、离线队列补发与跨标签页草稿防覆盖：`sendText()`、`deliver()`、`draftMergeWrite()`、`draftSave()`
  - 窗口聚焦/滚底已读判定：`readingChat()`、`markReadSoon()`
- `supabase/functions/chatter-push/index.ts`：Web Push 服务端推送入口（支持按成员过滤与离线通知）。
- `supabase/migrations/20261213000000_fix_group_push_per_member.sql`：群消息按成员推送去重与免打扰数据库逻辑。
- `supabase/migrations/20261213120000_perf_messages_edited_at_idx.sql`：编辑/撤回消息增量同步部分索引。

## 2. 私有媒体接入方案

- `app.js`（私有媒体管理模块，含 `parsePrivPath`、`signPaths`、`resolveDispUrl`、`hydrateContainer`、`renewAndResumeMedia`、`assertNoPublicDowngrade`）：
  - 私有桶签名 URL 批量签发、前端内存缓存、过期自动续签。
  - 禁止私有媒体写入静默降级到公开桶（`assertNoPublicDowngrade`）。
  - 通用超时上传与不确定结果校验：`storageUploadWithTimeout()`。
  - 撤回消息同步清理本人聊天上传文件与缩略图：`doRecall()`。
- `supabase/migrations/20261119055839_chatter_media_ownership.sql`：存储桶归属与删除 RLS 策略。
- `supabase/migrations/20261119060052_chatter_media_types.sql`：媒体类型约束。
- `supabase/functions/chatter-backup/index.ts`：媒体与数据备份 Edge Function。

## 3. 免费技术栈与 CI 配置

- **零构建前端 + PWA 原子更新**：
  - `index.html`（含 `#ch-manifest` 10 文件 SHA-256 资源清单）
  - `sw.js`（Service Worker 跨版本原子缓存与回退机制）
  - `manifest.webmanifest`
- **双端轻量原生壳与自动打包 CI**：
  - `.github/workflows/build-android-shell.yml` + `android-shell/`（GitHub Actions 自动构建、签名验真并发布免登录 `Chatter.apk`）
  - `.github/workflows/build-ios-shell.yml` + `ios-shell/` + `sidestore-source.json`（iOS 壳自动打包与 SideStore 源更新）
- **后端权限与安全加固基线**：
  - `supabase/migrations/20261119055837_chatter_table_privileges.sql`
  - `supabase/migrations/20261119055838_chatter_profile_privacy.sql`
  - `supabase/migrations/20261119060035_chatter_function_privileges.sql`
  - `supabase/migrations/20261119060908_chatter_friend_request_transitions.sql`
  - `supabase/migrations/20261119150000_chatter_moment_privacy.sql`
- **回归测试与辅助 CI**：
  - `tests/p0-20261211a-update-auth.test.mjs`、`tests/p0-moments-sw-auth.test.mjs`
  - `.github/workflows/deploy-search.yml`（Edge Function 部署）
  - `.github/workflows/check-functions.yml`、`.github/workflows/check-map.yml`、`.github/workflows/check-music.yml`（按需手动巡检）
