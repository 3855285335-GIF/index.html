# Chatter STR-01 ~ STR-07 量化分析基线与多主线推进计划（r11 更新）

状态声明：本文件为工程分析、可执行容量模型与多主线推进记录，**不代表 STR-01 ~ STR-07 已解决或可销账**；所有七项战略议题继续作为永久长期跟踪项保留。

## 1. STR-01 & STR-04：国内访问、加载速度与注册/登录成功率
- **已实测基线（r11）**：
  - `supabase-2.45.4.js`、`leaflet.js`、`leaflet.css` 等全部 10/10 清单资源本地化托管，**零外部公共 CDN 脚本依赖**（已纳入 `tests/str-capacity-model.mjs` 自动化校验）。
  - 实测静态资源总传输体积：12 项文件 Raw `1762.9 KB` / Gzip `518.9 KB`；其中首屏关键路径（`index.html + app.js + chatter-native-bridge.js + supabase-2.45.4.js`）仅 **`349.4 KB` Gzip**，音乐/搜索/导航模块按需懒加载。
  - 登录/注册链路 `authTry()` 已具备 3 次指数退避重试，且严格区分网络超时/拦截错误与账号密码错误，避免误导用户。
- **真实瓶颈与诚实边界**：GitHub Pages 与 Supabase 默认域名在国内部分移动/宽带运营商下仍可能存在 TLS 握手慢或间歇丢包；本机沙盒无法替代国内多运营商真网拨测。
- **下一步实证任务（100% 免费）**：在隔离诊断页记录首屏各阶段耗时（DNS/TLS/首字节/脚本就绪，仅本机展示不上传）及注册/登录错误码分布，持续观察真实国内成功率。

## 2. STR-02 & STR-03：100% 免费额度容量模型与长期零成本可行性
- **Supabase 免费层硬边界**：数据库 `500 MB`、Storage `1 GB (1024 MB)`、月流量（Egress）`5 GB (5120 MB)`、MAU `50,000`、连续 7 天无活动自动暂停。
- **可执行容量仿真结果（`tests/str-capacity-model.mjs` 实跑验证）**：
  - **高风险基线（10 人，每人日发 10 张 2 MB 原图、不清理）**：仅 **`5.1 天`** 即填满 `1 GB` Storage 上限，不可持续。
  - **推荐零成本配置 A（10 人，每人日发 6 张 220 KB 压缩图 + 30 天清理 + 75% 本地/SW 缓存命中）**：稳态 Storage `386.7 MB <= 1024 MB`、月流量 `~1.74 GB <= 5 GB`、年数据库增长 `< 75 MB <= 500 MB` -> **长期稳态运行于 100% 免费层内**。
  - **推荐零成本配置 B（25 人，每人日发 4 张 180 KB 压缩图 + 14 天清理 + 80% 缓存命中）**：稳态 Storage `246.1 MB <= 1024 MB`、月流量 `~0.65 GB <= 5 GB` -> **25 人熟人圈仍稳态运行于 100% 免费层内**。
- **长期零成本运营与过期风险（STR-03）**：
  - Supabase 7 天无活暂停：依赖自然活跃或免费合法健康检查；
  - Android 正式签名：由仓库私有签名体系持续维护（零成本，隔离包严禁触碰）；
  - iOS 零成本边界：不花 $99/年开发者账号时，CI 产出明确标注 **UNSIGNED** 的 `.ipa`，并诚实引导用户优先使用 PWA「添加到主屏幕」或个人免费 Apple ID 7 天侧载自测。

## 3. STR-05 / STR-06 / STR-07：产品定位、引导与小规模使用价值
- **定位聚焦**：Chatter 聚焦「熟人小圈子、无广告、可控隐私、100% 免费、即开即用」，保留全部既有偏好（13 字体、6 预设+自定义气泡色、3 主题、工具箱、防窥遮罩）而不盲目堆砌重型商业 IM 模块。
- **透明引导**：持续在设置与更新说明中标明真实能力边界（本地提醒 vs 离线推送、桌面添加 vs 原生壳）。

## 4. 五条并行主线当前进度与诚实边界（r11）
1. **移动端状态机收口（PRIV-R10-01 / NAV-R10-01）**：已完成 `app.js` 序列化写入/失败补偿与物理方向解耦修复；真实 Chromium 5/5 导航用例通过，Node 30/30 通过；保留 `gpt-r10-preview.mjs` 与 `gpt-r10-guard.py` 原始测试未改。
2. **Android 隔离 CI（主线 1）**：`staging-android-emulator-ci.yml` 与 `ci-isolated/mobile-android/` 全隔离配置、4 组 Kotlin 单测与模拟器测试脚本已就绪且 `MainActivity.kt` 保持原样；**诚实边界**：本 Linux 沙盒无 Android SDK/模拟器，实际 Debug APK 编译与模拟器实跑需在 GitHub Actions 执行。
3. **iOS 独立构建与模拟器测试（主线 2）**：`staging-ios-simulator-ci.yml`（`macos-15`）与 `ci-isolated/mobile-ios/` Swift 单测/XCUITest 已就绪；**诚实边界**：本 Linux 沙盒无 macOS/Xcode，需在 GitHub Actions `macos-15` 执行。
4. **PERF 全量真实业务基准（主线 3）**：已在真实 Chromium 156 完成 500 会话×2000 待发项优化前后对照（69.8ms -> 52.7ms）、1000 消息富文本渲染（103.8ms）及 12 项静态体积实测（见 `docs/PERF-REAL-BENCHMARK-R11.md`）。
5. **SEC 全量攻击面审计（主线 4）**：已完成前端 9 文件危险汇聚点零残留扫描 + 真实 `esc/linkify/mentionify/parseSafeHttpUrl` OWASP 对抗测试 + 跨账号与 SW 隔离验证（见 `docs/SEC-FULL-ATTACK-SURFACE-AUDIT.md`）；服务端 RLS/Edge 越权需独立隔离测试库实测。
