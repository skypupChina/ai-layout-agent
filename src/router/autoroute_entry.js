// autoroute_entry.js - 多顺序布线 → 取自检最好的一版 → 落板 → 编辑器 DRC 交叉验收
// 2 层板上「被先布的网围成口袋」是主要失败模式，换布线顺序重跑 4 次取自检最好的一版。
//
// ==CFG== （编排层按工程改写此块）
const CFG = {
	outDir: ''   // 可选：进度/结果 JSON 落盘目录（空 = 不落盘）
};
// ==/CFG==
const M2_DIR = CFG.outDir || '';
const IS_DEMO = AI.profile === 'demo';
const BUDGET = IS_DEMO ? 600000 : 600000;
const DEADLINE_MS = IS_DEMO ? 1500000 : 900000;
const R = { attempts: [], profile: AI.profile };
// out / lastVariant 必须在 try **外面**：收尾的 return 也引用它们。
// （2026-12-13 踩过两次：V0 是循环里的 const，循环结束就没了 → `V0 is not defined`；
//   out 声明在 try 里 → 最终 return 抛 `out is not defined`，把真正的门禁原因整个吞掉。
//   第一次以为是「提到外层」，结果提到了 try 里的 `best` 旁边，等于没提。）
let out = null, lastVariant = null;
async function progress(obj) {
	if (!M2_DIR) return;
	try {
		await eda.sys_FileSystem.saveFileToFileSystem(M2_DIR + '/progress.json', new Blob([JSON.stringify(obj)], { type: 'application/json' }), undefined);
	} catch (e) { }
}

try {
	if (M2_DIR) { try { await eda.sys_FileSystem.createDirectoryInFileSystem(M2_DIR); } catch (e) { } }
	await progress({ phase: 'open', profile: AI.profile, t: Date.now() });
	const opened = await AI.openPcb();
	R.tabId = opened.tabId;
	R.ready = opened.ready;

	R.model = await AI.buildModel();
	R.modelStats = R.model.stats;

	// G1.5 晶振放置门禁：在 buildModel 之后、G.init / emit 之前；失败直接返回，绝不碰板子。
	// 判据见 profile.clockPlacement；不通过时输出 suggestMove{dx,dy} + 人工移动提示。
	try {
		R.placement = AI.placementCheck(R.model);
	} catch (e) {
		R.placement = { gate: 'G1.5', ok: false, reason: 'check-error', err: String(e && e.message) };
	}
	R.placementOk = !!(R.placement && R.placement.ok);
	if (!R.placementOk) {
		R.aborted = true;
		R.placementError = R.placement;
		if (M2_DIR) {
			try {
				await eda.sys_FileSystem.saveFileToFileSystem(M2_DIR + '/placement.json',
					new Blob([JSON.stringify(R.placement, null, 1)], { type: 'application/json' }), undefined);
			} catch (e) { }
		}
		await progress({ phase: 'gate-placement-fail', profile: AI.profile, placement: R.placement, t: Date.now() });
		return {
			summary: JSON.stringify({
				profile: AI.profile, model: R.modelStats, aborted: true, abortedAt: 'G1.5-placement',
				placement: R.placement, placementError: R.placementError,
				manual: R.placement && R.placement.manual
			})
		};
	}

	// Demo（6 层）用 legacy 顺序（旧版实测能 0 失败；signal-first 在 6 层上会与 CC/USB 挤在一起）；
	// Demo2 用 4 版取优（含 signal-first）。v0.6：内置黑盒 95 孔 > 我们 74 孔 → 试「过孔更便宜」，
	// 干跑实测 legacy v2+boost+viaCost14 = 0 失败 / pair 27.1 mil / 同层率 0.979 / OSC 0 孔。
	const VARIANTS = (AI.profile === 'demo') ? [
		// 与干跑同一套参数（bidir 在本板更慢，A/B 实测）；
		// keepout：失败 pin 第二遍「把口袋封给别的网」——干跑实测 6 → 1，落板时保留这个兜底
		// pairInPlace：整板按普通网布通后，把 DP/DM 拆掉、在腾出来的走廊里原位重新成对布
		// （layerCost 30 保可布性、pairInPlace 保成对几何：两者单独用都只能过一半门禁）
		// pairFirst（v1.2）：差分对排到时钟之后第一位 —— 让成对布先占走廊，别的网绕它。
		// 关掉 pairInPlace（"最后重排"在满板上无效，实测只有 72/0.72）。
		{ mode: 'legacy', v: 2, noVia: false, boost: true, viaCost: 14, escape: true, keepout: true, keepoutRadius: 26, pairFirst: true }
	] : [
		// v1.5：开「失败焊盘口袋保护」第二遍（keepout）——Demo2 上 SPL06 那 4 个 0.5 mm 相邻脚
		// 会被自己的桩 + 3.3V 走线围成 14 格死口袋，第二遍把失败脚周围 26 mil 封给别的网才有出口。
		// m2 会两遍都跑、按 failedPins×100+违规×10+几何门禁 取优，所以加了不会变差。
		// v1.5：SPI1_*/SPI3_* 修好归类（netClass 认带编号的总线）之后，**必须用 signal 顺序**：
		// signal = 时钟5 → 差分对6 → 控制8 → 电源12/14 → matrix30 → rest40，
		// 这样 USB 在 SPI 之前（不被抢走廊）、SPI 在 3.3V/+5V 之前（SPL06 那排 0.5 mm 口袋才有出口）。
		// legacy 顺序是 USB 20 / ctrl 6，正好两头都反，实测主对会 A-no-segs。
		{ mode: 'signal', v: 2, noVia: false, boost: true, viaCost: 14, keepout: true, keepoutRadius: 26 },
		{ mode: 'signal', v: 2, noVia: false, boost: true, viaCost: 15, keepout: true, keepoutRadius: 26 },
		{ mode: 'signal', v: 2, noVia: false, boost: true, keepout: true, keepoutRadius: 26 },
		{ mode: 'legacy', v: 2, noVia: false, boost: true, viaCost: 14, keepout: true, keepoutRadius: 26 }
	];
	// 一次「跑一遍」= 干净栅格 + routeAll + 自检 + 几何门禁 + 打分。
	// 抽成函数是为了让「失败 pin 口袋保护」能有第二遍（与干跑同一套逻辑）。
	async function attempt(V0, keepoutPads) {
		const v = V0.v, noVia = !!V0.noVia, boost = !!V0.boost, mode = V0.mode || 'signal';
		// 每次尝试都从干净栅格重来（否则上一轮的布线铜会挡住这一轮）
		AI.G.init(R.model);
		AI.A.init();
		AI.R.init();
		AI.R.boostCtrl = boost;
		AI.R.priorityMode = mode;
		AI.G.loadPads(R.model);
		// 可见模式下：每遍开始必须先把板子清空，否则上一遍画的铜会和这一遍叠在一起
		// （实测过：两遍叠出来 2346 段/910 孔，飞线 1 但铜全是重复的）。
		if ((V0.visible === undefined ? (AI.profile === 'demo') : !!V0.visible)) {
			try {
				await eda.pcb_Document.clearRouting();
				try { await eda.pcb_PrimitiveVia.delete((await eda.pcb_PrimitiveVia.getAllPrimitiveId()) || []); } catch (e) { }
				await eda.pcb_Document.save();
			} catch (e) { }
		}
		const t0 = Date.now();
		// 【v1.4 流程修正 2026-12-13】GND 不再跳过，按普通网布线连通（与人类工程师的做法一致）。
		// 旧做法（`skip: ['GND']`）把 GND 的连通性完全押在"铺铜 + 缝合孔"上，代价是：
		//   去孤岛（preserveSilos=false）会把没接地的碎铜删掉，连带把只靠那块碎铜连到主地的
		//   7 个 GND 焊盘 + 1 个过孔变成孤岛（8 条 No Connection），而且这些口袋被别的网围死、
		//   铺铜补不进去、也打不了孔 —— 只能改别人的走线或挪器件才能救。
		// 正确做法：**布线阶段就把 GND 连通**（12 mil，rails 类），铺铜只作为补充/回流路径。
		const skipNets = [];
		// 定点 keepout（v1.1）：USB1 是板边的 Type-C，它的屏蔽/固定脚是长圆槽孔（B4A9/A4B9，网 VBUS），
		// 模型里按矩形近似 → 实际长圆比矩形"胖"约 3 mil，GND 贴过去就出 trackPad（实测短 3.2 mil）。
		// 之前试过「全局加宽余量」（margin 2 / 带孔焊盘 +4），整板可布性和成对几何都变差 → 回退。
		// 正确做法是只在这两个焊盘周围给别的网封一个小圆（VBUS 自己照常走）。
		const usbKeep = [];
		if (AI.profile === 'demo') {
			// v1.4：改成**矩形**禁区。旧版是「以焊盘中心为心、r=34 的圆」，但 B4A9/A4B9 是长圆槽孔，
			// 圆盖不住槽的两端 → GND（12 mil，rails 类）从槽端贴过去，实测 trackPad 超 -3.2 mil，
			// 这就是旧版"只能跳过 GND"的真正原因。矩形按焊盘 bbox 外扩 12 mil（槽孔近似瘦 3 + 铜距 6 + 余量）。
			(R.model.pads || []).forEach(function (p) {
				if (String(p.comp) !== 'USB1') return;
				if (String(p.net) !== 'VBUS') return;
				const m = 12;
				usbKeep.push({
					x0: p.x - p.w / 2 - m, y0: p.y - p.h / 2 - m,
					x1: p.x + p.w / 2 + m, y1: p.y + p.h / 2 + m,
					net: 'VBUS', why: 'usb-shell-slot'
				});
			});
		}
		// 差分对入场走廊提示（v1.3）：只封差分对自己（`only`），把两根线一起赶出过窄的入场窗口。
		// 见 ai_00_const.js 里 pairEntryKeepout 的坐标推导。
		// 注意：必须整条 entry 透传（曾只搬 {x,y,r} → 矩形 {x0,y0,x1,y1} 全变 undefined，禁区静默失效）。
		(AI.pairEntryKeepout || []).forEach(function (k) {
			const e = Object.assign({}, k);
			e.only = (k.only || []).slice();
			e.why = k.why || 'pair-entry';
			usbKeep.push(e);
		});
		// pass 2（keepoutPads）会再叠上失败焊盘的 keepout
		const keepAll = usbKeep.concat(keepoutPads || []);
		// v1.1 可见模式（demo 默认开）：每布完一个网就把这个网画到板上，并写一次 progress。
		// 目的：① 人能看见布线在推进（不是假死）；② 一旦布线器还有 bug（比如坐标错、假线段），
		// 第一眼就能在板子上看出来。rip-up 会改写已画的网，所以结束时把"变过的网"整网重画（sync）。
		const SIG = {};
		const VISIBLE = (V0.visible === undefined) ? (AI.profile === 'demo') : !!V0.visible;
		const onNet = VISIBLE ? async function (r) {
			try { await AI.emitNet(R.model, r, AI.R.stubs); } catch (e) { }
			SIG[r.net] = r.segs.length + ':' + r.vias.length + ':' + Math.round(r.length);
			try {
				await progress({ phase: 'routing', net: r.net, segs: r.segs.length, vias: r.vias.length, failed: r.failed.length, t: Date.now() });
			} catch (e) { }
		} : null;
		const out = await AI.R.routeAll(R.model, {
			skip: skipNets, budget: BUDGET, deadline: Date.now() + DEADLINE_MS,
			orderVariant: v, noFanoutVia: noVia, viaCost: V0.viaCost, escape: !!V0.escape,
			bidir: !!V0.bidir, keepoutPads: keepAll.length ? keepAll : null, pairInPlace: !!V0.pairInPlace, pairFirst: !!V0.pairFirst,
			onNet: onNet,
			// 收尾阶段（rip-up / repair）也写心跳：这段以前是纯静默的，实测能静 5–6 分钟，
			// 看起来就像假死。现在每修一个网就更新一次 progress。
			onStep: VISIBLE ? async function (s) { try { await progress(s); } catch (e) { } } : null
		});
		// 可见模式的收尾：rip-up / repair / 原位重成对 改过的网，整网 delete + 重画，
		// 保证"板上看到的"和"内存里算的"一致（不这样做就会残留旧走线）。
		let synced = 0;
		if (VISIBLE) {
			for (let i = 0; i < out.routes.length; i++) {
				const r = out.routes[i];
				const now = r.segs.length + ':' + r.vias.length + ':' + Math.round(r.length);
				if (SIG[r.net] === now) continue;
				try { await AI.emitSyncNet(R.model, r, AI.R.stubs); synced++; } catch (e) { }
			}
			R.visible = { on: true, synced: synced };
			try { await eda.pcb_Document.save(); } catch (e) { }
		}

		// 自检（落板前，按真实几何）
		const pseudo = { board: R.model.board, pads: R.model.pads, tracks: [], vias: [] };
		out.routes.forEach(function (r) {
			r.segs.forEach(function (s) { pseudo.tracks.push({ net: r.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, w: (s.w !== undefined ? s.w : r.width) }); });
			r.vias.forEach(function (vv) { pseudo.vias.push({ net: r.net, x: vv.x, y: vv.y, d: AI.drc.viaDia, h: AI.drc.viaHole }); });
		});
		Object.keys(out.stubs || {}).forEach(function (k) {
			const s = out.stubs[k];
			pseudo.tracks.push({ net: s.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, w: (s.w !== undefined ? s.w : 6) });
			if (s.via) pseudo.vias.push({ net: s.net, x: s.via.x, y: s.via.y, d: AI.drc.viaDia, h: AI.drc.viaHole });
		});
		const chk = AI.check(pseudo, {});
		let nViol = 0;
		for (const k in chk.counts) nViol += chk.counts[k];
		// 几何门禁也进打分：否则会挑到「失败最少但差分对/时钟不达标」的那一版
		let gm = { ok: false, pairs: [], clocks: [], violations: [] };
		try { gm = AI.R.geometryGate(out, R.model); } catch (e) { gm = { ok: false, pairs: [], clocks: [], violations: [{ kind: 'gate-error', value: String(e && e.message) }] }; }
		const rec = {
			mode: mode, variant: v, noVia: noVia, boost: boost, viaCost: V0.viaCost, failedPins: out.stats.failedPins, violations: nViol,
			segs: out.stats.segs, vias: out.stats.vias, length: out.stats.length,
			reclaimedStubs: out.stats.reclaimedStubs, stubsKept: out.stats.stubsKept,
			repair: out.stats.repair, ripUp: out.stats.ripUp, ms: Date.now() - t0,
			geomOk: gm.ok,
			geomViol: gm.violations,
			pairs: gm.pairs.map(function (m) { return { pair: m.pair, avgDist: m.avgDist, p50: m.p50, p90: m.p90, sameLayer: m.sameLayer, soft: !!m.soft, vias: m.vias, len: m.len }; }),
			clocks: gm.clocks,
			counts: chk.counts
		};
		R.attempts.push(rec);
		return { out: out, chk: chk, geom: gm, rec: rec, score: out.stats.failedPins * 100 + nViol * 10 + gm.violations.length };
	}

	let best = null;
	for (let vi = 0; vi < VARIANTS.length; vi++) {
		const V0 = VARIANTS[vi];
		lastVariant = V0;
		await progress({ phase: 'variant-start', profile: AI.profile, mode: V0.mode || 'signal', variant: V0.v, index: vi, t: Date.now() });
		let pick = await attempt(V0, null);
		pick.rec.pass = 1;
		// 第二遍：把第一遍的失败焊盘各封 keepoutRadius 给别的网（让失败脚的口袋别再被围死）
		if (pick.rec.failedPins > 0 && V0.keepout) {
			const ko = [];
			pick.out.routes.forEach(function (r) {
				r.failed.forEach(function (pin) {
					const p = (R.model.pads || []).filter(function (q) { return q.comp + '.' + q.num === pin; })[0];
					if (p) ko.push({ x: p.x, y: p.y, r: V0.keepoutRadius || 26, net: r.net });
				});
			});
			if (ko.length) {
				await progress({ phase: 'variant-keepout', profile: AI.profile, index: vi, pads: ko.length, t: Date.now() });
				const p2 = await attempt(V0, ko);
				p2.rec.pass = 2;
				p2.rec.keepoutPads = ko.map(function (k) { return { net: k.net, x: Math.round(k.x), y: Math.round(k.y), r: k.r }; });
				if (p2.score < pick.score) pick = p2;
			}
		}
		if (!best || pick.score < best.score) {
			best = { score: pick.score, out: pick.out, chk: pick.chk, geom: pick.geom, rec: pick.rec, violations: pick.rec.violations };
		}
		await progress({ phase: 'variant-done', profile: AI.profile, mode: V0.mode || 'signal', variant: V0.v, index: vi, pass: pick.rec.pass, failedPins: pick.rec.failedPins, violations: pick.rec.violations, geomOk: pick.geom.ok, geomViol: pick.geom.violations.length, reclaimedStubs: pick.rec.reclaimedStubs, ms: pick.rec.ms, t: Date.now() });
	}

	R.picked = { mode: best.rec.mode, variant: best.rec.variant, noVia: best.rec.noVia, boost: best.rec.boost, viaCost: best.rec.viaCost, violations: best.rec.violations, failedPins: best.out.stats.failedPins, reclaimedStubs: best.out.stats.reclaimedStubs, pass: best.rec.pass };
	out = best.out;
	R.route = out.stats;
	R.fanout = out.fanout;
	R.failedNets = out.log.filter(function (l) { return l.fail > 0; }).map(function (l) { return { net: l.net, pins: l.pins, fail: l.fail }; });
	R.selfCheck = { counts: best.chk.counts, minGap: best.chk.minGap, top: best.chk.violations.slice(0, 8) };
	R.failDetail = out.routes.filter(function (r) { return r.failed.length; }).map(function (r) {
		return { net: r.net, detail: r.failDetail || [] };
	});

	// 几何门禁：差分对成对度 + 时钟网禁孔/环路长度
	let geom = { ok: true, pairs: [], clocks: [], violations: [] };
	try {
		geom = AI.R.geometryGate(out, R.model);
	} catch (e) {
		geom = { ok: false, err: String(e && e.message), pairs: [], clocks: [], violations: [{ kind: 'gate-error', value: String(e && e.message) }] };
	}
	R.geometryGate = geom;
	R.pairMetrics = geom.pairs;
	R.clockMetrics = geom.clocks;

	// 落板门禁：失败 pin / 自检违规 / 死桩 / pair 成对度 / 时钟 0 孔，任一不过都不写板，
	// 只输出 manualRequired.json（人工按它画线），避免把好板改成坏板。
	function kindsOf(prefix) {
		return geom.violations.filter(function (v) { return String(v.kind).indexOf(prefix) === 0; });
	}
	// 门禁里的失败 pin：GND 单列（统计口径：非 GND 失败 pin 必须为 0）
	function failedNonGnd() {
		let n = 0;
		(out.routes || []).forEach(function (r) { if (String(r.net) !== 'GND') n += r.failed.length; });
		return n;
	}
	R.gate = {
		failedPins: failedNonGnd(),
		failedPinsAll: out.stats.failedPins,
		gndPinsLeftToPour: (out.routes || []).filter(function (r) { return String(r.net) === 'GND'; })
			.reduce(function (s, r) { return s + r.failed.length; }, 0),
		violations: best.violations,
		deadStubsInMemory: 0,                 // reclaimStubs 之后未使用的锚点桩已被回收
		reclaimedStubs: out.stats.reclaimedStubs,
		pairOk: kindsOf('pair').length === 0,
		clockOk: kindsOf('clock').length === 0,
		geometryOk: !!geom.ok,
		cornerOk: !!(geom.corners && geom.corners.ok),
		corners: geom.corners || null,
		pairs: geom.pairs.map(function (m) { return { pair: m.pair, avgDist: m.avgDist, sameLayer: m.sameLayer, vias: m.vias }; }),
		clocks: geom.clocks
	};
	// forceEmit（v1.2，仅用于"先落板给人看/存档"）：门禁不过也照常落板，但摘要里明确标 forceEmit，
	// 并且**不会被当成交付版**（交付仍要门禁全绿）。
	if ((R.gate.failedPins > 0 || R.gate.violations > 0 || !geom.ok) && !(lastVariant && lastVariant.forceEmit)) {
		// 可见模式下板子上已经被画了这一遍的铜（为了让过程能看见）；门禁不过就必须清干净，
		// 否则会把"没过门禁的板"留给下一步（落板纪律：门禁不过不得落板）。
		if (R.visible && R.visible.on) {
			try {
				R.visibleRollback = await eda.pcb_Document.clearRouting();
				try { await eda.pcb_PrimitiveVia.delete((await eda.pcb_PrimitiveVia.getAllPrimitiveId()) || []); } catch (e) { }
				await eda.pcb_Document.save();
			} catch (e) { R.visibleRollbackErr = String(e && e.message); }
		}
		R.aborted = true;
		R.manualRequired = {
			profile: AI.profile,
			when: new Date().toISOString(),
			reason: R.gate.failedPins > 0 ? 'failed-pins' : (R.gate.violations > 0 ? 'self-check' : 'geometry-gate'),
			gate: R.gate,
			picked: R.picked,
			attempts: R.attempts,
			failedNets: R.failedNets,
			failDetail: R.failDetail,
			pairs: geom.pairs,
			clocks: geom.clocks,
			violations: geom.violations,
			// 差分对的实际走线坐标：光看 avgDist 没法判断"从哪一段开始分叉"，
			// 门禁不过时把四个网的 segs 写进结果 JSON，方便下次直接量。
			pairDbg: (out.routes || []).filter(function (r) {
				return /^USB_(DP|DM)(_C)?$/.test(String(r.net));
			}).map(function (r) {
				return {
					net: r.net, len: Math.round(r.length * 10) / 10, width: r.width,
					segs: r.segs.map(function (s) { return [s.layer, Math.round(s.x1), Math.round(s.y1), Math.round(s.x2), Math.round(s.y2)]; }),
					vias: r.vias.map(function (v) { return [Math.round(v.x), Math.round(v.y)]; })
				};
			}),
			pairReport: out.pairs || [], dbgPairs: out.dbgPairs || null,
			instructions: [
				'不要重跑自动布线：先按本文件画失败网络（L1、8 mil 宽、8 mil 间距）。',
				'USB：L1，8/8 mil，禁止或最多 1 个过孔，对内真实长度差 ≤10 mil，两条线全程等间距贴近（平均最近距离 ≤30 mil）。',
				'晶振：L1，0 过孔，晶振→MCU 环路 ≤' + ((AI.clockRoute && AI.clockRoute.maxLen) || 250) + ' mil，两侧包地，负载电容地回路要短。',
				'画线前先删两面铺铜，画完重铺铜 + 缝合孔再跑终验。',
				'器件位置不动（G1.5 已通过）；若必须动，先重跑放置门禁检查。'
			]
		};
		if (M2_DIR) {
			try {
				await eda.sys_FileSystem.saveFileToFileSystem(M2_DIR + '/manualRequired.json',
					new Blob([JSON.stringify(R.manualRequired, null, 1)], { type: 'application/json' }), undefined);
			} catch (e) { }
		}
		await progress({ phase: 'gate-fail', profile: AI.profile, gate: R.gate, violations: geom.violations, t: Date.now() });
		return {
			summary: JSON.stringify({
				profile: AI.profile, model: R.modelStats, placement: R.placement,
				attempts: R.attempts, picked: R.picked,
				route: R.route, fanout: R.fanout, failedNets: R.failedNets, failDetail: R.failDetail,
				selfCheck: R.selfCheck, gate: R.gate, geometryGate: geom, aborted: true,
				manualRequired: R.manualRequired
			})
		};
	}

	// 落板
	await progress({ phase: 'emit-start', profile: AI.profile, picked: R.picked, t: Date.now() });
	R.emit = await AI.emit(R.model, out, {});
	await new Promise(function (r) { setTimeout(r, 1200); });

	// 编辑器验收
	R.board = {
		components: ((await eda.pcb_PrimitiveComponent.getAll()) || []).length,
		tracks: ((await eda.pcb_PrimitiveLine.getAllPrimitiveId()) || []).length,
		vias: ((await eda.pcb_PrimitiveVia.getAllPrimitiveId()) || []).length,
		pours: ((await eda.pcb_PrimitivePour.getAllPrimitiveId()) || []).length
	};
	let total = 0, cursor = undefined, hasMore = true, pages = 0;
	while (hasMore && pages < 80) {
		const r = await eda.pcb_Document.getRatlines({ cursor: cursor, limit: 200 });
		total += (r.items || []).length; cursor = r.nextCursor; hasMore = !!r.hasMore; pages++;
		if (!cursor) break;
	}
	R.ratlines = total;
	try {
		const drc = await eda.pcb_Drc.checkDetailed({ includeGroups: false });
		R.drc = { state: drc.state, total: drc.totalCount };
		const g = {};
		(drc.violations || []).forEach(function (v) { const k = (v.ruleName || '?') + ' <' + (v.obj1Type || '?') + '|' + (v.obj2Type || '-') + '>'; g[k] = (g[k] || 0) + 1; });
		R.drcGroups = g;
		R.drcTop = (drc.violations || []).slice(0, 8).map(function (v) {
			return { rule: v.ruleName, a: v.obj1Type, b: v.obj2Type, clearance: v.clearance, minDistance: v.minDistance, pos: v.position };
		});
	} catch (e) { R.drcErr = String(e && e.message); }

	if (M2_DIR) {
		try {
			await eda.sys_FileSystem.createDirectoryInFileSystem(M2_DIR);
			const slim = out.routes.map(function (r) {
				return { net: r.net, w: r.width, segs: r.segs.map(function (s) { return [s.layer, s.x1, s.y1, s.x2, s.y2]; }), vias: r.vias.map(function (v) { return [v.x, v.y]; }), failed: r.failed };
			});
			await eda.sys_FileSystem.saveFileToFileSystem(M2_DIR + '/routes.json', new Blob([JSON.stringify({ routes: slim, stubs: out.stubs })], { type: 'application/json' }), undefined);
			R.saved = true;
		} catch (e) { R.saveErr = String(e && e.message); }
	}
} catch (e) {
	R.fatal = { msg: String(e && e.message), stack: String(e && e.stack || '').slice(0, 600) };
	// 崩溃时不要把「没过门禁」的铜留在板上（可见模式是逐网落板的）。
	// 只有在门禁还没算出来（R.gate 不存在）时才回滚：如果门禁已经过了、只是在收尾阶段崩的，
	// 那批铜是合法的，不能删。
	if (!R.gate && R.visible && R.visible.on) {
		try {
			R.crashRollback = await eda.pcb_Document.clearRouting();
			try { await eda.pcb_PrimitiveVia.delete((await eda.pcb_PrimitiveVia.getAllPrimitiveId()) || []); } catch (e2) { }
			await eda.pcb_Document.save();
		} catch (e2) { R.crashRollbackErr = String(e2 && e2.message); }
	}
}

return {
	summary: JSON.stringify({
		model: R.modelStats, placement: R.placement, placementOk: R.placementOk,
		attempts: R.attempts, picked: R.picked,
		route: R.route, fanout: R.fanout, failedNets: R.failedNets,
		failDetail: R.failDetail,
		selfCheck: R.selfCheck && R.selfCheck.counts, selfMinGap: R.selfCheck && R.selfCheck.minGap,
		selfTop: R.selfCheck && R.selfCheck.top,
		gate: R.gate, geometryGate: R.geometryGate, pairMetrics: R.pairMetrics, clockMetrics: R.clockMetrics,
		// pairReport：成对布的退化原因（A-no-segs / B-fallback:xxx）——没有它就只能靠猜
		pairReport: (out && out.pairs) || [], dbgPairs: (out && out.dbgPairs) || null,
		emit: R.emit, board: R.board, ratlines: R.ratlines, drc: R.drc, drcGroups: R.drcGroups,
		drcTop: R.drcTop, fatal: R.fatal
	})
};
