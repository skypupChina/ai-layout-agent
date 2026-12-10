#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""API 模型接入（占位骨架）—— 前期打磨阶段。

厂商：Deepseek V4.1 Flash（API，付费）
客户端：openai 兼容接口。按赛事要求记录可复现运行记录 + 测试样例。
"""

import os

from openai import OpenAI


class ApiModel:
    def __init__(self, base_url: str | None = None, api_key: str | None = None):
        self.client = OpenAI(
            base_url=base_url or os.getenv("DS_BASE_URL"),
            api_key=api_key or os.getenv("DEEPSEEK_API_KEY"),
        )

    def generate_layout_plan(self, prompt: str) -> dict:
        """占位：返回布线方案。提交前替换为真实调用，并保存运行记录供评委复现。"""
        print("[api_model] Deepseek V4.1 Flash（TODO(立项): 接入真实调用，保存可复现运行记录）")
        return {"ok": True, "note": "record: tests/<case>.md + 运行输出"}
