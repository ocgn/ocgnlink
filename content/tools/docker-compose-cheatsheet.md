---
title: Docker 与 Docker Compose 排障命令速查
category: 工具使用
tags: [Docker, 运维, CLI]
date: 2026-12-22
updated: 2026-12-24
summary: 汇总容器状态排查、日志实时追踪、网络连通性诊断以及磁盘空间清理的常用命令组合。
---

# Docker 与 Docker Compose 排障命令速查

定位容器问题一般按 **看状态 → 看日志 → 进容器查网络/配置 → 查资源占用** 四步走，以下为最常用的命令组合。

## 1. 服务启停与日志排查

```bash
# 后台启动并在配置变更时重建容器
docker compose up -d --build

# 实时追踪指定服务最近 200 行日志（带时间戳）
docker compose logs -f -t --tail=200 <service>

# 查看所有容器状态、端口映射与健康检查结果
docker compose ps -a
```

## 2. 进容器排障与文件拷贝

```bash
# 进入运行中容器（优先 bash，精简镜像退回 sh）
docker exec -it <container> bash || docker exec -it <container> sh

# 查看容器实际生效的环境变量与挂载卷
docker inspect --format '{{json .Config.Env}}' <container>
docker inspect --format '{{json .Mounts}}' <container>

# 从容器拷出日志或配置文件到宿主机
docker cp <container>:/app/logs/error.log ./error.log
```

## 3. 资源占用与磁盘清理

当宿主机磁盘告警时，先用 `system df` 确认是镜像、构建缓存还是容器日志占满空间：

```bash
# 查看镜像、容器、数据卷与构建缓存占用分布
docker system df

# 查看实时 CPU / 内存 / 网络 IO 占用
docker stats --no-stream

# 清理悬空镜像与未使用的构建缓存（不删除正在使用的卷）
docker image prune -f
docker builder prune --keep-storage=5GB -f
```

> [!TIP]
> 生产环境建议在 `daemon.json` 或 Compose `logging` 配置里统一限制 `max-size` 与 `max-file`，避免单个容器 `json-file` 日志无限膨胀把磁盘写爆。
