# 会话跨工作区移动

添加全局斜杠命令 `/move-session`，用于在 DSH 的工作区之间移动对话。

## 用法

```text
/move-session <session> [workspace]
/move-session --list
/move-session --cancel <session>
```

`<session>` 可以是完整的 Session ID、唯一的 ID 前缀或标题片段。完整 ID 可从会话行菜单的 `Copy session ID` 复制；标题包含空格时请加引号。`[workspace]` 可以是工作区 ID、标题或完整目录路径。省略时移动到运行该命令的会话所在的工作区。找不到或匹配到多个结果时会直接拒绝并列出候选。

支持普通对话，包括运行该命令的当前会话和未归入工作区的会话。拒绝单独移动 `subagent` / `side` 对话，也拒绝仍需要格式迁移的旧版会话日志。

## 操作过程（实际执行的步骤）

1. 命令把待迁移任务写入 `~/.dsh/session-moves/pending/`，并启动一个与 DSH 分离的 Node worker。
2. worker 等待发起命令的 DSH Host 进程彻底退出；DSH 运行期间不修改在线会话或其工作区记录。
3. Host 退出后，worker 依次：
   - 迁移会话目录到目标工作区对应的会话根目录；
   - 仅改写会话日志头部的 `cwd`，保留全部历史事件行；
   - 从旧工作区的 `sessionIds` 移除该会话，并加入目标工作区；
   - 删除绑定旧 `cwd` 的投影缓存；
   - 校验迁移结果。
4. 修改前自动备份会话目录、`workspace.json` 和投影缓存到 `~/.dsh/backups/session-move-<session-id>-<timestamp>/`；任一步失败会回滚。
5. 重新打开 DeepSeek Harness 后，目标对话出现在目标工作区。

### 示例

把「探索 PiWeb」这个对话移到 PiWeb 工作区（在当前会话中执行；省略工作区时会移动到当前会话所在工作区）：

```text
/move-session session-60849b01-e9f4-45fa-abb0-89516b0ba37f PiWeb
```

命令会立即返回“已排队”。必须**完全退出 DSH**（macOS 用 ⌘Q），只刷新页面不够；Host 退出后迁移自动执行，再重新打开 DeepSeek Harness 即生效。

重开后可执行 `/move-session --list` 查看最近结果。worker 日志位于 `~/.dsh/session-moves/worker.log`。

## 限制

- 命令会改写 DSH 本地会话存储。不要在另一个 DSH Host 进程正在使用同一 `~/.dsh` 目录时执行迁移。
- 只迁移当前格式（v4）的会话日志；旧格式会话请先在 DSH 中打开一次以完成格式迁移。
- 只移动对话归属和工作目录记录，不移动旧工作目录里已经生成的文件。
- 待执行任务绑定发起命令的 Host 进程。如果该进程异常退出而 worker 未执行，重开 DSH 后用 `/move-session --cancel <session>` 取消，再重新发起。

## 文件

- `index.js` — 注册全局 `/move-session` 命令、解析参数、展示队列。
- `lib.cjs` — 会话存储迁移、校验、备份与回滚。
- `worker.cjs` — Host 退出后执行迁移的独立 worker。
- `package.json`、`cordis.patch.yml`、`locale/*.json`、`icon.svg` — bundle 清单、补丁、显示元数据和图标。

## 卸载

在 **Plugins** 中禁用或移除 **会话跨工作区移动**。插件不写入会话事件，也不保存每 profile 配置。待执行任务是 `~/.dsh/session-moves/pending/` 下的普通 JSON 文件，可在 DSH 关闭时删除。

## 实战案例

- 2026-12-27：成功把 3 个会话迁到新工作区 `01｜AI原生教育`，右边栏文件索引恢复。
