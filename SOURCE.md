# PaperLens 2.0.0 · 对应源码与构建 / Corresponding Source

**获取源码**　请在安装包同一下载位置免费下载 `PaperLens-Source-2.0.0.zip`。其中包含本版本项目源文件、构建脚本、锁文件、许可文本及 vendor/ 下两份 PDF 引擎上游源码。安装后也可在设置中点“许可与源码”，打开 resources 目录内的 PaperLens-Source.zip（不重复存放这两份上游压缩包）。获取遇到问题请联系 [Topology](mailto:bywxbyjb13224@gmail.com)。

Download **PaperLens-Source-2.0.0.zip** beside the installer at no additional charge. It includes the project, scripts, version records and both PDF sources below. The copy inside the installed resources folder omits only these upstream archives.

| 上游源码 | SHA-256 |
| --- | --- |
| [PyMuPDF 2.2](https://files.pythonhosted.org/packages/a9/c5/25a5e7d63224bece0196207ab3e8f300abcd079051a79447be370d387e02/pymupdf-2.2.tar.gz) | 593ad37f814496e359dea5c4d7532856842988bf35320cb3e25d03e9438ae236 |
| [MuPDF 1.28.6](https://mupdf.com/downloads/archive/mupdf-1.28.6-source.tar.gz) | dc85000640a45d90ca9b77b061f6ca67cce0c4d4fbecf8819647baf573eef101 |

本构建使用 PyPI 发布的 PyMuPDF，未修改这两份上游组件。若需自行构建引擎，解包 PyMuPDF 源码，将 MuPDF 源码压缩包原样复制为其根目录 mupdf.tgz，按其中 setup.py 的构建说明安装所需 Visual Studio C++ 工具和 SWIG 后构建。上游许可和第三方声明保留在相应源码包中。

## Windows x64 构建

建议使用 Python 3.14、Node.js 22 或更高版本及 PowerShell 7。在解压的源码根目录执行以下命令。首次构建需要联网下载依赖。打包脚本优先使用 vendor/ 或 release/ 下校验通过的上游源码，否则从上表下载。Conda 环境应保留运行库包缓存的 info/licenses。

```powershell
python -m venv backend\.venv
$py = ".\backend\.venv\Scripts\python.exe"
if (Test-Path backend\requirements-build.txt) {
    & $py -m pip install -r backend\requirements.txt -r backend\requirements-build.txt
} else {
    & $py -m pip install -r backend\requirements.txt pymupdf==2.2 pyinstaller
}
npm ci --prefix frontend
npm ci --prefix desktop
.\build_desktop.ps1
```

backend/requirements-build.txt 在发行源码包中记录本次构建识别的 Python 组件版本。前端与桌面依赖由各自的 package-lock.json 记录。第三方许可汇总见 THIRD-PARTY-LICENSES.txt。更换运行时或依赖须重新核对版本、来源和许可。

## 发布检查

- 从同一次构建取用安装包和完整源码包，核对 SHA-256 和版本，在同一下载位置并列提供，保持源码可用。不要仅发布安装包或用主分支链接替代对应版本。
- 在干净环境检查安装包内的 NOTICE、LICENSE、商业授权页、许可汇总及项目源码。检查源码包不含数据库、密钥、用户文件、缓存或私有素材。
- 如修改软件并提供远程网络交互，另按 AGPL 第 13 条向相关用户显著提供该修改版的对应源码下载入口。

## 本地构建与热更新

1. **日常改前端 2–3 秒本机热更新（免重打 PyInstaller/NSIS）**：
   修改 `frontend/` 且仅改动 UI 时（后端接口版本同为 `2.0.0`），运行根目录脚本：
   ```powershell
   D:\PaperLens\update_frontend.ps1
   ```
   脚本会编译 `frontend\dist`、计算 SHA-256 写入 `D:\PaperLensData\frontend_override\manifest.json`（启动时若校验失败或接口版本不匹配会自动安全回退内置前端）。重开 PaperLens 即可生效；如需还原，可在「设置 → 外观与阅读偏好」点击 **「恢复内置前端」**。
2. **全量重新打包安装向导**：修改涉及后端或需要分发安装包时，在 PowerShell 中运行：
   ```powershell
   D:\PaperLens\build_desktop.ps1
   ```
   脚本会自动完成：**前端 `tsc + vite build` → PyInstaller 打包后端可执行目录 → `electron-builder` 生成新版 `D:\PaperLens\release\PaperLens-Setup-2.0.0.exe`**。直接运行新版安装向导覆盖安装，原有文献、导读与密钥全部保留。

---


## macOS (arm64 & x64) 构建

建议使用 macOS 14+（Apple Silicon）或 macOS 15 Intel（x64）、Python 3.14、Node.js 24。在解压的源码根目录执行以下命令（或使用 GitHub Actions 工作流 `.github/workflows/release-mac.yml` 手动触发 / 推送 `v*` 标签构建）：

```bash
python3 -m venv backend/.venv
backend/.venv/bin/python -m pip install --upgrade pip
if [ -f backend/requirements-build.txt ]; then
  backend/.venv/bin/python -m pip install -r backend/requirements.txt -r backend/requirements-build.txt
else
  backend/.venv/bin/python -m pip install -r backend/requirements.txt pymupdf==2.2 pyinstaller pytest
fi
npm ci --prefix frontend
npm ci --prefix desktop
./build_desktop.sh --arch arm64   # 或 --arch x64
```

- **前端热更新（API v2.0.0）**：运行 `./update_frontend.sh`（默认写入 `~/Library/Application Support/PaperLens/data/frontend_override`，可用 `--data-dir <path>` 覆盖）。
- **签名与公证环境变量**：设置 `CSC_LINK` + `CSC_KEY_PASSWORD`（或 `APPLE_IDENTITY`）启用签名；同时设置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 启用 Apple 公证。未提供时脚本自动设置 `CSC_IDENTITY_AUTO_DISCOVERY=false` 生成未签名/ad-hoc DMG。
- **未签名 DMG 首次启动**：可在 **系统设置 → 隐私与安全性 → 仍要打开** 放行，或执行 `xattr -cr /Applications/PaperLens.app`。

---

测试另装 pytest、jsonschema，指定隔离的 PAPERLENS_DATA_DIR。macOS 无头 CI 环境中可设置 `PAPERLENS_DISABLE_KEYCHAIN=1` 避免钥匙串弹窗。
