#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地小模型接入（占位骨架）—— 主运行形态。

厂商：Ornith-1.5-35B-A3B（ornith-1.5 35b a3b，Q4_K_M 量化，资源占用更少）
推理后端：llama.cpp / GGUF（见 requirements.txt）

目标：把「读工程 → 出布线方案」的推理成本收敛到本机，不依赖付费 API。
"""


class LocalModel:
    def __init__(self, model_path: str = "models/ornith-1.5-35b-a3b-Q4_K_M.gguf", **kw):
        self.model_path = model_path

    def generate_layout_plan(self, prompt: str) -> dict:
        """占位：返回布线方案（段/过孔/网络类）。提交前替换为真实推理。"""
        print(f"[local_model] 使用 {self.model_path}")
        return {"ok": True, "note": "TODO(立项): 接入 llama.cpp"}
