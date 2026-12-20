// ai_00_const.js - 常量 / 规则 / 版本（单位均为 mil）
// 由 build.ps1 按文件名顺序拼进单个 invoke 脚本，运行时共享同一作用域。
// v0.4：板级 profile 化。build.ps1 会注入 `const AI_PROFILE_OVERRIDE = 'demo' | 'demo2';`
//       未注入时默认 demo2（保持旧构建行为）。

const AI_PROFILES = {
	// ---------- Demo：6 层 LED 徽章 96.5 × 49.5 mm ----------
	demo: {
		pcbUuid: '49c6dad971ed56f2',
		exportDir: '',   // 导出目录（按本机工程路径填写）
		exportPrefix: 'Demo',
		copper: [1, 15, 16, 17, 18, 2],
		layerName: { 1: 'L1', 15: 'In1', 16: 'In2', 17: 'In3', 18: 'In4', 2: 'L6' },
		// 板框实测（layer 11 折线）：x∈[0,3799.2126]、y∈[0,1948.8189]，原点就是左下角
		board: { w: 3799.212598425197, h: 1948.8188976377953, x0: 0, y0: 0 },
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
		target: { clearance: 6, padClearance: 6, edge: 12, holeToHole: 12, grid: 5, margin: 1 },
		// v1.5（2026-12-14 用户裁定）：**非电源类一律 6 mil**作为默认 —— usb 8→6、matrix 10→6；
		// power/rails 保持宽线（载流/回流）。依据：这块板 6 mil 就能满足 4/5.9 mil 规则，
		// 数据线细一点换更好的可布性与成对度；矩阵线原来是 10 mil（考虑 LED 电流），改 6 后
		// 单列 8 颗灯满载（约 80 mA）的余量要靠铺铜/缝合孔分担，交付前按实际电流复核。
		classWidth: { clock: 6, power: 14, rails: 12, usb: 6, matrix: 6, ctrl: 6, rest: 6 },
		// v1.7（2026-12-19）：45° 约束——A* 只允许 0°/±45° 转向（90° 扭角禁止），
		// 拐角统计门禁（geometryGate.corner-90）兜底；等长蛇形也做 45° 倒角。
		angle45: true,
		// v1.7：电源线加粗目标（路由仍按 classWidth 的 14/12 布，布线后按净空逐段抬到 16/14；
		// 窄处自动保原宽 = neck-down）。见 AI.R.widenRoutes。
		widenWidth: { power: 16, rails: 14 },
		// v1.8：小焊盘口的细颈（trunk/tap，2026-12-20 用户裁定：不必全统一加粗）。
		// 干线 16/14；连接小焊盘（短边 < tapPadMax=20 mil）的前 tapLen=25 mil 用这个宽度（≤ classWidth、≤ 焊盘短边）。
		tapWidth: { power: 10, rails: 10 },
		// v1.7：NPTH 定位孔（USB-C 的 2 个 0.6mm 非金属化定位孔）——它们不是焊盘，
		// lib_Footprint.getGeometry / pcb_PrimitivePad 都拿不到，只能从钻孔文件实测录入。
		// 编辑器 DRC 把 NPTH 孔当 "Slot Region" 判（Track|Slot Region 要 5.9055 mil）；
		// Demo 实测 GND 走线穿过了这两个孔 → 3 条 copperThickness1oz 违规。
		// 坐标 = 模型坐标（= 编辑器坐标，板框原点 0,0），半径 = 0.6mm 孔半径 11.811 mil。
		npthHoles: [
			{ x: 125.83, y: 252.46, r: 11.811 },
			{ x: 354.17, y: 252.46, r: 11.811 }
		],
		// G1.5 晶振放置门禁（只读，布线前跑）：6 层板器件宽松，MCU 距离允许 400 mil
		clockPlacement: { mcuMaxDist: 400, capMaxDist: 150, requireSameLayer: true },
		// pair-aware + 晶振禁孔（仅作门禁与布线参数，不改原理图）
		pairs: [['USB_DP', 'USB_DM'], ['USB_DP_C', 'USB_DM_C']],
		clocks: ['OSC_IN', 'OSC_OUT'],
		clockRoute: { viaCost: Infinity, layer: 1, maxLen: 400, keepStubs: true, stubRadius: 12, stubCost: 6 },
		// G3+/落板门禁：差分对成对度与时钟约束
		// pairMaxVias=2：6 层板 + USB 插座在 L1、MCU 在中部，成对线跨层往返的物理下限就是 2 孔/网
		// （内置黑盒在这块板的 USB 也是 2 孔/网）；压到 1 只会把线挤在拥堵的 L1、把别的网封死。
		// pairSoft=USB_DP_C/DM_C：连接器侧的次级对只判平均间距；同层率/孔数只记录不判
		// （它从 L1 连接器出发必然跨层，实测同层率 0.637——拿硬门禁逼它只会换来更差的整板）。
		gate: { pairMaxDist: 30, pairSameLayer: 0.9, pairMaxVias: 2, clockMaxVias: 0, pairSoft: ['USB_DP_C/USB_DM_C'], cornerMax90: 0, pairLenTol: 10 },
		// pair-aware 参数：吸引场 cap/dmax 必须远大于门限，否则 B 一旦跑出 dmax 就失去牵引
		// （实测 cap=40/dmax=30 时 B 停在 62.7 mil：出了 dmax 代价就是常数，没有梯度了）
		// layer=null：不硬锁层（实测本板 USB 必须跨层一次，硬锁 L1 会 A-no-segs）；层由 preferLayer 软引导
		// near 保持 0.35：试过 0.5（加大贴线力度）→ avgDist 反而 37.8→39.8、失败 pin 1→6（把 B 挤进别人的桩）
		// layerCost 保持默认 200：试过 30 → B 直接换层跑，同层率 0.95→0.386（换层比贴远更伤成对度）
		// 【v1.0 更正】不要再改 layerCost 了：之前「layerCost 30 可布性好、200 成对好」的跷跷板，
		// 其实是 A* 起点 from 未置 -1 造成的假铜在污染栅格（每个网多一条 (0,0)→焊盘 的假线）。
		// 那个 bug 修掉之后，同一份可见模式实测失败 pin 54 → 11、成对布不再回退（degraded:false），
		// 所以这里恢复默认成对参数，让 B 老实贴着 A 走。
		// v1.0：假铜 bug 修掉后成对布不再回退（degraded:false），这里把「贴线力度」提上去，
		// 目标是把 avgDist 从 36.8 压到 ≤30、同层率从 0.843 抬到 ≥0.9；
		// dmax 100→70：cap 150 下 dmax 太大时 30–100 mil 区间梯度太缓，B 会停在 35–40 不回头。
		// v1.3：near 0.35 → 0.5。旧结论「near 0.5 更差（37.8→39.8）」是旧摆放 + 假铜 bug 时期测的，
		// 重测（新摆放 + 入场走廊提示）：B 的中段已经从 p50 21.2 贴住，剩下的是末端绕行，靠加大贴线力压下去。
		pairRoute: { cap: 150, dmax: 100, near: 0.5, viaCost: 400, layer: null, preferLayer: 1, layerBias: 3 },
		// 次级对（连接器侧 *_C）：赶到内层 In2(16) 去，把 L1 走廊让给主对。
		// 实测主对和它挤同一走廊时：主对 avgDist 72 / p50 56（长度已经对齐 7.3 mil），C 对自己 21 mil。
		pairRouteC: { cap: 150, dmax: 100, near: 0.35, viaCost: 150, layer: null, preferLayer: 16, layerBias: 6 },
		// 差分对入场走廊提示（v1.3，只封「锚线 A」= USB_DP，不影响 B 也不影响别的网）：
		// 主对的两个 MCU 焊盘在 U3 底排（U3.32/33，y=742，11×59 竖盘）。从左边进场的唯一窗口是
		// 「U3 左列焊盘下沿 y=689 ↔ 底排焊盘上沿 y=712」= 23 mil，扣两次 6 mil 间距只剩 ~11 mil，
		// 只够一根 8 mil 线。实测 A(DP) 从这里挤进去（(2880,710)→(2890,700)→(2960,715)），
		// B 挤不进 → 上到 y=440 绕 390 mil → avgDist 42.8 / p90 113（其余段 p50 只有 21.2）。
		// 只封 A：A 改走 U3 下方（y>777）再向上进焊盘；B 不受影响，跟着距离场贴上去。
		// （试过两条一起封 → B 的入场也被封死，反而逃到 L17/L18：avgDist 76.6、同层率 0.127。）
		pairEntryKeepout: [
			{ x: 2890, y: 705, r: 30, only: ['USB_DP'], why: 'u3-bottom-left-window' },
			// 第二条：只封 B(DM) 的「从上往下扎进 U3.32」那一条带（底排焊盘上沿 y=712 之上 45 mil）。
			// 第一条把 A 赶到 U3 下方（y=840）之后，B 仍从上面 (2975,680)→(2980,715) 进焊盘，
			// 末端一个 y=840、一个 y=680（相距 160）→ avgDist 卡在 31.6–31.8（限 30）。
			// 用小圆封不住（B 从圆的上下两侧绕过，实测 31.8 不变），必须封整条带（矩形）。
			{ x0: 2945, y0: 660, x1: 3006, y1: 712, only: ['USB_DM'], why: 'u3-pin32-above-approach' }
		],
	},

	// ---------- Demo2：2 层 PX4F407Mini 1330 × 950 mil ----------
	demo2: {
		pcbUuid: '11fc350f78ae63c1',
		exportDir: '',   // 导出目录（按本机工程路径填写）
		exportPrefix: 'Demo2',
		copper: [1, 2],
		layerName: { 1: 'Top', 2: 'Bottom' },
		// 板框实测 bbox：x∈[440,1770]、y∈[-1380,-430]（左端两条斜切角，右端 R40 圆角）。
		// (x0,y0) = 板框最小角；buildModel 把全部坐标平移到以它为原点，emit 时再平移回去。
		board: {
			w: 1330, h: 950, x0: 440, y0: -1380,
			outline: [
				[440, -1208.5013], [460, -1240], [659.6394, -1370], [699.6823, -1380],
				[1730, -1380], [1770, -1340], [1770, -470], [1730, -430],
				[699.6394, -430], [640, -450], [460, -570], [440, -599.976]
			]
		},
		drc: {
			trackTrack: 4.0157,
			trackPad: 5.9843,
			padPad: 5.9843,
			viaAny: 5.9843,
			edgeTrack: 11.811,
			edgeHole: 11.811,
			holeHole: 11.811,
			viaDia: 20,
			viaHole: 12
		},
		target: { clearance: 6, padClearance: 6, edge: 12, holeToHole: 12, grid: 5, margin: 1 },
		// v1.5：非电源类一律 6 mil（usb 8→6、matrix 10→6），power/rails 保持 8 mil。
		// v1.5：非电源类一律 6 mil（usb 8→6、matrix 10→6），power/rails 保持 8 mil。
		// 实验记录（2026-12-14）：把 usb 改回 8 mil 复测，编辑器那条 "Differential Pair Error"
		// 仍在同一位置（USB 座子出口），说明它与线宽无关；而 6 mil 的成对更好（22.1 vs 25.6），所以定 6。
		classWidth: { clock: 6, power: 8, rails: 8, usb: 6, matrix: 6, ctrl: 6, rest: 6 },
		// v1.7：45° 约束（同 Demo）
		angle45: true,
		// v1.7：电源线加粗目标（Demo2）：布线仍按 classWidth 的 8/8、GND 6（保证可布通），
		// 布线后按净空逐段抬到 power 12 / rails 12 / GND 10，窄处保持原宽（neck-down）。
		// 实测直接按 12 布会 1–3 个 nopath（BEEP/SWLED/$1N85/GND），所以用"布后加粗"。
		widenWidth: { power: 12, rails: 12, GND: 10 },
		// v1.8：小焊盘口细颈（trunk/tap）。Demo2 细间距 0.5/0.65 mm 焊盘多，细颈 = 路由宽 8（GND 6）。
		tapWidth: { power: 8, rails: 8, GND: 6 },
		// GND 单独降到 6 mil：2 层板 + 0.5 mm 节距，8 mil 的地线从 MCU/GND 口袋里逃不出来
		// （实测 APM32.18 / ICM-42605.11 / C22.1 三个脚 nopath），而 +5V 仍是 8 mil。
		// 走线宽度用的是 routeNet 里的 AI.netWidth[net] 覆盖（rail 类宽度只管 +5V）。
		netWidth: { GND: 6 },
		// GND 的过孔代价单独降到 5（普通网 14/25）：底层就是整片地，GND 应该「出焊盘就近打孔下底层」，
		// 而不是在顶层长距离绕行。同时不给 GND 打逃逸桩（skipFanoutNets），
		// 否则它的桩会把 0.5 mm 节距的口袋口封死（实测 SPI1_NSS/SPI3 直接 nopath）。
		netViaCost: { GND: 5 },
		// v1.5 更新：不再整体跳桩，改为「桩按布线优先级占位」（见 ai_05_route.js 的 rankOf）。
		// 差分对两脚**不打逃逸桩**：Demo2 实测 DP 从焊盘打桩孔直接下 L2、DM 先在 L1 走一段再打孔，
		// 起点逃逸方式不一致 → 编辑器报 Differential Pair Error（与线宽无关、调 viaCost 也治不好）。
		// 关掉它们的桩，两根都从焊盘所在层起步，成对布本身会保证同步换层。
		skipFanoutNets: ['USB_DP', 'USB_DM'],
		// G1.5 晶振放置门禁（只读，布线前跑）：2 层小板，晶振必须贴近 MCU
		clockPlacement: { mcuMaxDist: 300, capMaxDist: 150, requireSameLayer: true },
		// pair-aware + 晶振禁孔
		pairs: [['USB_DP', 'USB_DM']],
		clocks: ['OSC1', 'OSC2'],
		// clock 网布线约束：禁过孔 / 锁 L1 / 环路长度上限 / 时钟专用走廊（绕开别人的逃逸桩端）
		clockRoute: { viaCost: Infinity, layer: 1, maxLen: 250, keepStubs: true, stubRadius: 12, stubCost: 6 },
		// G3+/落板门禁：差分对成对度与时钟约束
		// pairMaxVias=2：2 层板 + USB 插座在 L1，成对线要横穿整板，跨层往返的物理下限就是 2 孔/网
		// （旧板实测也是 2 孔/网）；真正要看的是 avgDist / sameLayer，不是把孔数压到 1 而把线挤到拥堵的顶层。
		gate: { pairMaxDist: 30, pairSameLayer: 0.9, pairMaxVias: 2, clockMaxVias: 0, cornerMax90: 0, pairLenTol: 10 },
		// pairRoute：本板 USB 插座在左边、MCU 在中部，成对线要横穿整板；
		// 顶层（L1）是 MCU↔IMU/气压计的 SPI 走廊，成对线压上去会把 SPI1/SPI3 引脚封死（实测 3–4 pin 失败）。
		// 所以 preferLayer=2：让成对线走底层（旧板也是各 2 孔跨层走的），顶层留给 SPI。
		// v1.5：对内换层次数必须对称 —— 否则编辑器报 Differential Pair Error
		// （Demo2 实测 A 1 孔 / B 2 孔 → 1 条违规，位置在 USB 座子出口；与线宽无关）。
		// 打开后 B 会按需要调 viaCost 重试，取"孔数更接近 A 且无失败"的那版。
		pairRoute: { cap: 150, dmax: 100, near: 0.35, viaCost: 150, layer: null, preferLayer: 2, layerBias: 4, pairSymVias: true }
	}
};

const AI_PROFILE_ID = (typeof AI_PROFILE_OVERRIDE === 'string') ? AI_PROFILE_OVERRIDE : 'demo2';
const AI = Object.assign({ version: 'v0.4', profile: AI_PROFILE_ID }, AI_PROFILES[AI_PROFILE_ID]);

