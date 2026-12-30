# 心跳三本册子（账本 / 错题本 / 摘抄本）使用约定

本插件通过 `heartbeat-books` MCP 服务提供与 DSH 实时共用的三本明文册子工具（底层共享同一份 `ledger.md`、`corrections.md`、`excerpts.md` 及归档文件）：

- **`ledger`（共享账本）**：当对话中出现待办、计划、承诺、想做的事或某项待办已完成时，主动调用 `ledger`（`add` / `list` / `done`）登记或勾掉，无需等用户明令「记一下」。
- **`corrections`（错题本）**：当用户指出你说错、做错、记错或纠正你的做法时，主动调用 `corrections`（`add`）记下一句话；已复盘写入长期记忆或人设后用 `done` 勾掉。
- **`excerpt`（摘抄本）**：遇到值得原样留下的句子或小事时调用 `excerpt`（`add` / `list` / `remove`）抄录，只增不减（除非主动 `remove`）。
