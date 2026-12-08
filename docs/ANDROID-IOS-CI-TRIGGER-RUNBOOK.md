# Android / iOS 隔离 CI 触发与日志回收操作手册（不触碰 main / 生产库 / RC2 / 正式签名）

## 1. Android 隔离 CI（`.github/workflows/staging-android-emulator-ci.yml`）
- **分支隔离守卫**：仅在 `refs/heads/staging/android-shell-ci` 触发，绝不触发 `android-shell/**` 正式发布流，绝不使用正式签名密钥。
- **产出物**：JVM 单测日志（`testDebugUnitTest` + `testReleaseUnitTest`）、可安装 Debug APK（`Chatter-debug-staging.apk` + `apksigner` 校验 + SHA-256）、API `30 / 31 / 33 / 35` 模拟器业务测试报告与截图。
- **触发命令（在本地克隆官方仓库后执行）**：
```bash
git fetch origin
git checkout -B staging/android-shell-ci origin/staging/android-shell-ci || git checkout -b staging/android-shell-ci
# 将 chatter-mobile-r11-20261208k.zip 中的 ci-isolated/mobile-android/ 与 .github/workflows/staging-android-emulator-ci.yml 覆盖到工作区
git add ci-isolated/mobile-android .github/workflows/staging-android-emulator-ci.yml
git commit -m "ci(staging): trigger isolated Android emulator & Debug APK build (r11)"
git push -u origin staging/android-shell-ci
# 若使用 GitHub CLI 也可手动触发：
gh workflow run staging-android-emulator-ci.yml --ref staging/android-shell-ci
```

## 2. iOS 隔离 CI（`.github/workflows/staging-ios-simulator-ci.yml`）
- **分支隔离守卫**：仅在 `refs/heads/staging/ios-shell-ci` 的 `macos-15` Runner 触发。
- **产出物**：Swift 单测与 XCUITest 原始日志（`ios-xctest.log`）、模拟器最终截图（`ios-simulator-final.png`）、明确标注为未签名的 `ChatterShell-UNSIGNED.ipa` 与 SHA-256。
- **签名与安装诚实边界**：免费零成本产出为 **UNSIGNED** 包，无法直接安装到未越狱 iPhone；个人免费 Apple ID 可通过 AltStore/Sideloadly 侧载自测（7 天有效、最多 3 应用）；日常免折腾仍推荐 Safari「添加到主屏幕」PWA。
- **触发命令**：
```bash
git fetch origin
git checkout -B staging/ios-shell-ci origin/staging/ios-shell-ci || git checkout -b staging/ios-shell-ci
git add ci-isolated/mobile-ios .github/workflows/staging-ios-simulator-ci.yml
git commit -m "ci(staging): trigger isolated iOS Simulator XCTest & unsigned IPA build (r11)"
git push -u origin staging/ios-shell-ci
gh workflow run staging-ios-simulator-ci.yml --ref staging/ios-shell-ci
```
