# Windows LibSQL 连接释放修复

本目录提供 `@libsql/win32-x64-msvc@0.5.22-quant.1` 的本地 npm 包，供根目录 `overrides` 锁定使用。`npm ci` 直接安装包内原生模块，不需要在部署机器安装 Rust，也不执行安装后补丁脚本。

修复来源：[tursodatabase/libsql #2261](https://github.com/tursodatabase/libsql/pull/2261)。Rust `LibsqlConnection::drop` 和内部 `Connection::drop` 会先后调用 `disconnect`；旧代码第一次关闭 SQLite 句柄后未将指针置空，第二次关闭会访问已释放内存。这里只回移关闭后 `self.raw = std::ptr::null_mut()`，SQLite 对空指针关闭是安全的空操作。

## 范围

- JS 接口仍为 `libsql 0.5.22`，Rust crate 仍为 `libsql 0.9.23`，上游 Cargo.lock 的其他依赖版本保持不变。
- 仅覆盖 Windows x64 原生模块，不改变 Linux/macOS 包或数据库文件格式、事务、查询、风控参数。
- 包名中的 `msvc` 是现有 Neon 加载器的 Windows x64 选择键。此回移包实际使用 **Rust 1.99.1 GNU / MinGW-w64 GCC 15.2.0 / N-API 6** 构建。只依赖 Windows 系统 DLL，不需要部署 MinGW DLL；导入清单随包保存在 `provenance.json`。
- 源码压缩包和 crate 的 SHA-256 在构建脚本中固定；包内记录补丁、原生模块哈希和工具链信息。npm 包的完整性另由项目 `package-lock.json` 校验。补丁源码和构建脚本随仓库提交，完整调试符号留在构建目录。
- 这是当前 Windows 原生崩溃的定向回移，不代表其他平台已完成该上游问题的修复或验证。未来换用正式上游版本前，应确认其 Rust 代码已包含修复并通过原生生命周期回归。

## 重建

在 Windows x64 准备 Rust `1.99.1-x86_64-pc-windows-gnu`、MinGW-w64 GCC 15.2.0、CMake、Ninja、Git（`usr/bin/cp`）、Node/npm 和 tar，并将工具加入当前终端 PATH。构建目录必须是新的 ASCII 路径；MinGW 链接器不能处理本项目路径中的中文字符。

```powershell
rustup toolchain install 1.99.1-x86_64-pc-windows-gnu --profile minimal
./scripts/build-libsql-windows.ps1 -BuildRoot C:/Temp/quant-libsql-fixed-build
npm install --ignore-scripts
node tests/system/databaseNativeLifecycle.test.mjs
npm run test:safety
npm run build
```

重建会生成本目录的 `.tgz`；审核原生包哈希、锁文件和完整回归后再提交。不要使用旧版本强制退出、失败重试、禁止 GC 或跳过 Windows 测试代替修复。
