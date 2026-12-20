# AiLayoutAgent — 本地 Ornith-1.5-35B-A3B 驱动的 PCBA Layout（过程与使用方法）

> 🏁 参赛话题：`#嘉立创EDA AI生态热身赛`

本仓库分享的是 **「使用本地部署的 Ornith-1.5-35B-A3B 大模型，调用既有中间成果，
实现 PCBA Layout」的过程与方法**——即一套可照抄的工作流与命令序列。

> ⚠️ **分享边界**：本仓库只公开「过程与使用方法」。中间成果文档本身
> （soul.md、_lceda_cli、ai_router、docs）及私有工程**不在此仓库**——
> 它们由作者经验积累并经付费 Deepseek V4.1 Flash API 生成，属不分享内容。

---

## 1. 一句话简介

用**本地免费部署的 Ornith-1.5-35B-A3B**（ornith-1.5 35b a3b）大模型读懂嘉立创 EDA `.eprj3` 工程，
调用既有中间成果与 `lceda-pro` CLI，完成「原理图 → 布局 → 布线 → DRC → 制造文件」的
PCBA Layout 闭环。每次微调原理图或挪动器件后即可快速重新 Layout。

## 2. 场景与痛点

- **面向环节**：原理图已画好、元器件已摆放，仅剩布线的阶段；以及改版后的增量重布线。
- **解决的具体问题**：
  1. 每次微调原理图或移动元器件位置后需人工重新 Layout，耗时且易错；
  2. 初级/中级工程师「带薪试错」式重复劳动——以低成本本地模型自动完成并闭环验证。

## 3. 环境准备（使用前提）

| 依赖 | 说明 |
|---|---|
| 嘉立创 EDA Pro + `lceda-pro` CLI | ≥ 4.1.x，半离线模式；CLI 提供 open / invoke / session |
| Agent 宿主 Deepseek Harness (DSH) | 编排调用 CLI 与本地模型 |
| **Ornith-1.5-35B-A3B（ornith-1.5 35b a3b，Q4_K_M 量化）** | 本地部署（GGUF / llama.cpp），主运行形态 |

## 4. PCBA Layout 过程与使用方法

> 通用工作流：8 个阶段，顺序执行；每阶段完成后再进入下一阶段。

| # | 阶段 | 做什么 | 判据 |
|---|---|---|---|
| 1 | 环境与会话 | `lceda-pro doctor` → `open --path <proj>.eprj3 --headless false` | connected:true，拿到 sessionId |
| 2 | 工程骨架 | 建 `.eprj3`（schematic/page/pcb/board） | 工程树只有 1 套板 |
| 3 | 器件选型 | `lib_Device.search` / 锁定立创编号 | 每颗料有有效 C 编号，确认贴片库存 |
| 4 | 原理图 | 放器件 → 取引脚几何 → 连线 → 命名网络 | 网表逐网络引脚数与预期一致；DRC 无 error |
| 5 | PCB 骨架 + 布局 | 板框 → 层数 → `importChanges` → 按坐标摆放 | 出板 0 / 重叠 0 / 接口贴边 |
| 6 | 布线 | 调用既有中间成果的布线器/引擎落板 | 飞线 0（或仅剩铺铜网） |
| 7 | 铺铜 + 缝合孔 | 底层实心 + 顶层网格 → rebuild → GND 缝合孔 | pours==poured；DRC 无间距类 |
| 8 | 验收 + 导出 | DRC → 网表 diff → 重开验证 → 导出 Gerber/BOM/PnP/STEP | DRC passed；产物非空 |

**核心命令（CLI bridge，公开封装在 `src/cli_bridge/lceda.py`）**

```powershell
lceda-pro doctor                                        # 确认端点可用
lceda-pro open --path 'D:/path/<Board>.eprj3' --headless false   # → sessionId
lceda-pro invoke --session <S> --code-file '<step.js>'           # 执行一步（原理图/布局/布线…）
lceda-pro session close --session <S> --destroy                  # 收尾必做
```

**提示词模板（`src/agent/prompts/`）**：把「产品构想 / 改版指令」喂给 Ornith-1.5-35B-A3B，
由模型生成布线方案，再经 CLI bridge 落板。

## 5. 模型接入

| 阶段 | 厂商/模型 | 版本 | 说明 |
|---|---|---|---|
| 前期（功能完善） | Deepseek V4.1 Flash（API，付费） | — | 打磨流程、生成中间成果 |
| **后期（主运行形态）** | **Ornith-1.5-35B-A3B（ornith-1.5 35b a3b，Q4_K_M 量化，资源占用更少）** | — | 调用中间成果实现 Layout |

> 计划接入厂商：Deepseek。按赛事要求提供可复现的运行记录与测试样例。

## 6. 预期交付与验证

- **可运行形态**：「原理图 + 布局 → 布线完成 `.eprj3` / 制造文件」的完整命令行流程。
- **真实成果**：以我方真实交付甲方的 PCBA 为基准，量产 PCBA 完全由本项目生成、无后期人工修改；
  已明确告知甲方 PCB 及嵌入式软件开发全部由 AI 完成。

## 7. 目录结构

```
ai-layout-agent/
├── README.md                  # 本文件：过程与使用方法（含参赛话题）
├── HANDOFF.md                 # 新会话启动手册（公开版交接：基线/纪律/待办）
├── docs/
│   ├── 使用手册.md           # 人怎么用这套工具链（公开版流程/门禁/验收）
│   ├── 目标验收表.md          # 立项 ↔ 验收对照
│   └── 开发记录.md            # Commit/PR 连续日志纪律
├── src/
│   ├── agent/main.py          # CLI 入口：原理图+布局 → 布线 → DRC
│   ├── cli_bridge/lceda.py    # lceda-pro open/invoke/session 封装
│   │   └── steps/             # 公开 JS 步骤（probe / drc_read / netlist_dump）
│   ├── router/                # 自研布线器公开实现（脱敏；build.ps1 + autoroute_entry.js + src/*）
│   ├── models/
│   │   ├── local_model.py     # Ornith-1.5-35B-A3B 本地部署接入（主形态）
│   │   └── api_model.py       # Deepseek V4.1 Flash API（前期打磨）
├── tests/                     # ≥3 个验证案例（见 §8）
└── examples/                  # 脱敏示例工程
```

## 8. 测试案例（≥3，可运行）

| 编号 | 名称 | 位置 | 预期结果 |
|---|---|---|---|
| T1 | 555 呼吸灯板端到端 | `tests/test_01_555呼吸灯板.md` | 从一句提示词生成可下单工程，网表/飞线/DRC 全绿 |
| T2 | Demo 六层板回归 | `tests/test_02_Demo回归.py` | 重跑后与基线逐项一致（319 / **1373**段 / **906**孔 / DRC passed0 / 死桩 0 / 90° 拐角 0） |
| T3 | 增量重布线 | `tests/test_03_增量改版.md` | 挪动器件/改原理图后快速 relayout，DRC 仍 0 |
| T4 | Demo2（PX4F407Mini）回归 | `tests/test_04_Demo2回归.py` | 2 层板自研布线器确定性：**588段 / 154孔 / DRC passed0 / 死桩0**；USB DP/DM avgDist 22.3、真实等长差 0.9 mil |

> 安装步骤、运行命令与每个案例的预期输出见各测试文件及 `docs/目标验收表.md`。

## 9. 参与 / 许可

- 赛事：嘉立创 EDA AI 驱动硬件开发工具生态热身赛（2026-12-03 ~ 2027-02-12）。
- **分享边界**：公开「过程与使用方法」；中间成果文档（soul.md、_lceda_cli、ai_router、docs）
  及私有工程不上传——由作者经验积累并经付费 Deepseek V4.1 Flash API 生成，属不分享内容。
- 知识产权归创作者所有。

---

*最后更新：2026-12-20 · 两板 v1.9b 收口（Demo 1373段/906孔，Demo2 588段/154孔；45° 拐角门禁 + 电源加粗）+ 新渲染图*
