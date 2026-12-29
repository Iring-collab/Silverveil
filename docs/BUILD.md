# 从源码运行与打包

如果只想用程序，请直接[下载 Windows x64 程序包](https://github.com/Iring-collab/Silverveil/releases/tag/v0.3.1)。GitHub 自动生成的 Source code 只含源码。

## 从源码启动

以下命令从仓库根目录运行，保留 `silverveil/` 和 `repo/` 两个同级目录。使用 Node.js 24 和 CPython 3.12，发行包用的是 Node.js 24.22.2、CPython 3.12.10。应用本身无需 npm 安装、第三方 Python 包或 Git 服务。

```powershell
node silverveil/src/personal/server.mjs
```

打开终端输出的本机地址。默认资料存放在仓库根目录下的 `personal-data`。可以用 `SV_PERSONAL_HOME` 指定其他目录，或用 `SV_PYTHON` 指定解释器。调试时请用单独的测试资料。

## 测试和 Windows x64 打包

在 PowerShell 里运行。需要完整的 Node.js 与 CPython x64 安装，以及 .NET Framework 4.x 的 C# 编译器。输出目录必须是新目录。

```powershell
node --test silverveil/test/personal-memory.test.mjs
node --no-warnings --experimental-vm-modules silverveil/tools/personal/modules.mjs
python -I silverveil/tools/personal/build.py ../Windows-preview
```

构建脚本只打包列出的程序文件和运行时，随后用临时资料执行启动器自检。输出中的 `manifest.json` 记录运行时版本和文件摘要。想单独导出可构建的源码树，可另运行下面的命令。

```powershell
python -I silverveil/tools/personal/build.py --source ../Source-preview
```

[approved.json](../silverveil/tools/personal/approved.json) 是服务入口依赖的 JavaScript 模块清单。[argent.lock.json](../argent.lock.json) 固定了 ARGENT 的提交和文件摘要。若修改依赖，先核对新增文件及其来源，再更新清单。请保留原文件的换行格式。

## 可选的界面回归

本机已有 Playwright Core 与 Chrome 时，可用 `SV_PLAYWRIGHT_CORE` 和 `SV_TEST_BROWSER` 指定模块目录与浏览器可执行文件。以下命令在本机使用测试资料和模拟模型服务，输出截图和检查结果。

```powershell
node silverveil/tools/personal/check-ui.mjs ../Windows-preview/app ../ui-results
```

[使用指南](GUIDE.md) · [许可证和来源](../NOTICE.md) · [首页](../README.md)
