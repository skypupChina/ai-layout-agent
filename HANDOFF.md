# HANDOFF.md — 新会话启动手册（公开版）

> **用途**：新开对话时，先读本文件（配合 `README.md` 与 `docs/目标验收表.md`），
> 读完即可继续工作。本文件是**公开版**：只含可分享的「过程与方法」；
> 私有工作区的详细交接（板级坐标、备份目录、会话状态、内部脚本）**不上传本仓库**。

---

## 1. 项目一句话

用本地部署的 **Ornith-1.5-35B-A3B（ornith-1.5 35b a3b，Q4_K_M 量化）** 驱动嘉立创 EDA 专业版 `lceda-pro` CLI，
完成「原理图 + 布局 → 布线 → 铺铜 + 缝合孔 → DRC → 制造文件」的 PCBA Layout 闭环；
本仓库公开**脱敏后的编排 / CLI 桥接 / 自研布线器 / 测试用例与渲染图**。

## 2. 读完后的第一件事

1. 按 `README.md` §8 跑一遍 T1–T4，确认当前状态（含已知缺口，见 §6）。
2. 若要改布线器：先读 `src/router/README.md`，再动 `src/router/src/ai_0*.js`。
3. 若要发版本：按 §5 的上传纪律，先跑泄漏审计再 push。

## 3. 当前基线（两块真实板，2026-12-20 v1.9b 收口）

| 板子 | 层数/尺寸 | 器件 | 走线段 | 过孔 | 铺铜 | 飞线 / DRC |
|---|---|---|---|---|---|---|
| Demo（32×8 LED 徽章） | 6 层 96.5×49.5 mm | 319 | **1373** | **906**（529 布线 + 377 缝合） | L6 实心 + L1 45° 网格，双面去孤岛 | 0 / passed 0，死桩 0，90° 拐角 0 |
| Demo2（PX4F407Mini 飞控） | 2 层 33.78×24.13 mm | 82 | **588** | **154**（134 + 20 缝合） | L2 实心 + L1 45° 网格 | 0 / passed 0，死桩 0，90° 拐角 0 |

补充（公开口径）：
- Demo：USB_DP/DM 平均间距 **22.6 mil**、同层率 **0.985**、真实等长 2352.3 : 2352.3（差 0.0，限 10）；网表 PCB 侧 89 网 / 738 pin。
- Demo2：USB DP/DM avgDist **22.3 mil**、同层率 **0.969**；真实等长 455.4 : 456.3（差 0.9，限 10）；网表 63 网 / 203 pin。
- 本轮新增能力：**走线只允许 0°/±45°**（90° 拐角门禁为 0）、**电源干线加粗 + 小焊盘细颈**、**长度门禁进终验**（pairLenOk）。
- 渲染图见 `examples/Demo/`、`examples/Demo2/`。

## 4. 仓库结构与分享边界

```
ai-layout-agent/
├── HANDOFF.md            # 本文件：新会话启动手册（公开版）
├── README.md             # 主指南：过程与方法、分享边界
├── docs/
│   ├── 目标验收表.md      # 立项 ↔ 验收对照（含两板基线）
│   └── 开发记录.md        # Commit 纪律 + 里程碑记录
├── src/
│   ├── agent/            # CLI 入口（pipeline 编排，待补全）
│   ├── cli_bridge/       # lceda-pro 封装 + 公开 JS 步骤（steps/）
│   ├── router/           # 自研布线器脱敏实现（ai_00..06 + build.ps1 + entry）
│   ├── checkers/         # 网表 diff / 布局审计 / DRC 口径（待补全）
│   └── models/           # 本地 Ornith-1.5-35B-A3B / API 接入
├── tests/                # T1–T4 验证案例
└── examples/             # 脱敏示例（Demo / Demo2 渲染图与指标）
```

**分享边界（硬性）**：本仓库只放「过程与方法」与脱敏后的实现。
私有工作区的手册、内部脚本、布线器原始工程与真实 `.eprj3` 一律不上传；
`.gitignore` 已排除 `*.eprj3`、`pcb/`、`sch/`、`exports*/` 等。

## 5. 上传与提交纪律

**每轮更新时**（复制 → 改文档 → 泄漏审计 → 提交 → 校验）：

```powershell
# 1) 只复制脱敏后的公开物：渲染图 → examples/<板>/；源码 → src/；案例 → tests/
# 2) 同步文档：examples/<板>/README 指标表、docs/目标验收表.md、tests/ 预期、docs/开发记录.md
# 3) 审计 + 提交
cd ai-layout-agent
git add -A
git status --short
#    不得出现：私有目录、*.eprj3、exports*/、真实工程文件
git ls-tree -r --name-only origin/main | Select-String '私有目录名|\.eprj3$|exports\d?/?$'
git commit -m "feat: <板> <指标变化>（中文 + 关键数字）"
git push origin main
# 4) 校验：GitHub API 查 HEAD、contents 查 blob size；git ls-tree -r origin/main 复核清单
```

> PowerShell 里 `git push` 成功时也可能因 stderr 进度输出显示 `[exit code: 1]`，
> 以 `main -> main` 与 `git ls-remote origin main` 为准。

Commit 模板：

```text
<类型>(<模块>): <一句话改动>

- 改动点：...
- 指标变化：飞线 N→N / DRC N→0 / 段数 ...
- 证据：tests/<case>.md、运行输出
```

## 6. 待办（按优先级）

1. **让 T1–T3 真正可运行**（评审硬要求）：补 `src/checkers/`（Protel2 网表 diff、
   布局 bbox 审计、DRC 单位换算 10 mil→mil）与 `src/agent/pipeline.py` 编排接线
   （open → probe → netlist → route → pour → drc → export，支持 dry-run）；
   把 `tests/test_02/04` 从「返回期望值」改成「读实际指标」。
2. **演示视频脚本 + 提交材料清单**（`docs/` 下）。
3. T3 增量改版跑通：挪器件 / 改网表后只重布受影响网络（`skip` 过滤），锁定约束不变。
4. 保持 commit 连续：每完成一个里程碑按模板提交并更新 `docs/开发记录.md`。

## 7. 环境速查

| 项 | 说明 |
|---|---|
| 编辑器 | 嘉立创 EDA 专业版 ≥ 4.1.70（CLI 内置），半离线模式 |
| 开会话 | `lceda-pro open --path '<工程>.eprj3' --headless false` → sessionId |
| 跑一步 | `lceda-pro invoke --session <S> --code-file <步骤.js> --timeout 600000` |
| 收尾 | `lceda-pro session close --session <S> --destroy`（CLI 开的会话必须关） |
| 查 API | `lceda-pro doc api --search <kw>` / `--class-name <C>` |
| 单位 | 原理图 10 mil；PCB mil；DRC 结果 `clearance/minDistance` 单位是 **10 mil** |

## 8. 铁律（违反必返工）

1. **判据优先于观感**：飞线数、DRC 计数、`pours == poured`、网表逐引脚 diff、重开后数字不变。
2. **写盘的证据是「关掉再打开」**：内存对象数不算落盘；批量建图元后必须 close→open 再读。
3. **铺铜是收尾动作**：动铜/器件/网表/规则前先删两面铺铜，改完重铺。
4. **GND 按普通网布线**（铺铜只作补充）：布完就应飞线 0，不接受「仅 GND 飞线」。
5. **交付只用自研布线器**；编辑器内置自动布线只作对照。
6. **别单条 delete 走线**（会删合并链）；整网重建用 `clearRouting` / 整网删除。
7. **长任务分步查**：先 30–60 s 短查进度文件与板子 mtime，再按 60 秒递增。
8. **器件摆放先给建议、等确认**；动完重跑放置门禁与布线。
9. 路径纯英文、短、无空格、正斜杠；写盘失败先 `createDirectoryInFileSystem` 再重试。
10. 每轮结束更新指标表与 `docs/开发记录.md`——不记录就没有「同一把尺子」。

---

*最后更新：2026-12-20 · 两板 v1.9b 收口（Demo 1373/906、Demo2 588/154；45° 约束 + 电源加粗 + 长度门禁）*
