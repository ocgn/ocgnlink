---
title: Git 高频命令与紧急回滚速查
category: 工具使用
tags: [Git, CLI, 效率]
date: 2026-12-26
updated: 2026-12-29
summary: 整理日常开发高频使用的 Git 操作：暂存拆分、整理提交历史、精准回滚以及误删分支/提交后的 reflog 找回方案。
---

# Git 高频命令与紧急回滚速查

平时 90% 的场景只需要 `status / add / commit / push`，真正容易出错的往往是**撤销改动、变基整理和紧急回滚**。这份速查只保留高频且不易记混的写法。

## 1. 常用工作流与历史查看

```bash
# 紧凑查看分支图与最近 15 条提交
git log --oneline --graph --decorate -n 15

# 只看某次提交改动了哪些文件及增删行数
git show --stat <commit-hash>

# 搜索历史提交信息或代码变更里包含某关键字的记录
git log --grep="关键词" --oneline
git log -S "要查的函数名" --oneline
```

## 2. 撤销与回滚（按影响范围区分）

| 场景 | 推荐命令 | 是否改写历史 |
| --- | --- | --- |
| 放弃工作区单个文件修改 | `git restore <file>` | 否 |
| 取消暂存（保留工作区改动） | `git restore --staged <file>` | 否 |
| 修正刚提交的 message 或漏交文件 | `git commit --amend` | 是（仅限未推送） |
| 安全撤销已推送的某次提交 | `git revert <commit-hash>` | 否（推荐） |
| 回退本地最近 1 次提交并保留改动 | `git reset --soft HEAD~1` | 是（仅限本地） |

> [!CAUTION]
> 已经推送到多人协作分支的提交，优先用 `git revert` 生成一条反向提交，不要直接对共享分支执行 `git push --force`。

## 3. 暂存现场与只挑单条提交

```bash
# 带备注暂存当前未提交改动（包含未跟踪新文件）
git stash push -u -m "wip: 临时切换修复线上问题"

# 查看暂存列表并恢复指定一条
git stash list
git stash pop stash@{0}

# 把其他分支上的单个修复提交精准拣选到当前分支
git cherry-pick <commit-hash>
```

## 4. 误操作救命稻草：reflog

只要提交曾经进入过本地对象库，即使 `reset --hard` 或误删了分支，通常都能在 30 天内通过 `reflog` 找回：

```bash
# 查看 HEAD 历史移动记录
git reflog -n 20

# 从误操作前的节点重建恢复分支
git checkout -b rescue-branch HEAD@{3}
```
