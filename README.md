# Chatter（已归档 · v1.0-final）

> **项目状态：已归档（Archived）**
> 本项目已完成工程验证目标，现正式冻结所有新功能开发、视觉微调与常规维护，最终封版版本为 `v1.0-final`（前端版本 `20261213i`，Service Worker `8.6.27`）。

## 项目说明

Chatter 是一个基于零构建纯前端 PWA + Supabase + 轻量 Android/iOS 原生壳构建的即时通讯工程验证项目。

- 可复用核心模块路径索引见 [ASSETS.md](ASSETS.md)。
- 最终封版安装包可在 GitHub Releases（`android-latest` / `ios-latest`）获取。

## 归档后需检查或关停的外部服务与 CI 任务

为避免后续产生不必要的免费额度消耗或后台定时任务噪音，请按需检查以下项目：

1. **GitHub 定时保活与备份仓库（`3855285335-GIF/chatter-keepalive`）**
   - 以下 4 个工作流目前处于启用状态，如不再需要保活或备份可直接在 Actions 页面禁用：
     - `.github/workflows/keepalive.yml`（Supabase 保活）
     - `.github/workflows/backup.yml`（每日备份数据库）
     - `.github/workflows/media-backup-tests.yml`（检查媒体备份及恢复）
     - `.github/workflows/media-tests.yml`（媒体备份安全单元测试）
   - 注意：`games-keepalive.yml` 属于游戏项目保活，如仍在用请保留。
2. **本仓库的 GitHub Actions 工作流**
   - 本仓库没有 `schedule` 定时任务，其余构建/巡检工作流仅在手动触发或推送代码时运行；如果不再使用 Issue 自动中继，可在 Actions 中禁用 `.github/workflows/gemini-issue14-relay.yml`。
3. **Supabase 项目（`uaoiqbxptnbrvkzjwguc`）**
   - 关闭保活任务后，Supabase 免费项目在连续 7 天无活动后会自动暂停（不扣费，数据保留）；如需彻底停用可手动 Pause 或清理测试账号与存储桶文件。
4. **静态托管站点**
   - **Vercel**（`chatterapphtml.vercel.app`）与 **GitHub Pages**（`3855285335-gif.github.io/index.html/`）均为静态托管，归档后不推代码不会触发构建；如不再对外访问，可在各自设置页停用或删除绑定。
5. **多余历史仓库**
   - 如确认不再需要早期副本 `3855285335-GIF/chatter`，可先关闭其 Pages 再手动删除。
