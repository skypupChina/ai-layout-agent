// ai_00_const.js - 常量 / 规则 / 版本（单位均为 mil）
// 由 build.ps1（或 src/agent/pipeline.py）按文件名顺序拼进单个 invoke 脚本，运行时共享同一作用域。
// 每换一块板需要改写的项：pcbUuid / board / classWidth（编排层会用 CFG 覆盖前三者）。
const AI = {
	version: 'v0.1-m0',
	pcbUuid: '49c6dad971ed56f2',   // Demo 基线板；由 CFG.pcbUuid 覆盖

	// 铜层（按物理顺序）：L1 顶层 → In1..In4 → L6 底层
	copper: [1, 15, 16, 17, 18, 2],
	layerName: { 1: 'L1', 15: 'In1', 16: 'In2', 17: 'In3', 18: 'In4', 2: 'L6' },

	// 板框（mil）——目前用已知尺寸，后续改成从板框图元读取
	board: { w: 3799.212598425197, h: 1948.8188976377953 },

	// 编辑器 DRC 的硬下限（注意：DRC 结果的 clearance/minDistance 字段单位是 10 mil，
	// 这里的常量本身按真实 mil 写；换算见 src/checkers/drc_units.py）
	drc: {
		trackTrack: 4.0157,
		trackPad: 5.9055,
		padPad: 5.9055,
		viaAny: 5.9055,
		edgeTrack: 5.9055,
		edgeHole: 11.811,
		holeHole: 5.9055,
		viaDia: 20,
		viaHole: 12
	},
	// 布线时的设计目标（刻意比 DRC 下限更严，留制造余量；与内置引擎的 engineConfig 对齐）
	target: {
		clearance: 6,       // 线↔线、线↔焊盘
		padClearance: 6,
		edge: 12,           // 铜↔板边
		holeToHole: 12,     // 孔↔孔（含过孔）
		grid: 5             // 栅格 pitch
	},
	// 网络类线宽（mil）
	classWidth: { power: 14, rails: 12, usb: 8, matrix: 10, ctrl: 6, rest: 6 }
};
