# PaperLens v2.0.0 候选版验收摘要

2026-12-26 · Windows x64

## 当前候选的复核结果

| 检查 | 结果 |
|---|---|
| 版本一致性 | 11 项声明均为 2.0.0 |
| 后端 | 118 项通过，含外部签名目录集成用例；54 个子测试通过，1 条依赖弃用警告 |
| 前端 | 33 项通过，TypeScript 和 Vite 构建成功。部分构建分块超过 500 kB |
| 桌面端 | 主进程、预加载脚本、静态资源解析器均通过 Node 语法检查 |
| 旧版用户配置 | 1.9.0 和 1.9.9 分别在独立配置中保存 Alt+X。启动 2.0.0 后均保留旧键位，自动备份提示只出现一次 |
| 迁移和重启 | 两条路径均从 D 盘隔离目录迁到 C 盘临时目录。自动重启与冷启动都使用新库，核对合成 PDF 字节，新备份写入新库 |
| 恢复和撤销 | 两条路径均从自动备份预览、确认恢复并重启，偏好与快捷键恢复；撤销并重启后再次核对变化，最后成功切回旧库 |

桌面验证使用从安装包提取的应用副本。测试入口隔离 Electron 用户配置、隐藏窗口并代选测试文件和确认操作。应用使用原始 ASAR、实际 IPC、冻结后端和重启流程。全部资料均为合成样本。

## 复现检查

在本地开发环境安装后端依赖、pytest、jsonschema 和前端锁定依赖。将 PAPERLENS_DATA_DIR 设为专用临时目录，依次运行以下命令。

~~~powershell
python tools/check_versions.py
python -m pytest backend/tests
node --check desktop/main.js
node --check desktop/preload.js
node --check desktop/static_resolver.js
Push-Location frontend
npm test
npm run build
Pop-Location
~~~

签名目录集成用例需要通过 PAPERLENS_QA_SIGNED_DIR 提供包含公开签名清单、公钥及对应分片的测试副本，缺少该夹具时会跳过。无需签名私钥。

## 验证边界

旧候选曾在隔离 Wine 前缀中完成两条 NSIS 静默覆盖升级及重装，验证了版本注册和设置保留。当前候选的安装包摘要已变化，不能把这项旧结果视为当前安装器通过原生 Windows 覆盖升级。正式发布前仍需用当前包在干净 Windows 环境验证安装向导、重装和跨账户 DPAPI 密钥重新授权。macOS 仅预留开发入口。
