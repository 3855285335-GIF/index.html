# Chatter iOS 壳

安装后打开的是 Chatter 正式站。网页更新会随正式站生效。支持 iOS 15 及以上。切换应用时，系统缩略图会显示「Chatter 隐私保护中」。麦克风、摄像头和定位由 iOS 首次询问。选择照片、文件或保存下载时使用系统界面。[Chatter 正式站](https://3855285335-gif.github.io/index.html/)

## 下载并安装，三步

1. **拿到 IPA。** 登录 GitHub，进入下面的构建页，点一次绿色成功的运行，拉到 **Artifacts**，下载 **Chatter-unsigned-ipa**。解压下载的 ZIP，里面的 **Chatter.ipa** 就是安装文件。这是未签名包，下一步用你自己的 Apple ID 在本机签名。[构建和下载](https://github.com/3855285335-GIF/index.html/actions/workflows/build-ios-shell.yml)
2. **选一种安装方式。** 用 **Sideloadly** 时，在电脑安装并打开它，用数据线连接 iPhone，解锁并在手机上点「信任」。将 **Chatter.ipa** 拖进 Sideloadly，选中自己的手机，填自己的 Apple ID 后点 **Start**。用 **AltStore Classic** 时，先按官方说明用电脑上的 AltServer 给手机装好 AltStore，把 IPA 放进手机的「文件」，在 AltStore 打开 **My Apps → ＋**，选 **Chatter.ipa**。安装期间让手机能连到电脑上的 AltServer。[Sideloadly 官网](https://sideloadly.io/) · [AltStore Classic 安装说明](https://faq.altstore.io/altstore-classic/how-to-install-altstore-classic)
3. **在手机打开 Chatter。** 若提示开发者不受信任，到「设置 → 通用 → VPN 与设备管理」信任自己的开发者账号。iOS 16 及以上如果要求开发者模式，到「设置 → 隐私与安全性 → 开发者模式」打开，重启后确认。回到主屏幕点 Chatter。免费 Apple ID 签名通常有效 7 天，到期前用同一种工具刷新签名即可。

## 重新编译

修改本目录或构建工作流并推送会自动编译。工作流进入仓库默认分支后，也可以在 GitHub 的 **Actions → Build iOS shell → Run workflow** 选择分支并点运行。需要当前仓库的 Actions 运行权限。产物保留 14 天，到期后重新运行即可。

在装有 Xcode 和 XcodeGen 的 Mac 上，进入本目录运行以下命令。生成的工程位于本目录内。

```sh
xcodegen generate --spec project.yml
xcodebuild -project Chatter.xcodeproj -scheme Chatter -sdk iphoneos \
  -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
```

## 上手机验收

- 打开一段聊天，快速连续切到多任务界面再返回。缩略图应遮住聊天，返回后遮罩应淡出。分别检查刘海、横屏与输入键盘。
- 第一次录语音、视频通话时同意系统权限，再试一次拒绝权限。选择一张照片和一个文件上传，再把聊天里的附件保存到「文件」或相册。
- 点聊天里的地图和 B 站外链，检查能否切至对应应用或 Safari。站内的新窗口链接应留在 Chatter。应用内嵌入的视频播放器应能正常加载。

这个壳使用 WKWebView 自己的登录存储，首次打开需要登录。原生 APNs 锁屏推送需要单独的签名权限和后端接入。
