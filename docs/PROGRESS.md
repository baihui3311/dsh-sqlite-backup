# 开发进度（内部明细，不进 npm 包）

## 2026-12-18 · v0.3.0 市场化首发

- 仓库已达 0.3.0 功能冻结（scan_cancel / browse_dirs / 路径提示 / W4 version 随包），
  本次为「验收态 → 市场发布态」整理，功能代码零改动。
- 发布仓整改（全部为 manifest 与文档级）：
  - `package.json` 补 `private: false`、`repository`（指回本仓）、`files` 白名单加 `CHANGELOG.md`。
  - 新建 `CHANGELOG.md`（Keep a Changelog，0.3.0 置顶章节）。
  - README 安装段从「验收阶段」口径改为市场/npm/GitHub 三通道安装说明。
- 门禁：`node --check client.js` + `node --check dist/server.mjs` + `npm test`（node:test 集成 57 用例全过）
  + `npm run smoke`（MCP stdio 17 项全过：initialize / tools/list(20) / 典型调用）。
- 门禁顺带修：`npm test` script 在 Node ≥24 下 `--test <目录>` 解析失败，改 glob 形式双兼容（57 用例全过）。
- 门禁顺带修：`package-lock.json` 内 version 停留在 0.1.0（升版未刷新 lock），已随本次 install 刷新至 0.3.0。
- 构建可复现性验证：`npm run build` 后 `git diff` 显示 dist 零实质变化（仅 CRLF/LF 行尾表现），
  client.js 与已提交产物逐字节一致——不存在发旧 bundle 风险。
- 版本权威三同步：git tag `v0.3.0` = CHANGELOG `0.3.0` = package.json `0.3.0`（首次入库无历史 tag，
  本 tag 为首个发版锚点）。
- 双通道：先推 GitHub（main + tag），后发 npm（网页上传，刷脸 2FA）。
- 市场首录：`awesome-dsh-plugin` 新增 `data/plugins/baihui3311__dsh-sqlite-backup.yml`
  （仓龄 2026-12-17 19:39 起，满 1 天后 regate 自动重跑转绿）。
