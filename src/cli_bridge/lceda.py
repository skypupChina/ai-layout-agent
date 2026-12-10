#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""嘉立创 EDA CLI 桥接（占位骨架）。

真实命令：
    lceda-pro open --path <proj>.eprj3 --headless false     → sessionId
    lceda-pro invoke --session <S> --code-file <step.js>
    lceda-pro session close --session <S> --destroy

四道屏障（不可混用）：
    SCH_SourceDocument.waitForPersistReady / SCH_Document.waitForAllDocsConsistent /
    DMT_Project.waitForReady / DMT_EditorControl.waitForDocumentReady
"""

import subprocess


def open_project(path: str):
    print(f"[cli_bridge] lceda-pro open --path {path}")
    # TODO(立项): 执行并解析 sessionId；PowerShell 需 | Out-String 捕获 stdout
    return "<session-id>"


def invoke(session_id: str, code_file: str, timeout_ms: int = 600000):
    print(f"[cli_bridge] lceda-pro invoke --session {session_id} --code-file {code_file}")
    # TODO(立项): subprocess.run(...)，运行记录落盘到 tests/ 下供评委复现
