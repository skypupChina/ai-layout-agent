# src/router — 布线引擎（自研布线器）

本目录是**自研布线引擎的公开实现**（脱敏后迁入仓库，同步至 v1.9b）。

## 组成

| 文件 | 作用 |
|---|---|
| `src/ai_00_const.js` | 常量 / 规则 / 板级 profile（demo 6 层、demo2 2 层） |
| `src/ai_01_model.js` | 板模型（器件位姿/焊盘几何/网表映射/现有铜箔）+ 放置门禁 |
| `src/ai_02_check.js` | 几何间距检查（离线「自己的尺子」） |
| `src/ai_03_grid.js` | 栅格与掩码（含真实板框多边形距离场） |
| `src/ai_04_astar.js` | A* 搜索（只允许 0°/±45° 转向） |
| `src/ai_05_route.js` | 路由：A*/fanout/锚点桩/成对/时钟/rip-up/修复/倒角/加粗/几何门禁 |
| `src/ai_06_emit.js` | 落板：清线 → 写线/过孔 → 关开文档重建连接图 |
| `autoroute_entry.js` | 入口：多顺序变体取优 → 自检 → 几何门禁 → 落板 → 编辑器回读 |
| `build.ps1` | 把 `src/*.js` + 入口拼成单个 invoke 脚本（注入 profile） |

## 构建

```powershell
# 默认 demo2，输出 src\cli_bridge\steps\_built_autoroute.js
powershell -File src\router\build.ps1
# 选 profile / 自定义输出名
powershell -File src\router\build.ps1 -Profile demo -Out my_route
```

`build.ps1` 会在最前面注入 `const AI_PROFILE_OVERRIDE = '<Profile>';`，
由 `ai_00_const.js` 选择对应 profile 的板框/层/线宽/门禁参数。

## 能力要点（v1.9b）

- **网络类线宽**：`classWidth` 布线宽度；电源类 `widenWidth` 布线后按净空逐段加粗；
  `tapWidth` 为小焊盘口细颈（粗干线 + 小焊盘细颈）。
- **45° 约束**：A* 只允许 0°/±45° 转向；`chamferCorners` 兜底；几何门禁 `corner-90 = 0`。
- **差分对**：pair-aware 成对布（距离场/同层率/孔数门禁）、真实长度等长蛇形（45° 倒角）。
- **时钟网**：`clockRoute`（禁过孔/锁层/环路限长）。
- **GND 按普通网布线**（铺铜只作补充）。
- **落板门禁**：失败 pin / 自检违规 / 几何门禁（成对度、时钟、拐角）任一不过不写板。
- **多顺序取优**：多个布线顺序各跑一遍，取自检最好的一版落板。

## 使用说明

- 每块板需要改写的参数集中在该板 profile 内（`pcbUuid`、`board`、`drc`、`target`、
  `classWidth`、`widenWidth`、`tapWidth`、`pairs`、`clocks`、`gate` 等）；
  换板子时新增一个 profile，并在 `build.ps1` 的 `-Profile` 中选择。
- 入口脚本内部的编辑器/驱动调用同 `src/cli_bridge/steps/` 的公开步骤；
  证据与指标见 `examples/`、`tests/`。
- 本目录只含可在公开仓库内复现的代码，不含内部经验文档与私有工程文件。
