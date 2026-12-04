# CX2 改良说明（基于 @dpskk2/dsh-chatsync 0.21.2）

本仓库是 [dpskk2/dsh-chatsync](https://github.com/dpskk2/dsh-chatsync) 0.21.2 的改良分支，原项目 MIT 许可。
所有改动以 `[CX2-PATCH:xxx]` 标记在源码中，便于升级时定位与重放。

## 一、修复的问题

| # | 问题 | 影响 |
|---|---|---|
| 1 | 同步进程锁只认 PID，死 PID / PID 复用 / 卡死进程会长期占锁 | 打开同步页永久"同步中"，无法发消息 |
| 2 | `git add -A` 遇到残留 `index.lock` 直接失败 | 工作区永久同步失败，需手工删锁 |
| 3 | 会话发送守卫在同步失败后仍拦着旧会话 | "这条会话还不能发送"，无法产生新消息 |
| 4 | 带 `--progress` 的 `git push` 能跑 4 小时不超时 | 同步卡死数十分钟，前端 `Failed to fetch` |
| 5 | `git add -A` 默认 120s 超时 | 大工作区报 "Git 命令超时" |
| 6 | 超过 GitHub 100MB 的文件只能跳过，换机丢失 | 大文件永远同步不过去 |

## 二、改动清单

### A. 进程锁自愈（`lib/engine/run.js`）

`[CX2-PATCH:A]` `[CX2-PATCH:A2]`

- 新增陈旧阈值 `CX2_STALE_MS = 3 分钟`
- 死 PID / PID 复用 / 卡死进程占锁，超过阈值强制回收
- 原逻辑只处理 ESRCH，PID 被复用时会永久误判"仍在同步"

### B. 工作区锁清理（`lib/engine/run.js`）

`[CX2-PATCH:B]` `[CX2-PATCH:B2]`

- 新增 `clearStaleWorkLocks()`，每轮同步前清理 `workspace-repos/*.git/index.lock`
- 只清理超过 2 分钟的锁，避免误删正在进行的 git 操作

### C. git 冲突自愈（`lib/engine/git-runner.js`）

`[CX2-PATCH:C1]` `[CX2-PATCH:C2]` `[CX2-PATCH:C3]`

- `gitSync` 遇到 `index.lock: File exists` 时自动删陈旧锁并重试一次
- 从 `--git-dir=` 参数解析仓库路径，仅删除超过 2 分钟的锁

### D. 会话守卫超时放行（`lib/send-guard.js`）

`[CX2-PATCH:D]` `[CX2-PATCH:WAIT30]`

- 同步未运行时放行旧会话（原本会永久拦截）
- 新增 30 秒最长等待：即使同步仍在进行，超时也放行，避免永久卡死无法发消息
- 保留同步进行中的短暂保护语义

### E. git 操作硬超时（`lib/engine/git-runner.js`）

`[CX2-PATCH:HARD-TIMEOUT]`

- 原上限 `PROGRESS_MAX_MS = 4 小时`，因 `--progress` 持续输出不断重置 stall 计时器
- 改为 `CX2_HARD_TIMEOUT_MS = clamp(timeoutMs × 2, 60s, 8min)`
- 工作区 push（180s）现在最多 6 分钟强制中断

### F. `git add` 超时放宽（`lib/engine/workspace-sync.js`）

`[CX2-PATCH:ADD-TIMEOUT]`

- 两处 `git add -A` 从默认 120s 放宽到 300s
- 大工作区（数万文件）不再报"Git 命令超时"

### G. 超大文件走 GitHub Releases（新增模块 + 接线）

`[CX2-PATCH:LARGE-RELEASE]`

新模块 `lib/large-files-release.js`：

- 超过托管站单文件上限（GitHub 100MB）的文件，改为上传到同一私有仓库的 `chatsync-large` Release
- 清单 `.chatsync-large.json` 记录 `path / size / sha256 / asset`，**随 git 同步**（本身仅数 KB）
- asset 名 = `sha256(路径 + 大小).bin`，规避特殊字符与跨平台路径差异
- 幂等：远端已有同尺寸 asset 直接复用，不重复上传
- Release asset 单文件上限 2GB，超出者仍标记为无法同步
- 上传用硬链接暂存到系统临时目录，不污染工作区、不复制大文件

接线 `lib/engine/workspace-sync.js`：

- 上传：检测到的超大文件先传 Release；**无论成功与否都仍从 git 索引移除**（否则 push 仍会打包大文件卡死）；成功的写入影子仓库 `info/exclude` 防重复纳入；清单一起提交
- 恢复：工作区 fetch/reset/merge 完成后，按清单从 Release 下载缺失文件，重命名回原路径并做 SHA-256 校验

## 三、行为变化

| 项目 | 原版 | 本改良版 |
|---|---|---|
| 超过 100MB 的文件 | 跳过，仅本机保留 | 上传 Release，换机可恢复 |
| 同步卡死 | 可能持续数小时 | 最多 6 分钟自动中断 |
| 无法发消息 | 同步未完成时永久拦截 | 最多等 30 秒 |
| 残留锁 | 需手工清理 | 自动回收（3 分钟阈值） |

## 四、安装

与上游一致，替换 `node_modules/@dpskk2/dsh-chatsync` 目录后重启 DSH。

或本地包方式：

```powershell
dsh plugin --profile desktop add "file:./path/to/this/repo"
```

## 五、已知边界

- Release asset 上限 2GB，单文件超过 2GB 仍无法同步
- 两台电脑 DSH 版本必须一致，否则设置项同步会暂停（会话/附件不受影响）
- 首次同步含大文件的工作区会较慢（上传受带宽限制），之后增量同步正常
