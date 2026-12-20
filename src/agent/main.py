#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
AiLayoutAgent — CLI 入口（占位骨架，提交前替换为真实实现）

职责：把「原理图 + 布局」交给模型 → 生成布线方案 → 调用 lceda-pro CLI 落板。
宿主：Deepseek Harness (DSH)。

用法：
    python src/agent/main.py --task "锂电池供电的555呼吸灯板，Type-C充电" \
        --board-dir examples/555呼吸灯板 [--model local|api]
"""

import argparse
from pathlib import Path


def main():
    ap = argparse.ArgumentParser(description="AI Layout Agent")
    ap.add_argument("--task", required=True, help="产品构想 / 改版指令（一句话）")
    ap.add_argument("--board-dir", default="examples/555呼吸灯板")
    ap.add_argument("--model", choices=["local", "api"], default="local",
                    help="local=Ornith-1.5-35B-A3B（ornith-1.5 35b a3b，Q4_K_M 量化）；api=Deepseek V4.1 Flash")
    args = ap.parse_args()

    board_dir = Path(args.board_dir)
    print(f"[agent] task={args.task}")
    print(f"[agent] model={args.model} (board_dir={board_dir})")

    # 占位：此处应
    #  1) 读取 .eprj3 / 原理图 + 布局（见 src/cli_bridge/）
    #  2) 用模型生成布线方案（src/models/{local,api}_model.py）
    #  3) 调用 lceda-pro invoke 落板 → DRC → 导出
    # TODO(立项): 接入真实 pipeline，并让 T1/T2/T3 全部通过。
    print("[agent] 占位实现：请接入 src/agent/pipeline.py")


if __name__ == "__main__":
    main()
