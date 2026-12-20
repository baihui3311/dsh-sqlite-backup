# dsh-sqlite-backup 插件介绍 | Plugin Introduction

## 中文

大家好，我提交一个个人开发的 DeepSeek Harness 插件：dsh-sqlite-backup。

这是一个本机 SQLite 数据库备份插件，自动扫描本机全部固定磁盘找出所有 SQLite 数据库文件（识别 WAL 伴生文件，加密库/损坏文件自动标记排除），勾选后即可对指定文件夹建立定时备份。备份采用 SQLite Online Backup API 保证使用中数据库的一致性快照，不直接复制文件；每次备份后自动做完整性校验（integrity check + sha256），支持 gzip 压缩与按份数保留策略；恢复采用两段式流程（先看计划再确认，覆盖前自动留底）。插件同时提供 Web 面板（左侧菜单进入：扫描 / 新建任务 / 任务与历史 / 恢复 / 设置）和会话内 /backup 命令族两种使用方式，共暴露 20 个 MCP 工具。

主要特点：
1. 纯 Node 实现（内置 node:sqlite 驱动），零原生依赖，无需安装 Python 或其他运行时；
2. 数据保存在本机，备份产物只落用户指定目录，不上传任何数据；
3. 使用中的数据库也能安全备份（Online Backup API 一致性快照），恢复前强制校验与留底；
4. 定时备份由 DSH 宿主调度驱动，配合左侧面板与会话命令双入口；
5. 提供 DSH 插件标准安装方式（dsh plugin add）与完整使用说明。

本项目为个人开发、个人维护，不是 DeepSeek 或其他公司的官方产品，与相关公司不存在隶属或授权关系。

## English

Hi everyone, I'd like to submit a personally developed DeepSeek Harness plugin: dsh-sqlite-backup.

It is a local SQLite database backup plugin that automatically scans all fixed disks on your machine to discover every SQLite database file (detecting WAL companion files, and marking encrypted or corrupted databases as excluded). After scanning, you can select databases and schedule recurring backups to a folder of your choice. Backups use the SQLite Online Backup API to guarantee consistent snapshots of in-use databases — no direct file copying — and every backup is verified automatically (integrity check + sha256), with optional gzip compression and count-based retention. Restore is a two-step flow: review the plan first, then confirm, with an automatic safety copy before any overwrite. The plugin offers both a Web panel (from the left sidebar: Scan / New Task / Tasks & History / Restore / Settings) and an in-session /backup command family, exposing 20 MCP tools in total.

Key features:
1. Pure Node implementation (built-in node:sqlite driver) — zero native dependencies, no Python or other runtimes required;
2. All data stays on your machine; backup artifacts go only to the folder you specify — nothing is uploaded;
3. Safely backs up databases that are actively in use (Online Backup API consistent snapshots), with mandatory verification and safety copies before restore;
4. Scheduled backups are driven by the DSH host scheduler, with dual entry points: the sidebar panel and in-session commands;
5. Standard DSH plugin installation (dsh plugin add) with full documentation.

This project is personally developed and maintained. It is not an official product of DeepSeek or any other company, and has no affiliation with or endorsement from any related company.
