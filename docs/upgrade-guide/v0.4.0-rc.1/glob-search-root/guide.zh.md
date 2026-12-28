---
kind: upgrade-guide
description: "含斜杠的 glob 模式现在从指定的搜索目录开始匹配。"
---

# 从搜索目录匹配 glob 模式

[English](guide.md) | 中文

## 变更

当 `glob` 同时收到 `path` 和含斜杠的模式时，它会从指定目录开始匹配。在模式中重复目录名的调用可能返回空结果。结果路径仍以会话工作目录为起点。

## 迁移

1. 要查找 `src/nested/example.ts`，将 `{"path":"src","pattern":"src/nested/*.ts"}` 改为 `{"path":"src","pattern":"nested/*.ts"}`。
2. 在 `path` 中传入目录。在 Windows 上搜索其他驱动器中的目录时，请使用绝对路径。若会话位于其他驱动器，`D:src` 这样的驱动器相对路径会导致调用失败。
3. 确认搜索能找到示例文件且排除 `src/nested/deeper/example.ts`。后续文件操作使用返回的路径。
