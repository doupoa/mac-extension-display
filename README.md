# Mac 扩展屏

把 Windows 笔记本的屏幕用作 Mac 的第二块显示器。Mac 上可以把编辑器、终端等窗口拖到虚拟扩展屏。Windows 在同一内网用 Edge 或 Chrome 打开接收页，输满 8 位授权码后自动连接。

Mac 用 ScreenCaptureKit 采集虚拟显示器，局域网 HTTPS 传送原分辨率的无损 PNG，优先更新有变化的区域。Windows 可以全屏显示，并在原尺寸和等比缩放间切换。键盘和鼠标在 Mac 上操作。

## 本地构建

需要 macOS 14 或更新版本、Xcode Command Line Tools 和 Node.js 22 或更新版本。构建机用 Apple Silicon 实测。构建脚本以本机架构编译，无需安装 npm 依赖。

```sh
xcode-select --install  # 已安装可跳过
git clone https://github.com/doupoa/mac-extension-display.git
cd mac-extension-display
./build.sh
```

输出为 `dist/Mac 扩展屏.app`。如果 Node.js 是通过 nvm 等工具安装的，Finder 启动时可能找不到它，可以指定终端当前的 Node 路径。

```sh
MAC_EXTENSION_NODE="$(command -v node)" "./dist/Mac 扩展屏.app/Contents/MacOS/MacExtension"
```

## 签名校验与首次启动

本地构建使用 ad hoc 签名。下面的校验可检查包内容与签名是否一致，本地构建未经过 Apple 公证。

```sh
APP="./dist/Mac 扩展屏.app"
codesign --verify --strict --verbose=2 "$APP"
open "$APP"
```

从压缩包解压时，把 `APP` 指向解压后的应用。如 macOS 阻止启动，在确认来源后，先尝试打开，再到「系统设置 → 隐私与安全性 → 安全性」点击「仍要打开」。[Apple 的打开说明](https://support.apple.com/en-us/102445)

首次使用时，在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」为「Mac 扩展屏」授权，按提示退出后重新打开。重建或替换应用后，macOS 可能要求再次授权。

## 连接

1. 在 Mac 打开应用并查看控制页。默认本机控制地址为 `http://127.0.0.1:48764/`。
2. 在 Windows 浏览器打开控制页显示的 HTTPS 地址。首次连接时查看自签名证书的 SHA-256 指纹，与 Mac 控制页中的指纹核对一致后再继续。
3. 输入或粘贴授权码。校验通过后 Mac 创建扩展显示器，接收页自动尝试全屏。如果浏览器需要额外手势，点击「进入全屏」。
4. 在 Mac 上把窗口拖到扩展屏。可在两端结束共享。

默认接收端口为 TCP `48765`。在使用标签页休眠的 Edge 上，可以在「设置 → 系统和性能」中将此接收地址加入休眠例外。[Edge 休眠例外说明](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/sleepingtabsblockedforurls)

## 实现范围

虚拟屏使用 macOS 的非公开 `CGVirtualDisplay` 接口，未来系统更新可能改变它的行为。HTTPS 证书和授权码在本机生成。此项目面向可信局域网，控制页只在 Mac 回环接口监听。

许可证见 [MIT LICENSE](LICENSE)，第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
