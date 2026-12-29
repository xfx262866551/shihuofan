# 参与贡献（Contributing）

欢迎提 Issue 和 Pull Request。提交前请确认以下几点：

1. **先开 Issue 说明意图**：功能类改动请先描述场景与验收方式，避免大改动返工。
2. **本地自检**：
   - `pnpm install --frozen-lockfile`
   - `pnpm test:types`
   - `pnpm -r build`
   - `pnpm test`
   四项全部通过再提交。
3. **不要提交密钥与个人数据**：`.env`、任何真实 API Key / Token / 密码、真实店铺或买家数据、云服务器地址、部署记录与数据库备份都不要进仓库；需要配置项时写进 `.env.example` 并留空值。
4. **保持测试有效**：不要为了让测试通过而删改断言；修复问题时同步补测试。
5. **代码风格**：沿用现有 TypeScript 严格模式配置（`tsconfig.base.json`）、现有目录划分与中文用户文案风格。
6. **提交信息**：建议使用 `feat:` / `fix:` / `docs:` / `chore:` 前缀，一次提交只做一件事。
7. **第三方许可**：新增第三方字体、图片或代码时，同时提交其许可证文件（例如 `packages/providers/assets/fonts/OFL.txt` 必须随字体一起保留）。

提交 PR 即表示同意以 MIT 许可证（见 `LICENSE`）发布你的贡献。
