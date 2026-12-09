# Chatter 移动端历史 BUG 台账、国内推送评估与 iOS 免费方案边界

## 一、移动端历史 BUG 台账（基线：`main` 提交 `3cf1380（隔离修复候选：20261209d，未合并）`）

| 编号 | 平台/版本 | BUG 描述 | 复现与验证状态 | 根因定位 | 修复方案 | 复发风险 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| AND-01 | Android APK (`versionCode=1`) | 关闭「离开自动毛玻璃」后切后台/选图仍强制模糊 | 已确认（源码实锤；待 CI 模拟器 API 30/31/33/35 复现与验证） | `app.js:11109/11187` 仅改网页 `ch2privBlur`；`MainActivity.kt:139-173` 无桥接，切后台/失焦/选相册均无条件 `conceal()` 施加 `22dp RenderEffect`，且 `reveal()` 存在 `fading` 竞态 | 新增 `ChatterBridge.kt`（`WebViewCompat.addWebMessageListener`）同步开关至 `SharedPreferences`；保留手动锁屏防窥；系统弹窗/选文件豁免；修复 `reveal()` 动画取消竞态 | 中（需在 API 30/31/33/35 模拟器实测连续 5 次焦点切换无残留） |
| AND-02 | Android APK (`versionCode=1`) | 通知功能无法开启 | 已确认（源码实锤；待 CI 模拟器与真机验证） | `AndroidManifest.xml:9` 仅声明 `POST_NOTIFICATIONS`，从未申请运行时权限或建通知渠道；Android `WebView` 无 `PushManager`/`Notification`，`app.js:8685` 直接拦截 | 补齐 Android 13+ 权限申请、拒绝后跳系统设置、`NotificationChannel`、隐私藏正文、点击直达会话、登出按账号清理；明确返回 `offlinePushAvailable: false` 不伪装离线推送 | 高（进程被杀后的远程离线推送仍待单独接入推送通道） |
| AND-03 | Android APK (`versionCode=1`) | 文件选择器在导航/连点/迟到回调下存在状态竞态 | 已确认（源码实锤；已写 4 组 7 场景纯 Kotlin 单测，待 CI 实跑） | `BrowserChrome.kt:165-167` `pageChanged()` 清空 `picker` 时漏置 `pickerOpen=false`，且无单调令牌隔离迟到 `ActivityResult` | 新增 `FilePickerState.kt` 单调令牌状态机，校验 `token` 与 `origin`，导航/连点安全取消旧回调并丢弃迟到结果 | 低（单调令牌 + 单元测试覆盖） |
| AND-04 | Android APK (`versionCode=1`) | 系统返回键/手势返回在聊天页易直接退出 App | 已确认（源码实锤；待 CI 模拟器验证） | `MainActivity.kt:174` 仅判 `page.canGoBack()`，未先交网页关闭弹窗或退回会话列表 | 建立统一页内返回协议 `__chatterHandleNativeBack()`：灯箱 -> 菜单/弹窗/搜索 -> 退出聊天 -> 仅信任域历史或退出 | 低 |
| AND-05 | Android APK (`versionCode=1`) | 原生 WebView 未显式禁用缩放与系统字号放大 | 已确认（源码实锤；待 CI 模拟器验证） | `MainActivity.kt:56-67` 未设 `setSupportZoom(false)`、`builtInZoomControls=false`、`textZoom=100` | 在 `MainActivity.kt` 显式锁定缩放与 `textZoom=100`，不影响网页内图片查看与地图手势 | 低 |

## 二、Android 国内网络离线推送零成本方案评估（诚实边界）
1. **FCM（Firebase Cloud Messaging）**：免费，但在中国大陆无 Google Play 服务或直连受阻的机型上**不可靠**，不能作为国内用户的唯一离线推送方案。
2. **国内厂商推送（小米/华为/OPPO/vivo/魅族）**：需要各厂商开发者认证（部分需企业主体或软件著作权），个人开发者门槛高，且需分别集成 SDK。
3. **UnifiedPush（零付费开源去中心化推送）**：免费开源，不依赖 Google 服务，但需要用户在手机上配合安装 UnifiedPush 分发器（如 ntfy），普通熟人用户上手成本较高。
4. **当前诚实策略**：本轮先把**原生权限、通知渠道、前台/活跃本地提醒、点击直达会话、账号隔离与登出清理**做扎实，并在接口和界面上明确标明 `offlinePushAvailable: false`（绝不把轮询或网页横幅冒充进程被杀后的系统离线推送）。

## 三、iOS 原生壳免费与付费能力清晰分界
- **当前零成本已落地（不花 \$99/年、不用第三方企业证书）**：
  - 独立 `ios-shell/` 工程（Swift + `WKWebView`，与 Android/PWA 共用同一套 Chatter 网页与后端）。
  - GitHub Actions 固定 `macos-15` 免费编译 + iOS Simulator 真实运行 XCTest + 生成明确标注为 **UNSIGNED** 的 `.ipa`（绝不冒充可直接安装的已签名 IPA）。
  - 个人免费 Apple ID 可通过 AltStore/Sideloadly 侧载自测（限制：7 天有效、最多 3 个应用）。
- **必须付费 Apple Developer Program（\$99/年）才支持的能力**：
  - APNs 系统级离线推送（`aps-environment` entitlement）。
  - Universal Links（`com.apple.developer.associated-domains` entitlement）。
  - TestFlight 分发与 1 年期免重签覆盖更新。
