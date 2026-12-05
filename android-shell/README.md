# Chatter 安卓版

1. 用安卓手机打开[下载安装包](https://github.com/3855285335-GIF/index.html/releases/latest/download/Chatter.apk)，也可以在 Chatter 网页的「我」里点「下载安卓安装包」。
2. 在下载列表点开 `Chatter.apk`。若系统询问，给刚才的浏览器或文件管理器开启「允许安装未知应用」，再返回点「安装」。安装后可以关回这个权限。
3. 打开 Chatter 并登录。第一次录音、视频通话或定位时，手机会询问对应权限。以后用同一链接下载新版，可以覆盖安装。

支持安卓 7.0 及以上。网页会随线上版本更新。切后台或唤起系统选择器时，安卓壳会盖上防窥层，回到应用后淡出。安卓 12 起使用系统模糊效果。通知权限已声明，系统级离线推送仍需要单独实现原生推送通道。

## 如何构建与发布

在仓库的「Actions」选「Build Android Shell」，点「Run workflow」（运行工作流），选择主分支。修改安卓工程时也会自动构建。构建机使用 JDK 17、Gradle 8.9 和 Android SDK 35。主分支通过单元测试和签名校验后更新固定标签 `android-latest` 下的安装包，并把它设为最新发行版。公开仓库和发行附件保留期间，上面的下载地址可重复使用。

## 下一版如何沿用签名

仓库只收录公开证书指纹和本版安装包的公开签名块。构建机会用安卓官方工具检查安装包的全部内容和签名身份。公开签名块只能用于完全相同的安装包。网页更新不需要更换安卓签名。应用标识为 `io.github.chatter.shell`。

发布内容有变的原生版本时，先递增构建配置里的 `versionCode`，然后选择一种方式：

* **无人值守签名。** 在仓库的「Settings → Secrets and variables → Actions → New repository secret」保存名为 `CHATTER_ANDROID_SIGNING_PEM` 的签名身份，内容为首次发布使用的私钥及对应证书。首次发布机器上的持有人也可用下面的命令从本地文件直接设置，命令不会显示密钥。
* **离线签名。** 保管私钥的机器先编译 Release 安装包，再用 `signing/sign.sh` 签名，用 `apksigcopier extract` 更新 `signing/release/` 中的公开签名。提交公开签名块后工作流即可再次独立编译、验签和发布。证书不匹配或内容有变化都会阻止发布，保留上一版。

```sh
gh secret set CHATTER_ANDROID_SIGNING_PEM --repo 3855285335-GIF/index.html < "$HOME/.local/share/chatter-signing/android/identity.pem"
```

在安卓工程目录执行离线构建和签名：

```sh
gradle testReleaseUnitTest assembleRelease
export APKSIGNER="$ANDROID_HOME/build-tools/35.0.0/apksigner"
bash signing/sign.sh "$HOME/.local/share/chatter-signing/android/identity.pem" \
  build/outputs/apk/release/Chatter-release-unsigned.apk /tmp/Chatter.apk
python3 -m venv /tmp/chatter-signature-tools
/tmp/chatter-signature-tools/bin/pip install --only-binary=:all: --require-hashes -r signing/requirements.txt
/tmp/chatter-signature-tools/bin/apksigcopier extract /tmp/Chatter.apk signing/release
```

`signing/first-key.sh` 仅在全新应用首次建立身份时使用。请在安全位置单独保管原签名和加密备份。已安装用户的覆盖更新依赖这份原签名。
