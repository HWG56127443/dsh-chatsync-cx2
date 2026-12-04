# ChatSync CX2 改良版

[![基于上游](https://img.shields.io/badge/upstream-dpskk2%2Fdsh-chatsync-blue)](https://github.com/dpskk2/dsh-chatsync)
[![版本](https://img.shields.io/badge/version-0.21.2--cx2-green)]()
[![许可](https://img.shields.io/badge/license-MIT-lightgrey)](./LICENSE)

DSH（DeepSeek Harness）多设备同步插件 [dpskk2/dsh-chatsync](https://github.com/dpskk2/dsh-chatsync) 的改良分支。
修复同步卡死、会话被拦、大文件丢失等实际使用问题，并新增超过 100MB 文件走 GitHub Releases 的传输通道。

## 改良内容速览

| 问题 | 原版行为 | 本版行为 |
|---|---|---|
| 同步卡死 | 可能持续数小时 | 最多 6 分钟自动中断 |
| 无法发消息 | 同步未完成时永久拦截 | 最多等 30 秒 |
| 残留锁 | 需手工清理 | 3 分钟阈值自动回收 |
| 超过 100MB 的文件 | 跳过，换机丢失 | 上传 Release，换机自动恢复 |
| `git add` 超时 | 120s，大项目报错 | 300s |

完整改动清单见 **[CX2-MODIFICATIONS.md](./CX2-MODIFICATIONS.md)**。

## 安装

替换已安装的插件目录：

```powershell
# 备份原版
Move-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync" `
          "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync.bak" -Force

# 克隆本仓库到位
git clone https://github.com/HWG56127443/dsh-chatsync-cx2 `
          "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync"
```

重启 DSH 生效。

## 上游更新后如何同步

本仓库用 `patches/apply-all.mjs` 把改良以"补丁套件"形式维护，**上游发新版本时可以自动重打**：

```powershell
# 1. 先更新上游插件（npm / 插件市场）
# 2. 在本仓库目录执行
.\sync-upstream.ps1
```

脚本会：备份当前源码 → 从已安装插件复制新源码 → 重新应用全部 CX2 补丁 → 语法校验 → 提交（不自动 push）。

也可手动：

```bash
node patches/apply-all.mjs "C:\Users\你的用户名\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync"
```

补丁是**幂等**的：已应用的会跳过，可反复运行。

## 大文件通道说明

超过托管站单文件上限（GitHub 100MB）的文件会：

1. 上传到同一私有仓库的 `chatsync-large` Release
2. 清单 `.chatsync-large.json` 随 git 同步（仅数 KB）
3. 换设备后按清单自动下载恢复，SHA-256 校验

约束：Release asset 单文件上限 2GB；需要 `gh` CLI 已登录且有仓库写权限。

首次同步含大文件的工作区会较慢（受上传带宽限制），之后增量正常。

## 目录结构

```
lib/                      插件源码（已含全部改良）
├── large-files-release.js    新增：Release 大文件传输
├── engine/workspace-sync.js  改动：上传/恢复接线、add 超时
├── engine/run.js             改动：进程锁自愈、工作区锁清理
├── engine/git-runner.js      改动：git 冲突自愈、硬超时
└── send-guard.js             改动：会话守卫超时放行
patches/apply-all.mjs     补丁套件（幂等，可重放）
sync-upstream.ps1         上游更新同步脚本
CX2-MODIFICATIONS.md      详细改动记录
```

## 许可

沿用上游 MIT 许可，见 [LICENSE](./LICENSE)。原始版权归 [dpskk2](https://github.com/dpskk2) 所有。
本分支的改动同样以 MIT 发布。

## 免责

本仓库为个人使用场景的改良分支，非上游官方发布。使用前请自行备份插件目录与同步数据。
