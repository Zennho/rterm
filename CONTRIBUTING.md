# 参与贡献指南 (Contributing)

感谢你关注并愿意参与 `rterm` 的开发！

## 本地环境要求

- **Rust**：1.92+（`edition = "2024"`）
- **Node.js**：20+（含 npm）
- **Tauri 2 系统依赖**：请参阅 [README.md](README.md#安装与使用) 中的平台依赖说明。

## 常用开发与验证命令

```bash
# 1. 运行 6 个核心 Rust crate 的全部单元测试与端到端真协议测试
cargo test -p rterm-core -p rterm-x11 -p rterm-monitor -p rterm-auth -p rterm-sftp -p rterm-ssh

# 2. 校验前端 TypeScript 类型与 Vite 生产打包
cd apps/rterm-desktop
npm ci
npm run build

# 3. 校验 Tauri 2 原生宿主编译（内嵌 dist 资源）
cd ../..
cargo check -p rterm-desktop --features custom-protocol
```

## 提交与 Pull Request 规范

- 使用清晰、简洁的 **Conventional Commits** 提交格式（例如 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`）。
- 新增或修改核心协议逻辑时，请在对应 crate 或 `crates/rterm-ssh/tests/e2e_ssh.rs` 中补充自动化测试。
- 涉及前后端 IPC 模型变更时，务必同步更新 `crates/rterm-core/src/model.rs`（注意 `rename_all_fields = "camelCase"`）与 `apps/rterm-desktop/src/api/types.ts`。
- 严禁提交私钥、密码、真实主机 IP/用户名或本机绝对路径。
- 开源协议遵循 [MIT License](LICENSE)，提交 PR 即表示你同意以相同许可协议贡献代码。
