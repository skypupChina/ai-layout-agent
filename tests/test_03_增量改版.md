# T3 — 增量重布线（微调后快速 relayout）

> 目标：验证报名信息里的核心价值——「每次微调原理图或移动元器件位置之后，可以快速重新 Layout」，
> 且**保留已锁定的设计约束**。

## 场景

1. 基于 T2 的 Demo 工程；
2. **改动 A（挪器件）**：把某个无源件从 `(700,365)` 移到 `(900,500)` mil，其余不动；
3. **改动 B（改原理图）**：替换一颗去耦电容为更大容值，网表微调；
4. **改动 C（锁约束）**：锁定电源/地线宽与过孔尺寸类规则，重布线时不得改变。

## 运行命令

```powershell
# 挪器件 + 增量重布线（Agent 只处理被影响的网络）
python src/agent/main.py --task "relayout: move R22 to (900,500)" --board-dir ../examples/Demo
lceda-pro invoke --session <S> --code-file src/cli_bridge/autoroute_incremental.js

# DRC 复验 + 导出
lceda-pro invoke --session <S> --code-file src/checkers/drc_verify.js
```

## 预期结果

| 检查 | 预期 |
|---|---|
| 未受影响网络 | **不被重布**（段数增量远小于全量重布） |
| 锁定约束 | power/rails/usb/matrix/ctrl 类线宽与过孔尺寸不变 |
| 飞线 | 0 |
| DRC | `passed`，totalCount = 0 |
| 网表 | 改动 B 的网络按新容值更新；其余网络 0 差异 |

## 验收口径

「增量」的判据：**只重布被影响网络的段数 ≤ 全量重布的某阈值（如 30%）**，
且锁定的规则类文件 `rules_current.json` 关键字段不变。
