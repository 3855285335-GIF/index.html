# Chatter 永久需求总台账（CHATTER_MASTER_REQUIREMENTS.md）

基准日期：2026-12-07 · 正式仓库：`3855285335-GIF/index.html`（最新核实 `main`：`3cf1380（隔离修复候选：20261209c，未合并）`）

| 编号 | 所属主线 | 原始用户要求 | 负责方 | 当前状态 | 下一步 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| BASE-01..03 | 基础纪律 | 零新增付费、先备份独立分支、不未经批准动生产/main/签名/线上 | GPT + Gemini | 持续执行中 | 每次提交前逐项核对 |
| PROD-01..03 | 产品与体验 | 保留全部已有功能、3 Tab 底部导航 + 顶部动态、保留共同空间/听歌等长期创意 | Gemini | 等待合流 | 合并前逐项跑完整功能清单 |
| UI-01..02 | 视觉与启动 | 根治退出重进黑白屏闪烁；定位 iPhone PWA 顶部异常模糊（不盲叠 CSS） | Gemini | 尚未真机验证 | 集中在 iPhone 14 真机与双端壳联合验证 |
| UI-03..05 | 移动端交互 | 安卓毛玻璃开关与后台防窥解耦、禁缩放与禁双击、统一页内返回链 | Gemini + GPT | 局部验证通过（模拟器 12/12） | 补齐真实 app.js 通知/文件选择与真机验证 |
| UI-06..11 | 8.6.8 RC2 冻结 | 保留 372px 桌面左栏、13 种字体、6 气泡预设、设置页 7 组 60 ID、8 类空状态 | Gemini | 等待合流（冻结原件未动） | 作为统一合流基线 |
| AND-01..06 | Android 原生 | 修复 5 项历史 BUG、补齐完整通知业务、归档可安装 Debug APK 与 SHA-256 | Gemini + GPT | 修复处理中 | CI 归档 Debug APK + 真实 app.js 回归 |
| IOS-01..04 | iOS 原生 | Swift + WKWebView 工程、Simulator XCTest、Windows+iPhone 免费自签指南 | Gemini + GPT | 局部验证通过（5/5 + 无签名 IPA） | 补齐完整网页业务集成与真机集中验收 |
| DL-01 | 统一下载 | 提供 Android/iOS/Web 统一下载与诚实安装说明页（`download.html`） | Gemini | 已有候选修复 | 合流前补齐正式 SHA-256 与版本号 |
| PERF-01..07 | 性能优化专项 | 启动、长聊天滚动、GPU/毛玻璃、内存释放、数据库/Realtime 效率、耗电基准 | Gemini + GPT | 未开始（纳入独立专项） | 建立优化前真实性能基准后逐项优化 |
| PRIV-01..04 | 私有媒体 8.7.1 | 私有桶、RLS、Edge Function 限流与超时补丁、历史公开媒体迁移与恢复 | GPT（Gemini 交叉审查） | 局部验证通过 | Edge 新补丁官方 Supabase 全栈复验 + Gemini 审查 |
| INV-01..08 | 安全邀请 8.7.0 | 单人/多人邀请、PG15/PG17、INV-D01/D02/E01/F01 并发、旧群 RPC 兼容、真实网页接入 | Gemini（GPT 交叉审查） | 已有候选修复（r5 解决 INV-F01） | PG15/PG17 实跑 r5 + 与最新私有媒体双迁移复验 |
| SEC-01..12 | 早期全站安全 | 复核 2026-11-19 历史安全审查（TRUNCATE、profiles、Storage、search_path、session_alive 兜底等） | GPT + Gemini | 待重新核查 | 基于生产只读核查逐项销账 |
| MERGE-01..04 | 合流与可读源码 | 全部 `.tar.xz.b64` 分片转为可读明文源码，五条候选线合流为单一可交付版本 | GPT + Gemini | 等待合流 | 所有阻断项清零后统一明文合流 |
