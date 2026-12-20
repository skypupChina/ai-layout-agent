// ai_05_route.js - 多端网络布线：焊盘锚点 → 逐盘连接树 + A* → 走线/过孔
AI.R = { treeMask: null, treeList: null };

AI.R.init = function () {
	AI.R.treeMask = new Uint8Array(AI.G.N);
	AI.R.treeList = [];
	AI.R.extraVias = {};      // 'comp|num' -> {x,y}：失败焊盘的「焊盘内逃逸孔」
	AI.R.clockSet = null;     // 本次 routeAll 的时钟网集合（禁孔/锁层）
	AI.R.pairActive = null;   // 本次 routeAll 真正参与成对的网对
	AI.R.pf = null;           // 当前差分对的锚线距离场（routePair 用）
};

// 时钟网判定：netClass==='clock'（OSC*/XTAL*）或 profile.clocks 点名
AI.R.isClockNet = function (net) {
	if (net === null || net === undefined) return false;
	if (AI.R.clockSet) return !!AI.R.clockSet[String(net)];
	if (AI.netClass(net) === 'clock') return true;
	return (AI.clocks || []).indexOf(String(net)) >= 0;
};

// 差分对成员判定：rip-up / repair 要拆它时，必须「整对拆、整对重布」，否则成对约束会被拆掉
AI.R.pairActive = null;     // routeAll 设定：本次真正参与成对的网对（诊断 noPair 时为空）
AI.R.pairOfNet = function (net) {
	const ps = AI.R.pairActive || AI.pairs || [];
	for (let i = 0; i < ps.length; i++) if (ps[i][0] === net || ps[i][1] === net) return ps[i];
	return null;
};
AI.R.isPairNet = function (net) { return !!AI.R.pairOfNet(net); };

// 约束感知的「重布一个网」：时钟 → routeClock；差分对 → 整对重布；其余 → routeNet
AI.R.reseat = function (model, net, byName, byNet, compByDes, opt) {
	const pp = AI.R.pairOfNet(net);
	if (pp && byName[pp[0]] && byName[pp[1]]) {
		AI.G.removeRouted(pp[0]);
		AI.G.removeRouted(pp[1]);
		const res = AI.R.routePair(model, pp, byNet, compByDes, opt);
		byName[pp[0]] = res.a;
		byName[pp[1]] = res.b;
		return res;
	}
	byName[net] = AI.R.routeOne(model, net, byNet[net], compByDes, opt);
	return null;
};

// 单网重布的「约束感知」入口：时钟网走 routeClock（禁孔/锁层），其余走 routeNet。
// rip-up / repair 里必须用它，否则时钟网被单独重布时会重新长出过孔。
AI.R.routeOne = function (model, net, pads, compByDes, opt) {
	if (AI.R.isClockNet(net)) return AI.R.routeClock(model, net, pads, compByDes, opt);
	return AI.R.routeNet(model, net, pads, compByDes, opt);
};

// 焊盘内逃逸孔：短边够大（≥26 mil，能塞下 20/12 并留 3 mil 边）时，在焊盘中心打孔换层出线。
// 「周围被别人的光晕围成口袋」这类失败靠这个一次打通（0201/QFP 引脚太窄，不适用）。
// 过孔到板边的净空：铜边 ≥ target.edge、孔边 ≥ drc.edgeHole（不能只按走线中心点算）
AI.R.viaEdgeOk = function (x, y) {
	const r = AI.outlineDist(x, y);
	const d = r.inside ? r.d : -r.d;
	const needCu = AI.target.edge + AI.drc.viaDia / 2 + 2;
	const needHole = AI.drc.edgeHole + AI.drc.viaHole / 2 + 2;
	return d >= Math.max(needCu, needHole);
};

AI.R.tryPadVia = function (netId, pad) {
	const key = pad.comp + '|' + pad.num;
	if (AI.R.extraVias[key]) return false;
	if (AI.R.isClockNet(pad.net)) return false;      // 晶振/时钟网 0 孔：焊盘内逃逸孔也不许打
	if (Math.min(pad.w, pad.h) < 26) return false;
	if (!pad.layers || pad.layers.length !== 1) return false;
	const L = AI.G.li[pad.layers[0]];
	if (L === undefined) return false;
	const c = AI.G.cell(L, AI.G.ix(pad.x), AI.G.iy(pad.y));
	if (!AI.G.viaOk(c, netId)) return false;
	AI.G.addPadVia(netId, pad.x, pad.y, AI.drc.viaDia, key);
	AI.R.extraVias[key] = { x: pad.x, y: pad.y };
	return true;
};

// 焊盘锚点：长条焊盘取「远离器件原点」的一端（细间距器件从这里出线）
AI.R.padAnchor = function (pad, comp) {
	let ax = pad.x, ay = pad.y;
	const long = Math.max(pad.w, pad.h), short = Math.min(pad.w, pad.h);
	if (comp && long > short * 1.6) {
		const half = (long - short) / 2;
		const dx = pad.x - comp.x, dy = pad.y - comp.y;
		if (Math.abs(dy) >= Math.abs(dx)) ay += (dy >= 0 ? half : -half);
		else ax += (dx >= 0 ? half : -half);
	}
	return { x: ax, y: ay };
};

// 某层上焊盘覆盖的所有格
AI.R.padCells = function (pad, layer) {
	const g = AI.padGeom(pad, layer);
	const bb = AI.geomBBox(g);
	const L = AI.G.li[layer];
	if (L === undefined) return [];
	const P = AI.G.PITCH, out = [];
	for (let iy = AI.G.iy(bb.y0); iy <= AI.G.iy(bb.y1); iy++) {
		for (let ix = AI.G.ix(bb.x0); ix <= AI.G.ix(bb.x1); ix++) {
			if (AI.dPointGeom(ix * P, iy * P, g) <= 0.001) out.push(AI.G.cell(L, ix, iy));
		}
	}
	return out;
};

// path（节点序列）→ 线段 + 过孔
AI.R.pathToRoute = function (path) {
	const segs = [], vias = [];
	const P = AI.G.PITCH;
	let i = 0;
	while (i < path.length - 1) {
		const a = AI.G.cellXY(path[i]);
		const b = AI.G.cellXY(path[i + 1]);
		if (b.li !== a.li) { vias.push({ x: a.x, y: a.y }); i++; continue; }
		const dirx = b.ix - a.ix, diry = b.iy - a.iy;
		let k = i + 1;
		while (k + 1 < path.length) {
			const c = AI.G.cellXY(path[k]);
			const d = AI.G.cellXY(path[k + 1]);
			if (d.li !== c.li) break;
			if ((d.ix - c.ix) !== dirx || (d.iy - c.iy) !== diry) break;
			k++;
		}
		const e = AI.G.cellXY(path[k]);
		if (e.x !== a.x || e.y !== a.y) segs.push({ layer: AI.G.layers[a.li], x1: a.x, y1: a.y, x2: e.x, y2: e.y });
		i = k;
	}
	// 合并共线同层相邻段
	const out = [];
	for (let s = 0; s < segs.length; s++) {
		const cur = segs[s];
		const last = out[out.length - 1];
		if (last && last.layer === cur.layer) {
			const sameDir = (last.x2 === cur.x1 && last.y2 === cur.y1) &&
				((last.x1 === last.x2 && cur.x1 === cur.x2) || (last.y1 === last.y2 && cur.y1 === cur.y2));
			if (sameDir) { last.x2 = cur.x2; last.y2 = cur.y2; continue; }
		}
		out.push(cur);
	}
	return { segs: out, vias: vias };
};

// ---- 细间距 fanout 预布：所有引脚先打径向短桩，保住出线通道 ----
AI.R.stubs = {};

AI.R.pitchOf = function (pads) {
	let best = Infinity;
	for (let i = 0; i < pads.length; i++) {
		for (let j = i + 1; j < pads.length; j++) {
			const d = Math.abs(pads[i].x - pads[j].x) + Math.abs(pads[i].y - pads[j].y);
			if (d > 0.5 && d < best) best = d;
		}
	}
	return best;
};

AI.R.tipFree = function (netId, x, y, need) {
	const needD = need || 11;
	for (let i = 0; i < AI.G.items.length; i++) {
		const it = AI.G.items[i];
		if (it.net === netId) continue;
		const d = AI.dPointGeom(x, y, it.geom);
		if (d < needD) return false;
	}
	return true;
};

// 短桩到「别人的铜」的最小距离：必须 ≥ 掩码同一条件下的门槛（clearance + 半线宽 3 + 余量 1），
// 否则桩端那一格会被自己的掩码挡住 → 该引脚永远 nopath（实测 need=9 < halo=10 时，
// 0.5 mm 节距 QFP 上大量引脚就是死在这里）。留 0.5 余量吸收栅格取整。
AI.R.stubNeed = function () { return AI.target.clearance + 3 + (AI.target.margin || 1) + 0.5; };

// 沿短桩整段采样，确认到「别人的铜」至少 need 距离（自己焊盘内的段自然满足）
// layer：桩所在层 —— 只与同层铜比距（Demo2 有 12 个底层 TinyPad，顶层 R0603 会在它们头上"投影"挡路）
AI.R.stubClear = function (netId, x1, y1, x2, y2, need, layer) {
	// 板边约束：桩整段必须离板框至少 edge + 半线宽
	const W = AI.G.W, H = AI.G.H, em = AI.target.edge + 3 + 2;
	const steps0 = Math.max(1, Math.ceil((Math.abs(x2 - x1) + Math.abs(y2 - y1)) / 2.5));
	for (let s = 0; s <= steps0; s++) {
		const t0 = s / steps0;
		const px0 = x1 + (x2 - x1) * t0, py0 = y1 + (y2 - y1) * t0;
		if (px0 < em || py0 < em || px0 > W - em || py0 > H - em) return false;
	}
	const len = Math.abs(x2 - x1) + Math.abs(y2 - y1);
	const steps = Math.max(1, Math.ceil(len / 2.5));
	for (let s = 0; s <= steps; s++) {
		const t = s / steps;
		const px = x1 + (x2 - x1) * t, py = y1 + (y2 - y1) * t;
		for (let i = 0; i < AI.G.items.length; i++) {
			const it = AI.G.items[i];
			if (it.net === netId) continue;
			if (layer !== undefined && it.layers.indexOf(layer) < 0) continue;   // 异层铜不挡同层桩
			if (AI.dPointGeom(px, py, it.geom) < need) return false;
		}
		// keepout 也必须作用于短桩：短桩是布线前就打的，A* 掩码管不到它。
		// 实测 USB1 的 VBUS 槽孔焊盘旁那两条 trackPad 就是 GND 的锚点桩贴上去的。
		const KO = AI.G.keepout;
		if (KO && KO.length) {
			for (let ki = 0; ki < KO.length; ki++) {
				const k = KO[ki];
				if (!k || k.net === netId) continue;
				// only（v1.3）：只对 listed 的网生效（走廊提示不能误伤别人的出线桩）
				if (k.only && k.only.length) {
					let hit = false;
					for (let q = 0; q < k.only.length; q++) { if (AI.G.net(k.only[q]) === netId) { hit = true; break; } }
					if (!hit) continue;
				}
				if (k.x0 !== undefined && k.x1 !== undefined && k.y0 !== undefined && k.y1 !== undefined) {
					if (px >= k.x0 && px <= k.x1 && py >= k.y0 && py <= k.y1) return false;
				} else {
					const kx = px - k.x, ky = py - k.y;
					if (kx * kx + ky * ky < k.r * k.r) return false;
				}
			}
		}
	}
	return true;
};

// 交错 fanout：细间距器件的每个引脚，沿径向打一个过孔（相邻脚错开径向距离），
// 之后该网络可以从任意内层出线。判据全部按真实几何逐点校验，不留"看起来差不多"。
// 2 脚无源件：沿「远离另一个焊盘」的方向打一段短桩，避免一个脚的网络堵住另一个脚的出线口
AI.R.twoPadEscape = function (p, other) {
	const dx = p.x - other.x, dy = p.y - other.y;
	const vertical = Math.abs(dy) >= Math.abs(dx);
	const sx = vertical ? 0 : (dx >= 0 ? 1 : -1);
	const sy = vertical ? (dy >= 0 ? 1 : -1) : 0;
	const half = (vertical ? p.h : p.w) / 2;
	const layer = (p.layers && p.layers.length) ? p.layers[0] : 1;
	return { layer: layer, tipX: p.x + sx * (half + 12), tipY: p.y + sy * (half + 12), sx: sx, sy: sy };
};

// 通用锚点短桩：所有还没有短桩的焊盘，都从焊盘中心拉一小段到最近的合法栅格点。
// 目的：保证「每个焊盘里都有一个属于自己网络的走线端点」——这是编辑器判定连接的硬条件。
AI.R.anchorAll = function (model, opt) {
	const o = opt || {};
	const w = o.width || 6;
	const dirs = [[0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]];
	let made = 0, failed = 0;
	// v1.5：配对网连锚点桩也不打（skipFanoutNets 里点名）。
	// Demo2 实测：USB_DP 的锚点桩把起点抬到焊盘上方 42 mil 的 L2，而 USB_DM 从 L1 起步，
	// 于是编辑器报 Differential Pair Error；两根都必须从焊盘所在层、焊盘位置起步。
	const noStub = (AI.skipFanoutNets || []).map(function (s) { return String(s); });
	for (let i = 0; i < model.pads.length; i++) {
		const p = model.pads[i];
		if (p.net === null || p.net === undefined) continue;
		if (noStub.indexOf(String(p.net)) >= 0) continue;
		if (AI.R.stubs[p.comp + '|' + p.num]) continue;   // 已有 fanout 短桩
		const netId = AI.G.net(p.net);
		const layer = (p.layers && p.layers.length) ? p.layers[0] : 1;
		const L = AI.G.li[layer];
		if (L === undefined) { failed++; continue; }
		const half = Math.max(p.w, p.h) / 2;
		let ok = null;
		for (let ring = 0; ring < 4 && !ok; ring++) {
			const d = half + 8 + ring * 8;
			for (let k = 0; k < dirs.length && !ok; k++) {
				const tx = p.x + dirs[k][0] * d, ty = p.y + dirs[k][1] * d;
				const c = AI.G.cell(L, AI.G.ix(tx), AI.G.iy(ty));
				const gx = AI.G.ix(tx) * AI.G.PITCH, gy = AI.G.iy(ty) * AI.G.PITCH;
				// 桩端必须空、整段必须避开别人的铜
				if (!AI.G.passable(c, netId) && AI.G.copper[L][c] !== netId) continue;
				if (!AI.R.stubClear(netId, p.x, p.y, gx, gy, AI.R.stubNeed(), layer)) continue;
				ok = { x: gx, y: gy, cell: c };
			}
		}
		if (!ok) { failed++; continue; }
		const stub = { layer: layer, x1: p.x, y1: p.y, x2: ok.x, y2: ok.y, net: p.net, via: null };
		AI.R.stubs[p.comp + '|' + p.num] = stub;
		AI.G.addTrack(netId, layer, stub.x1, stub.y1, stub.x2, stub.y2, w, 'S');
		made++;
	}
	return { anchors: made, failed: failed };
};

AI.R.fanout = function (model, opt) {
	const o = opt || {};
	// v1.5：某些网不打逃逸桩（典型：2 层板的 GND）。GND 引脚多、且底层就是整片地，
	// 桩只会把 0.5 mm 节距的口袋口封死（Demo2 实测：GND 桩出现后 SPI1_NSS/SPI3 立刻 nopath）。
	// 关掉它的桩，让 routeNet 直接从焊盘出线、按 netViaCost 就近打孔下底层。
	const skipStub = (o.skipFanoutNets || AI.skipFanoutNets || []).map(function (s) { return String(s); });
	const byComp = {};
	model.pads.forEach(function (p) { (byComp[p.comp] = byComp[p.comp] || []).push(p); });
	const compByDes = {};
	model.comps.forEach(function (c) { compByDes[c.d] = c; });
	AI.R.stubs = {};
	let vias = 0, stubs = 0, parts = 0, skipped = 0;

	Object.keys(byComp).forEach(function (des) {
		const pads = byComp[des];
		// 2 脚无源件：只打「向外短桩」（不打孔），让两个脚的出线口互不侵占
		if (pads.length === 2) {
			const a = pads[0], b = pads[1];
			[a, b].forEach(function (p) {
				if (p.net === null || p.net === undefined) { skipped++; return; }
				if (skipStub.indexOf(String(p.net)) >= 0) { skipped++; return; }
					const other = (p === a) ? b : a;
				const esc = AI.R.twoPadEscape(p, other);
				if (!esc) return;
				const nid = AI.G.net(p.net);
				if (!AI.R.stubClear(nid, p.x, p.y, esc.tipX, esc.tipY, AI.R.stubNeed(), esc.layer)) { skipped++; return; }
				// 端点必须与 A* 起点同格：否则桩端(精确坐标)与路径起点(5mil 栅格)差半格，编辑器不认连接
				// 注：试过「先吸附再判 stubClear」（更严格）——整板失败 pin 从 1 变 6、并在 USB 连接器处
				// 新增 GND↔VBUS 的 trackPad。2 脚件的桩端本来就是整板布线的"骨架"，改它等于换了一版走线，
				// 所以保持原判据（实测自检 0 违规）。
				const sx2 = AI.G.ix(esc.tipX) * AI.G.PITCH, sy2 = AI.G.iy(esc.tipY) * AI.G.PITCH;
				const stub = { layer: esc.layer, x1: p.x, y1: p.y, x2: sx2, y2: sy2, net: p.net, via: null };
				AI.R.stubs[des + '|' + p.num] = stub;
				AI.G.addTrack(nid, stub.layer, stub.x1, stub.y1, stub.x2, stub.y2, 6, 'S');
				stubs++;
			});
			return;
		}
		if (pads.length < 3) return;
		const pitch = AI.R.pitchOf(pads);
		if (!(pitch < 32)) return;                    // 只对细间距器件做 fanout
		const comp = compByDes[des];
		if (!comp) return;
		parts++;
		// 按位置排序，同排相邻脚交错
		const sorted = pads.slice().sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
		// v1.5：逃逸桩的占位顺序 = 布线优先级顺序（时钟 → 差分对 → GND → 控制 → 电源 → 其它）。
		// 为什么需要：0.5 mm 排里每个脚只有一个出口，谁先打桩谁占。
		//   · 让所有信号网先占 → GND 整排 nopath（实测 APM32.18 被 PWM4/3.3V 的桩夹死）；
		//   · 让 GND 先占 → GND 全通但差分对挤不进走廊（实测 avgDist 23.3 → 50.8）；
		// 所以按"约束强弱"排：时钟最硬、差分对次之、GND 引脚最多排第三。
		const rankOf = function (net) {
			const n = String(net || '');
			if (n === 'GND') return 2;
			const c = AI.netClass(n);
			if (c === 'clock') return 0;
			if (c === 'usb') return 1;
			if (c === 'ctrl') return 3;
			if (c === 'power') return 4;
			if (c === 'rails') return 5;
			if (c === 'matrix') return 6;
			return 7;
		};
		const ordered = sorted.slice().map(function (p, i) { return { p: p, i: i, r: rankOf(p.net) }; })
			.sort(function (a, b) { return (a.r - b.r) || (a.i - b.i); })
			.map(function (o) { return o.p; });
		sorted.length = 0;
		ordered.forEach(function (p) { sorted.push(p); });
		sorted.forEach(function (p, idx) {
			if (p.net === null || p.net === undefined) { skipped++; return; }  // 无网焊盘不做 fanout
			// v1.5：多脚器件这里也要认跳过名单。上一版只给 2 脚件分支加了 skipStub，
			// MCU（64 脚）走的是这条分支 → USB_DP 仍然拿到「L1 桩 + 桩端过孔」，
			// 于是 DP 从 L2 起步、DM 从 L1 起步，编辑器判 Differential Pair Error。
			if (skipStub.indexOf(String(p.net)) >= 0) { skipped++; return; }
			// 只跳过「这个焊盘本身」已被矩阵总线预布覆盖的；不能因为同网别的焊盘被覆盖就整条网跳过
			// —— 实测 U1/U2 的 ACOL*/U*_COM* 驱动脚被整条网跳过 → 只拿到 20 mil 锚点桩、无逃逸孔，
			// 6 个脚全堵在排端窄巷。内置引擎给这些脚的是「沿长轴直出 55–80 mil 再打孔」。
			const preOfPad = AI.R.pre[p.net] && AI.R.pre[p.net].pads && AI.R.pre[p.net].pads[des + '|' + p.num];
			if (preOfPad) { skipped++; return; }
			const esc = AI.R.padEscapeRaw(p, comp);
			if (!esc) { skipped++; return; }
			const nid = AI.G.net(p.net);
			const halfLen = Math.max(p.w, p.h) / 2;
			// 时钟网（OSC*）禁过孔：只打桩不打孔，环路才能留在顶层、长度才可控
			const noVia = !!o.noFanoutVia || AI.R.isClockNet(p.net);
			let placed = null;
			// 交错：偶数脚近排、奇数脚远排（相邻过孔中心距 = sqrt(pitch² + 22²) ≥ 26）
			// 试过改成 5 档错位（0/11/22/33/44，学黑盒 55/74/79/80）：整板失败 pin 从 1 升到 6
			// （U2/U1 那排的桩端被挪到别网走线正下方）→ 已回退，保持两档。
			for (let k = 0; k < 8 && !placed; k++) {
				const d = halfLen + 10 + ((idx % 2) ? 22 : 0) + k * 12;
				// 先吸附到栅格，再判定：判定必须发生在「最终落点」上。
				// 旧版按未吸附坐标过检、之后再吸附（最多漂 2.5 mil），实测漏出 holeHole / viaViaCopper
				// 就是这样来的：孔距 20 mil 的判定在漂移后只剩 17.5，过孔铜距同理。
				const vx = AI.G.ix(p.x + esc.sx * d) * AI.G.PITCH;
				const vy = AI.G.iy(p.y + esc.sy * d) * AI.G.PITCH;
				if (!AI.R.viaEdgeOk(vx, vy)) continue;                // 板边孔距（内置 DRC 11.8 mil）
				const Li2 = AI.G.li[esc.layer];
				const c2 = AI.G.cell(Li2, AI.G.ix(vx), AI.G.iy(vy));
				if (!noVia) {
					if (!AI.R.tipFree(nid, vx, vy, 16)) continue;     // 过孔中心到别人铜 ≥16（铜距 ≈6）
					// 孔距：只看 holeMask（含同网），按「最终落点」判。
					// 试过升级成 AI.G.viaOk（再叠 viaNear 过孔铜距 26）：太紧，一批排端脚打不出孔，
					// 只好走现场逃逸（E: 桩），而 E: 桩反把邻脚（U3.8 GND / C11.1 3V3）围死 →
					// 失败 pin 1 → 6。所以这里保持 holeMask + tipFree 两条（实测自检 0 违规）。
					if (AI.G.holeMask[AI.G.iy(vy) * AI.G.NX + AI.G.ix(vx)] !== 0) continue;
				}
				if (!AI.R.stubClear(nid, p.x, p.y, vx, vy, AI.R.stubNeed(), esc.layer)) continue;
				placed = { x: vx, y: vy };
			}
			if (!placed) { skipped++; return; }
			const stub = { layer: esc.layer, x1: p.x, y1: p.y, x2: placed.x, y2: placed.y, net: p.net, via: noVia ? null : placed };
			AI.R.stubs[des + '|' + p.num] = stub;
			AI.G.addTrack(nid, stub.layer, stub.x1, stub.y1, stub.x2, stub.y2, 6, 'S');
			if (!noVia) { AI.G.addVia(nid, placed.x, placed.y, AI.drc.viaDia, 'SV'); vias++; }
			stubs++;
		});
	});
	AI.G.stats.stubs = stubs; AI.G.stats.fanoutVias = vias; AI.G.stats.fanoutParts = parts;
	return { stubs: stubs, vias: vias, parts: parts, skipped: skipped };
};

// 纯几何的逃逸点（不查掩码），供 fanout 使用
AI.R.padEscapeRaw = function (pad, comp) {
	const long = Math.max(pad.w, pad.h), short = Math.min(pad.w, pad.h);
	if (!comp || long <= short * 1.2) return null;
	const half = (long - short) / 2;
	// 出线方向 = 焊盘自身长轴方向 + 远离器件中心（SSOP/QFP 的引脚是径向排列的，
	// 用「相对器件中心的位移主导轴」判方向会把上下相邻引脚判成同行方向出线 → 撞邻居）
	const vertical = (pad.h >= pad.w);
	const sx = vertical ? 0 : (pad.x >= comp.x ? 1 : -1);
	const sy = vertical ? (pad.y >= comp.y ? 1 : -1) : 0;
	const layer = pad.layers && pad.layers.length ? pad.layers[0] : 1;
	return {
		layer: layer,
		tipX: pad.x + sx * (half + 20),
		tipY: pad.y + sy * (half + 20),
		sx: sx, sy: sy
	};
};

// ---- 矩阵总线预布：列（L1 垂直，0 过孔）+ 行（In2 水平，每个阳极焊盘内打孔）----
AI.R.pre = {};   // netName -> { segs:[], vias:[], cells:[], pads:Set-like }

AI.R._sampleCells = function (layer, x1, y1, x2, y2) {
	const P = AI.G.PITCH, L = AI.G.li[layer];
	const len = Math.abs(x2 - x1) + Math.abs(y2 - y1);
	const n = Math.max(1, Math.ceil(len / P));
	const cells = [];
	for (let i = 0; i <= n; i++) {
		const t = i / n;
		cells.push(AI.G.cell(L, AI.G.ix(x1 + (x2 - x1) * t), AI.G.iy(y1 + (y2 - y1) * t)));
	}
	return cells;
};

AI.R.matrixPreRoute = function (model, opt) {
	const o = opt || {};
	const w = o.width || AI.classWidth.matrix || 6;   // v1.5：矩阵线也跟着"非电源类 6 mil"的默认
	const padsByComp = {};
	model.pads.forEach(function (p) { (padsByComp[p.comp] = padsByComp[p.comp] || []).push(p); });

	const leds = [];
	Object.keys(padsByComp).forEach(function (des) {
		if (!/^D\d+$/.test(des)) return;
		if (padsByComp[des].length !== 2) return;
		const ps = padsByComp[des];
		const cat = ps.filter(function (p) { return /^(A|B)COL\d+$/.test(String(p.net)); })[0];
		const ano = ps.filter(function (p) { return /^(A|B)ROW\d+$/.test(String(p.net)); })[0];
		if (cat && ano) leds.push({ des: des, cat: cat, ano: ano });
	});
	if (leds.length < 8) return { leds: 0, cols: 0, rows: 0 };

	// 按网络分组
	const cols = {}, rows = {};
	leds.forEach(function (L) {
		(cols[L.cat.net] = cols[L.cat.net] || []).push(L.cat);
		(rows[L.ano.net] = rows[L.ano.net] || []).push(L.ano);
	});

	AI.R.pre = {};
	function ensure(net) { return AI.R.pre[net] = AI.R.pre[net] || { segs: [], vias: [], cells: [], pads: {} }; }

	let nCol = 0, nRow = 0, nVia = 0;
	// 列：同一列的阴极焊盘 x 相同 → 一根垂直线全串起来（L1，无过孔）
	Object.keys(cols).forEach(function (net) {
		const ps = cols[net];
		if (ps.length < 2) return;
		// 逐段连接，端点落在每个焊盘上（长线穿过焊盘编辑器不算连接）
		const sorted = ps.slice().sort(function (a, b) { return a.y - b.y; });
		const id = AI.G.net(net);
		const pre = ensure(net);
		for (let k = 0; k + 1 < sorted.length; k++) {
			const a = sorted[k], b = sorted[k + 1];
			const seg = { layer: 1, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
			AI.G.addTrack(id, seg.layer, seg.x1, seg.y1, seg.x2, seg.y2, w, 'M');
			pre.segs.push(seg);
			pre.cells = pre.cells.concat(AI.R._sampleCells(1, seg.x1, seg.y1, seg.x2, seg.y2));
		}
		ps.forEach(function (p) { pre.pads[p.comp + '|' + p.num] = 1; });
		nCol++;
	});

	// 行：阳极焊盘 y 相同 → In2 水平总线；每个阳极焊盘内打一个过孔
	const ROW_LAYER = o.rowLayer || 16;
	Object.keys(rows).forEach(function (net) {
		const ps = rows[net];
		if (ps.length < 2) return;
		let y = 0, xmin = 1e9, xmax = -1e9;
		ps.forEach(function (p) { y += p.y; if (p.x < xmin) xmin = p.x; if (p.x > xmax) xmax = p.x; });
		y = y / ps.length;
		const id = AI.G.net(net);
		const pre = ensure(net);
		// 过孔（焊盘内，20/12）
		ps.forEach(function (p) {
			AI.G.addVia(id, p.x, p.y, AI.drc.viaDia, 'MV');
			pre.vias.push({ x: p.x, y: p.y });
			pre.pads[p.comp + '|' + p.num] = 1;
			nVia++;
		});
		// 行同样逐段，端点落在每个阳极过孔上
		const sortedX = ps.slice().sort(function (a, b) { return a.x - b.x; });
		for (let k = 0; k + 1 < sortedX.length; k++) {
			const a = sortedX[k], b = sortedX[k + 1];
			const seg = { layer: ROW_LAYER, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
			AI.G.addTrack(id, seg.layer, seg.x1, seg.y1, seg.x2, seg.y2, w, 'M');
			pre.segs.push(seg);
			pre.cells = pre.cells.concat(AI.R._sampleCells(ROW_LAYER, seg.x1, seg.y1, seg.x2, seg.y2));
		}
		// 过孔把总线与各焊盘连起来
		ps.forEach(function (p) { pre.cells = pre.cells.concat(AI.R._sampleCells(ROW_LAYER, p.x, p.y, p.x, p.y)); });
		nRow++;
	});

	return { leds: leds.length, cols: nCol, rows: nRow, vias: nVia };
};

// 焊盘逃逸点：细间距/长条焊盘从「外端」再往外找一个可走的空格作为连接目标，
// 强制先径向出线再转弯，避免相邻引脚互相把出线口袋占死。
AI.R.padEscape = function (pad, comp) {
	const long = Math.max(pad.w, pad.h), short = Math.min(pad.w, pad.h);
	if (!comp || long <= short * 1.6) return null;
	const half = (long - short) / 2;
	// 出线方向 = 焊盘自身长轴方向 + 远离器件中心（SSOP/QFP 的引脚是径向排列的，
	// 用「相对器件中心的位移主导轴」判方向会把上下相邻引脚判成同行方向出线 → 撞邻居）
	const vertical = (pad.h >= pad.w);
	const sx = vertical ? 0 : (pad.x >= comp.x ? 1 : -1);
	const sy = vertical ? (pad.y >= comp.y ? 1 : -1) : 0;
	const baseX = pad.x + sx * half, baseY = pad.y + sy * half;
	const layer = pad.layers && pad.layers.length ? pad.layers[0] : 1;
	const L = AI.G.li[layer];
	for (let k = 0; k < 6; k++) {
		const dist = 10 + k * 5;
		const ex = baseX + sx * (short / 2 + dist);
		const ey = baseY + sy * (short / 2 + dist);
		const c = AI.G.cell(L, AI.G.ix(ex), AI.G.iy(ey));
		if (AI.G.mask[c] === 0) return { x: AI.G.ix(ex) * AI.G.PITCH, y: AI.G.iy(ey) * AI.G.PITCH, layer: layer, cell: c, sx: sx, sy: sy };
	}
	return null;
};

// 失败诊断：谁把这个焊盘封住了（按距离排序，且只看与焊盘同层的项目）
// 除了距离，还给出阻挡物的中心点与「从焊盘指向它」的方位（dx/dy）：
// 「被围死」的引脚光看距离分不清是「侧面邻居」还是「出口正前方」，修的时候方向才是关键。
AI.R.seal = function (netId, pad, radius) {
	const RR = radius || 40;
	const out = [];
	const padLayers = pad.layers || [1];
	for (let i = 0; i < AI.G.items.length; i++) {
		const it = AI.G.items[i];
		if (it.net === netId) continue;
		// 只统计「与该焊盘有公共层」的项目，否则内层走线会被误报成封堵
		let share = false;
		for (let k = 0; k < it.layers.length; k++) {
			if (padLayers.indexOf(it.layers[k]) >= 0) { share = true; break; }
		}
		if (!share) continue;
		const d = AI.dPointGeom(pad.x, pad.y, it.geom);
		if (d <= RR) {
			const g = it.geom;
			const cx = g.kind === 'circle' ? g.cx : (g.kind === 'seg' ? (g.x1 + g.x2) / 2 : (g.x0 + g.x1) / 2);
			const cy = g.kind === 'circle' ? g.cy : (g.kind === 'seg' ? (g.y1 + g.y2) / 2 : (g.y0 + g.y1) / 2);
			out.push({
				label: it.label, net: AI.G.netName[it.net] || ('#' + it.net), d: Math.round(d * 10) / 10,
				via: it.isVia, hole: it.hasHole,
				dx: Math.round((cx - pad.x) * 10) / 10, dy: Math.round((cy - pad.y) * 10) / 10
			});
		}
	}
	out.sort(function (a, b) { return a.d - b.d; });
	return out.slice(0, 10);
};

// 现场逃逸（v0.6，学内置黑盒）：某脚布线失败时，在焊盘外 20–50 mil 的空地上补一根
// 6 mil 短桩；能打孔就连一个 20/12 过孔（换层多一条路）。不换顺序、不放松间距、时钟网仍禁孔。
// 与 fanout/anchorAll 的区别：方向/长度是「布线时」按当前掩码选的，而不是布线前写死的。
AI.R.escapePad = function (netId, pad, width, opt) {
	const key = pad.comp + '|' + pad.num;
	if (AI.R.stubs[key + '#E']) return false;
	if (!pad.layers || pad.layers.length !== 1) return false;
	const layer = pad.layers[0];
	const Li = AI.G.li[layer];
	if (Li === undefined) return false;
	const clock = AI.R.isClockNet(pad.net);
	const w = Math.min(width || 6, 6);
	const need = AI.R.stubNeed();
	// 方向：长条焊盘先沿「长轴」出（内置引擎实测：0.635 mm 脚就是沿长轴直出 55–80 mil 再打孔），
	// 其余方向兜底。旧版固定从 [0,1] 起、半径 20–50，长 76 mil 的焊盘孔还落在焊盘边上 → 无效。
	const vertical = (pad.h >= pad.w);
	const dirs = vertical
		? [[0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0]]
		: [[1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1], [0, 1], [0, -1]];
	// 半径从「半长 + 17」起，覆盖 55–80 mil 的出线段
	const half = Math.max(pad.w, pad.h) / 2;
	const radii = [half + 17, half + 32, half + 47, 30, 45, 60, 75, 90];
	let best = null;
	for (let ri = 0; ri < radii.length && !best; ri++) {
		for (let k = 0; k < 8 && !best; k++) {
			const dx = dirs[k][0], dy = dirs[k][1];
			const r = radii[ri] / ((dx && dy) ? Math.SQRT2 : 1);
			const vx = Math.round((pad.x + dx * r) / AI.G.PITCH) * AI.G.PITCH;
			const vy = Math.round((pad.y + dy * r) / AI.G.PITCH) * AI.G.PITCH;
			if (!AI.R.viaEdgeOk(vx, vy)) continue;
			if (!AI.R.stubClear(netId, pad.x, pad.y, vx, vy, need, layer)) continue;
			const c = AI.G.cell(Li, AI.G.ix(vx), AI.G.iy(vy));
			if (!AI.G.passable(c, netId) && AI.G.copper[Li][c] !== netId) continue;
			let via = null;
			if (!clock && AI.G.viaOk(c, netId)) via = { x: vx, y: vy };
			best = { x: vx, y: vy, via: via };
		}
	}
	if (!best) return false;
	const stub = { layer: layer, x1: pad.x, y1: pad.y, x2: best.x, y2: best.y, net: pad.net, via: best.via, escaped: true };
	AI.R.stubs[key + '#E'] = stub;
	AI.G.addTrack(netId, layer, stub.x1, stub.y1, stub.x2, stub.y2, w, 'E');
	if (best.via) AI.G.addVia(netId, best.x, best.y, AI.drc.viaDia, 'EV');
	return true;
};

// 路径拉直（string pulling）：A* 在差分对距离场里会走出 5 mil 的小阶梯，
// 几何上绕远（实测 DM 876 mil vs DP 678 mil，差 198 mil，等长补不回来）。
// 这里在不穿越别人铜箔、且（成对时）不离开锚线走廊的前提下，把能直连的中间点跳掉。
AI.R.smoothPath = function (path, netId, fieldMax) {
	if (!path || path.length < 3) return path;
	const NX = AI.G.NX, NY = AI.G.NY;
	const pf = fieldMax ? AI.R.pf : null;
	function fieldOk(x, y) {
		if (!pf || !pf.D) return true;
		const ix = AI.G.ix(x), iy = AI.G.iy(y);
		return pf.D[iy * NX + ix] <= fieldMax;
	}
	function lineOk(a, b) {
		const A = AI.G.cellXY(a), B = AI.G.cellXY(b);
		if (A.li !== B.li) return false;
		const dx = B.x - A.x, dy = B.y - A.y;
		const len = Math.hypot(dx, dy);
		const n = Math.max(1, Math.ceil(len / 2));
		for (let k = 0; k <= n; k++) {
			const t = k / n;
			const x = A.x + dx * t, y = A.y + dy * t;
			const c = AI.G.cell(A.li, AI.G.ix(x), AI.G.iy(y));
			if (!AI.G.passable(c, netId)) return false;
			if (!fieldOk(x, y)) return false;
		}
		return true;
	}
	const out = [path[0]];
	let i = 0;
	while (i < path.length - 1) {
		let j = Math.min(path.length - 1, i + 80);
		for (; j > i + 1; j--) if (lineOk(path[i], path[j])) break;
		if (j <= i + 1) { out.push(path[i + 1]); i++; }
		else { out.push(path[j]); i = j; }
	}
	return out;
};

// 单网布通：返回 {net,width,pins,pinConnected,segs,vias,length,failed[]}
// 局部搜索包围盒：树 + 目标的 bbox 外扩 margin（mil）。树/目标可能上千格，抽样取值。
// 6 层 1.78M 格的板上，绝大多数连接只发生在 100–300 mil 内；限制搜索范围是最大的提速点。
AI.R.boxOf = function (cellsA, cellsB, marginMil) {
	const NX = AI.G.NX, NY = AI.G.NY, P = AI.G.PITCH;
	const m = Math.ceil((marginMil || 0) / P);
	let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
	function add(c) {
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		if (ix < x0) x0 = ix; if (ix > x1) x1 = ix;
		if (iy < y0) y0 = iy; if (iy > y1) y1 = iy;
	}
	const sA = Math.max(1, (cellsA.length / 500) | 0);
	for (let i = 0; i < cellsA.length; i += sA) add(cellsA[i]);
	const sB = Math.max(1, (cellsB.length / 500) | 0);
	for (let i = 0; i < cellsB.length; i += sB) add(cellsB[i]);
	if (x1 < 0) return null;
	return { ix0: Math.max(1, x0 - m), ix1: Math.min(NX - 2, x1 + m), iy0: Math.max(1, y0 - m), iy1: Math.min(NY - 2, y1 + m) };
};

AI.R.routeNet = function (model, netName, pads, compByDes, opt) {
	const o = opt || {};
	const budget = o.budget || 250000;
	const netId = AI.G.net(netName);
	const cls = AI.netClass(netName);
	const width = o.width || (AI.netWidth && AI.netWidth[netName]) || AI.classWidth[cls] || 6;
	const res = { net: netName, width: width, pins: pads.length, segs: [], vias: [], failed: [], length: 0 };
	// 矩阵预布的铜要一起写回板子（栅格里已登记，这里只记账）
	const pre = AI.R.pre[netName] || null;
	if (pre) {
		pre.segs.forEach(function (s) { s.w = s.w || width; res.segs.push(s); res.length += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1); });
		pre.vias.forEach(function (v) { res.vias.push(v); });
	}

	// 为这个网重建掩码（挡住所有别人的铜）
	AI.G.buildMasks(netId, width);

	// 每个焊盘的目标：焊盘自身的**全部**覆盖格（焊盘铜是同一电气节点）∪ 短桩端点格。
	// 旧版只把短桩端点当目标：一旦桩端被邻网的 `S:` 桩光晕围住，该引脚就永远 nopath，
	// 哪怕焊盘另一侧明明还有空格可进。焊盘铜本身可走（own-copper 豁免），按「焊盘全部格」
	// 建目标等价于「从焊盘任意一侧进入都算连上」，这是细间距出线的必要宽松度。
	function padCellsAll(p) {
		let cells = [];
		for (let k = 0; k < p.layers.length; k++) {
			const arr = AI.R.padCells(p, p.layers[k]);
			for (let q = 0; q < arr.length; q++) cells.push(arr[q]);
		}
		return cells;
	}
	const goals = pads.map(function (p) {
		const key = p.comp + '|' + p.num;
		const st = AI.R.stubs[key];
		const stE = AI.R.stubs[key + '#E'];
		let cells = padCellsAll(p);
		// 焊盘内逃逸孔：该点两层都通，任意层都能连上
		const pv = AI.R.extraVias[key];
		if (pv) {
			for (let L = 0; L < AI.G.layers.length; L++) cells.push(AI.G.cell(L, AI.G.ix(pv.x), AI.G.iy(pv.y)));
		}
		function addStubCells(s) {
			if (!s) return;
			if (s.via) {
				// 带过孔：贯穿所有层，任意层都能连上
				for (let L = 0; L < AI.G.layers.length; L++) cells.push(AI.G.cell(L, AI.G.ix(s.x2), AI.G.iy(s.y2)));
			} else {
				// 只有短桩：桩端那一个格（自身层）
				cells.push(AI.G.cell(AI.G.li[s.layer], AI.G.ix(s.x2), AI.G.iy(s.y2)));
			}
		}
		addStubCells(st);
		addStubCells(stE);
		if (!cells.length) cells = padCellsAll(p);
		return { pad: p, cells: cells, escape: null, stub: st, done: false };
	});

	// 逃逸短桩：焊盘中心 → 逃逸点（沿焊盘长轴向外，天然不撞邻居）
	function stubOf(g) {
		if (!g.escape) return null;
		return { layer: g.escape.layer, x1: g.pad.x, y1: g.pad.y, x2: g.escape.x, y2: g.escape.y };
	}
	function pushStub(g) {
		const s = stubOf(g);
		if (!s) return;
		s.w = width;                                  // v1.7：每段自带线宽（供 emit 与加粗用）
		res.segs.push(s);
		res.length += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
		AI.G.addTrack(netId, s.layer, s.x1, s.y1, s.x2, s.y2, width);
	}

	// 用第一个焊盘起树
	const treeMask = AI.R.treeMask, treeList = AI.R.treeList;
	treeMask.fill(0); treeList.length = 0;
	function addToTree(cells) {
		for (let i = 0; i < cells.length; i++) {
			const c = cells[i];
			if (!treeMask[c]) { treeMask[c] = 1; treeList.push(c); }
		}
	}
	if (pre && pre.cells.length) {
		// 预布总线已经在位：已连上的焊盘直接标记完成，树从总线开始
		goals.forEach(function (g) { if (pre.pads[g.pad.comp + '|' + g.pad.num]) g.done = true; });
		addToTree(pre.cells);
	} else {
		goals[0].done = true;
		addToTree(goals[0].cells);
	}

	// v1.7：45° 约束的桩端方向提示（起/终点格 → 方向索引）
	// 从短桩端向外走时，首段与桩同向或 ±45°；到达短桩端时，末段朝焊盘或 ±45°。
	// 否则桩与走线的接合处会留下 90° 拐角（Demo2 实测 5 处：I2C_SDA/SPI1_MOSI/SPI1_SCL/3.3V/GND）。
	function dirIdx(dx, dy) {
		if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return -1;
		const i = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
		return ((i % 8) + 8) % 8;
	}
	// 这些映射随每根走线增加而变化（新走线的端点也是后续连接的树端），所以每次 connect 之前刷新。
	function refreshDirs() {
		const sd = {}, gd = {};
		pads.forEach(function (p) {
			const key = p.comp + '|' + p.num;
			[AI.R.stubs[key], AI.R.stubs[key + '#E']].forEach(function (st) {
				if (!st) return;
				const du = dirIdx(st.x2 - st.x1, st.y2 - st.y1);
				if (du < 0) return;
				const ixc = AI.G.ix(st.x2), iyc = AI.G.iy(st.y2);
				const arr = st.via
					? AI.G.layers.map(function (L, idx) { return AI.G.cell(idx, ixc, iyc); })
					: [AI.G.cell(AI.G.li[st.layer], ixc, iyc)];
				arr.forEach(function (c) {
					if (sd[c] === undefined) sd[c] = du;
					if (gd[c] === undefined) gd[c] = (du + 4) % 8;
				});
			});
		});
		// 注：试过给「已有走线的端点」也加硬方向提示（新走线必须顺接）——Demo2 实测
		// pass2 从 0 失败变成 3 失败（UART4_RX/SWLED/GND 的脚 nopath），可布性受损；
		// 改成路由后处理倒角（AI.R.chamferCorners）来消掉这类 90° 接头，A* 不受限。
		AI.A.srcDirs = sd;
		AI.A.goalDirs = gd;
	}

	let remaining = goals.filter(function (g) { return !g.done; }).length;
	let guard = 0;
	while (remaining > 0 && guard++ < 200) {
		if (o.deadline && Date.now() > o.deadline) {
			for (let i = 0; i < goals.length; i++) if (!goals[i].done) { goals[i].done = true; res.failed.push(goals[i].pad.comp + '.' + goals[i].pad.num); }
			break;
		}
		// 选离当前树最近的未连焊盘（用锚点距离近似，够用且快）
		let bx = 0, by = 0, bn = 0, best = null, bestD = Infinity;
		for (let i = 0; i < goals.length; i++) { if (!goals[i].done) { bn++; } }
		for (let i = 0; i < goals.length; i++) {
			const g = goals[i];
			if (g.done) continue;
			let dmin = Infinity;
			for (let k = 0; k < treeList.length; k += 7) {   // 抽样，避免 O(n²)
				const t = AI.G.cellXY(treeList[k]);
				const tx = g.escape ? g.escape.x : g.pad.x, ty = g.escape ? g.escape.y : g.pad.y;
				const dx = t.x - tx, dy = t.y - ty;
				const d = dx * dx + dy * dy;
				if (d < dmin) dmin = d;
			}
			if (dmin < bestD) { bestD = dmin; best = g; }
		}
		if (!best) break;

		// 正向：从已布树出发连到该焊盘；失败则反向（从焊盘出发连到树）
		// viaCost：默认 25；时钟网 Infinity（禁孔）、差分对 400（尽量少孔）
		// v1.5：按网覆盖过孔代价（AI.netViaCost）。2 层板的 GND 应该"就近下底层"，
		// 用 5（远低于普通网 14/25），否则它会在顶层跟 SPI/USB 抢走廊（Demo2 实测主对 23.4 → 59.7）。
		const VC_T = o.netViaCost || AI.netViaCost || null;
		const VIA = (VC_T && VC_T[netName] !== undefined) ? VC_T[netName] : ((o.viaCost === undefined) ? 25 : o.viaCost);
		const BEND = (o.bendPenalty === undefined) ? 0.15 : o.bendPenalty;
		const connect = function (g, bud) {
			// 注：局部搜索包围盒（AI.R.boxOf + search 的 box 参数）已实现但先不启用——
			// 实测在 Demo 上没跑出预期收益（失败重试把省下的又吃回去了），留接口给下一轮配合
			// 双向 A* 一起用。
			AI.A.setGoal(g.cells);
			// 单个网的墙钟上限（v1.0，默认 40 s）：超过就按"没布通"返回，让调用方回到逐网 await 环。
			// 目的不是省时间，而是**界面不会假死**——一次扩展 60 万格要几分钟，单线程里就是不刷新。
			const NDL = (o.netDeadlineMs === undefined) ? 40000 : o.netDeadlineMs;
			AI.A.deadlineAt = NDL ? (Date.now() + NDL) : 0;
			// 双向优先（opt-in）：成功就直接用；失败再走原来的「正向 → 反向」两遍单向搜索，
			// 判定逻辑一个字没改，所以「布不通」的结论仍然来自单向版。
			if (AI.A.bi) {
				const pb = AI.A.searchBi(netId, treeList, g.cells, bud, VIA, BEND, null);
				if (pb) { AI.A.deadlineAt = 0; return { path: pb, reversed: false }; }
			}
			let p = AI.A.search(netId, null, treeList, bud, VIA, BEND, g.cells, null);
			if (p) { AI.A.deadlineAt = 0; return { path: p, reversed: false }; }
			AI.A.setGoal(treeList);
			p = AI.A.search(netId, null, g.cells, bud, VIA, BEND, treeList, null);
			AI.A.deadlineAt = 0;
			return p ? { path: p, reversed: true } : null;
		};
		refreshDirs();                    // v1.7：按当前树/走线/短桩刷新桩端与走线端点方向提示
		let r0 = connect(best, budget);
		// v1.6 修复「segs=0 且不报失败」的静默跳过（实测会漏网）：
		// 起点树里已经含有该焊盘的目标格时，A* 第一下就判命中 → path 只有 1 个节点 →
		// pathToRoute 返回 0 段 0 孔，既不算失败也不落铜。而这种"已连通"往往是**短桩铜**：
		// $1N144 两脚的 fanout 桩沿「远离本器件另一脚」的方向打，恰好都指向对方，
		// 端点双双吸附到同一格 (300,880)（各 30.34 mil，端点外仍有 28.8 mil 空档没到对面焊盘）→
		// 栅格里被桩"接上"，随后 reclaimStubs 又按「没被布线路径用到」把两个桩回收 → 板上就是 2 条 No Connection。
		// 判据（分两种，别一刀切）：
		//  · 树覆盖的是**本焊盘自己的铜格** → 真有铜进到焊盘里，确实已连通 → 保持原行为（只在 res 里记一笔）；
		//  · 树覆盖的是**桩端格**（焊盘外） → 只是两个短桩在栅格里"碰头" → 剔掉这些格重搜一次，补上真铜。
		if (r0) {
			const pr0 = AI.R.pathToRoute(r0.path);
			if (!pr0.segs.length && !pr0.vias.length) {
				const own = {};
				const ownCells = padCellsAll(best.pad);
				for (let ci = 0; ci < ownCells.length; ci++) own[ownCells[ci]] = 1;
				let bridge = false;
				for (let ci = 0; ci < best.cells.length; ci++) {
					const cc = best.cells[ci];
					if (treeMask[cc] && !own[cc]) { bridge = true; break; }
				}
				if (!bridge) {
					res.degenerateKept = (res.degenerateKept || 0) + 1;
				} else {
					const kept = [];
					for (let ci = 0; ci < best.cells.length; ci++) {
						if (!treeMask[best.cells[ci]]) kept.push(best.cells[ci]);
					}
					if (kept.length) {
						res.degenerateFixed = (res.degenerateFixed || 0) + 1;
						res.degenerateNets = res.degenerateNets || {};
						res.degenerateNets[netName] = (res.degenerateNets[netName] || 0) + 1;
						best.cells = kept;
						r0 = connect(best, budget);
					} else {
						res.degenerateKept = (res.degenerateKept || 0) + 1;
					}
				}
			}
		}
		if (!r0 && o.escape) {
			// v0.6 现场逃逸（opt-in）：给这一网还没连上的焊盘各试一次「焊盘外 20–50 mil 短桩 + 过孔」，
			// 补上后重试一次。成功就走正常落线流程；失败才计 failed（顺序/间距/时钟约束不变）。
			let added = 0;
			for (let gi = 0; gi < goals.length; gi++) {
				const g2 = goals[gi];
				if (g2.done) continue;
				const k2 = g2.pad.comp + '|' + g2.pad.num;
				if (AI.R.stubs[k2 + '#E']) continue;
				if (!AI.R.escapePad(netId, g2.pad, width, o)) continue;
				added++;
				const s2 = AI.R.stubs[k2 + '#E'];
				if (s2.via) {
					for (let L = 0; L < AI.G.layers.length; L++) g2.cells.push(AI.G.cell(L, AI.G.ix(s2.x2), AI.G.iy(s2.y2)));
				} else {
					g2.cells.push(AI.G.cell(AI.G.li[s2.layer], AI.G.ix(s2.x2), AI.G.iy(s2.y2)));
				}
			}
			if (added) {
				res.escapeTried = (res.escapeTried || 0) + added;
				// 逃逸桩已经把口打开了，重试给个小预算就够；给满预算等于再烧一遍
				r0 = connect(best, Math.min(budget, 300000));
			}
		}
		if (!r0) {
			best.done = true;
			let reason = 'nopath';
			if (!best.cells.length) reason = 'nogoal';
			else if (AI.A.expanded >= budget) reason = 'budget';
			res.failed.push(best.pad.comp + '.' + best.pad.num);
			(res.failDetail = res.failDetail || []).push({
				pad: best.pad.comp + '.' + best.pad.num, reason: reason, cells: best.cells.length,
				expanded: AI.A.expanded, at: [Math.round(best.pad.x), Math.round(best.pad.y)],
				seal: AI.R.seal(netId, best.pad, 45)
			});
			remaining--;
			continue;
		}
		if (r0.reversed) res.reversed = (res.reversed || 0) + 1;
		// 成对布 B 时 AI.R.pf 指向 A 的距离场：拉直时不许离开走廊（fieldMax=40 mil）
		// v1.7：45° 约束开启时不做 string-pulling（拉直会造出任意角度，破坏 45° 规则）
		const path = (o.smooth && !AI.A.angle45) ? AI.R.smoothPath(r0.path, netId, AI.R.pf ? 40 : 0) : r0.path;
		const rr = AI.R.pathToRoute(path);
		for (let i = 0; i < rr.segs.length; i++) {
			const s = rr.segs[i];
			s.w = width;                              // v1.7：每段自带线宽
			res.segs.push(s);
			res.length += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
			AI.G.addTrack(netId, s.layer, s.x1, s.y1, s.x2, s.y2, width);
		}
		for (let i = 0; i < rr.vias.length; i++) {
			const v = rr.vias[i];
			res.vias.push(v);
			AI.G.addVia(netId, v.x, v.y, AI.drc.viaDia);
		}
		addToTree(path);
		addToTree(best.cells);      // 焊盘铜整块并入树：后续引脚可从该焊盘任意一侧进出
		best.done = true;
		remaining--;
	}
	res.connected = res.pins - res.failed.length;
	// 焊盘内逃逸孔也要落到板上（同一网多个焊盘只记一次）
	const seen = {};
	for (let i = 0; i < pads.length; i++) {
		const key = pads[i].comp + '|' + pads[i].num;
		const pv = AI.R.extraVias[key];
		if (pv && !seen[key]) { seen[key] = 1; res.vias.push({ x: pv.x, y: pv.y }); }
	}
	return res;
};

// rip-up & reroute：按 seal 找出抢占者，拆掉双方的布线铜，先布失败网再布抢占者
AI.R.ripUp = async function (model, out, compByDes, byNet, opt) {
	const byName = {};
	out.routes.forEach(function (r) { byName[r.net] = r; });
	let attempts = 0, fixed = 0;
	for (let pass = 0; pass < 3; pass++) {
	if (opt && opt.deadline && Date.now() > opt.deadline) break;
	const failed = out.routes.filter(function (r) { return r.failed.length; })
		.map(function (r) { return r.net; })
		.filter(function (n) { return !AI.R.isPairNet(n); });     // 差分对整体保留，不单独拆
	if (!failed.length) break;
	for (let i = 0; i < failed.length && attempts < 16; i++) {
		if (opt && opt.deadline && Date.now() > opt.deadline) break;
		const F = failed[i];
		const rF = byName[F];
		if (!rF || !rF.failDetail || !rF.failDetail.length) continue;
		const blockers = [];
		rF.failDetail.forEach(function (fd) {
			(fd.seal || []).slice(0, 5).forEach(function (s) {
				const nm = s.net;
				if (!nm || nm === F || nm === 'GND' || String(nm).charAt(0) === '#') return;
				if (!byNet[nm]) return;
				if (blockers.indexOf(nm) < 0) blockers.push(nm);
			});
		});
		if (!blockers.length) continue;
		attempts++;
		AI.G.removeRouted(F);
		blockers.forEach(function (b) { AI.G.removeRouted(b); });
		// 先让被挡的网抢位置，再重布抢占者（差分对整对重布，时钟网仍禁孔）
		byName[F] = AI.R.routeOne(model, F, byNet[F], compByDes, opt);
		blockers.forEach(function (b) { AI.R.reseat(model, b, byName, byNet, compByDes, opt); });
		if (!byName[F].failed.length) fixed++;
		// 心跳（v1.1）：rip-up 一次几十秒，不写进度外面就看着像卡死；这里每修完一个网就报一次
		if (opt && opt.onStep) {
			try { await opt.onStep({ phase: 'ripup', pass: pass + 1, net: F, blockers: blockers.length, fixed: fixed, attempts: attempts, failedLeft: out.routes.length ? 0 : 0, t: Date.now() }); } catch (e) { }
		}
	}
	}
	out.routes = Object.keys(byName).map(function (k) { return byName[k]; });
	let segs = 0, vias = 0, len = 0, fp = 0;
	out.routes.forEach(function (r) { segs += r.segs.length; vias += r.vias.length; len += r.length; fp += r.failed.length; });
	out.stats.segs = segs; out.stats.vias = vias; out.stats.length = Math.round(len); out.stats.failedPins = fp;
	out.stats.ripUp = { attempts: attempts, fixed: fixed };
	out.log = out.routes.map(function (r) {
		return { net: r.net, pins: r.pins, fail: r.failed.length, segs: r.segs.length, vias: r.vias.length, len: Math.round(r.length) };
	});
	return out.stats.ripUp;
};

// 网络排序。两种模式（由 build profile / 变体切换）：
//   signal（默认，2026-12-12 结论）：时钟 → 差分 → 高速/控制 → 电源 → 低速 → GND
//   legacy：旧顺序（电源优先、USB 靠后、ctrl 需 boost）
AI.R.priorityMode = 'signal';
AI.R.priority = function (name) {
	if (name === 'GND') return 999;
	const cls = AI.netClass(name);
	if (AI.R.priorityMode === 'legacy') {
		if (AI.R.boostCtrl && cls === 'ctrl') return 6;
		if (name === 'SWDIO' || name === 'SWCLK') return 8;
		if (name === 'NRST') return 9;
		if (name === 'VBUS') return 10;
		if (name === '3V3' || name === '3.3V' || name === 'VBAT') return 12;
		if (name === '+5V') return 14;
		if (cls === 'usb') return 20;
		if (/^(U1_COM|U2_COM)/.test(name)) return 25;
		if (cls === 'matrix') return 30;
		return 40;
	}
	// signal-first：约束最强、最不可替代的先布
	if (cls === 'clock') return 5;
	if (cls === 'usb') return 6;
	if (cls === 'ctrl') return 8;
	if (cls === 'power') return 12;
	if (cls === 'rails') return 14;
	if (cls === 'matrix') return 30;
	return 40;
};

// 拆掉「别的网」在半径内的 fanout 过孔（保留其 6 mil 短桩；把 stub.via 置空 → 该脚目标回到桩端格）。
// 细间距器件互相挨着时，相邻脚预打的排孔会把自己的出线口围成栅栏，而 S:/SV: 是不参与 removeRouted 的。
AI.R.ripFanoutVias = function (nets, cx, cy, R) {
	const removed = [];
	for (let i = 0; i < AI.G.items.length; i++) {
		const it = AI.G.items[i], l = it.label || '';
		if (l.indexOf('SV:') !== 0) continue;
		if (nets.indexOf(l.slice(3)) < 0) continue;
		if (AI.dPointGeom(cx, cy, it.geom) > R) continue;
		removed.push({ net: l.slice(3), x: it.geom.cx, y: it.geom.cy, label: l });
	}
	if (!removed.length) return removed;
	const key = {};
	removed.forEach(function (r) { key[r.label + '@' + r.x + ',' + r.y] = 1; });
	AI.G.items = AI.G.items.filter(function (it) {
		const l = it.label || '';
		if (l.indexOf('SV:') !== 0 || it.geom.kind !== 'circle') return true;
		return !key[l + '@' + it.geom.cx + ',' + it.geom.cy];
	});
	Object.keys(AI.R.stubs).forEach(function (k) {
		const st = AI.R.stubs[k];
		if (!st.via) return;
		for (let i = 0; i < removed.length; i++) {
			if (removed[i].net === st.net && Math.abs(removed[i].x - st.via.x) < 0.01 && Math.abs(removed[i].y - st.via.y) < 0.01) {
				st.via = null; st.viaRemoved = { x: removed[i].x, y: removed[i].y };
				break;
			}
		}
	});
	AI.G.rebuildStatic();
	return removed;
};
AI.R.restoreFanoutVias = function (removed) {
	for (let i = 0; i < removed.length; i++) {
		const r = removed[i];
		AI.G.addVia(AI.G.net(r.net), r.x, r.y, AI.drc.viaDia, 'SV');
		Object.keys(AI.R.stubs).forEach(function (k) {
			const st = AI.R.stubs[k];
			if (st.net !== r.net || st.via) return;
			if (Math.abs(st.x2 - r.x) < 0.01 && Math.abs(st.y2 - r.y) < 0.01 && st.viaRemoved) { st.via = { x: r.x, y: r.y }; delete st.viaRemoved; }
		});
	}
};

// 空间局部 rip-up 修复：对每个仍未连通的焊盘，把它 R 半径内「别人的布线铜」全部拆掉，
// 先补这一根，再按原优先级把被拆的网重布。只有「总失败数严格下降」才保留，否则整体回退。
// 与 AI.R.ripUp 的区别：老版按 seal 的 top-5 猜抢占者（只拆一个方向最近的几条），
// 而这里按「焊盘周围一圈」精确拆干净——细间距引脚被围死时，猜是猜不准的。
AI.R.repairPass = async function (model, out, compByDes, byNet, opt) {
	const o = opt || {};
	const RAD = o.repairRadius || 130;
	const byName = {};
	out.routes.forEach(function (r) { byName[r.net] = r; });
	const order = out.routes.map(function (r) { return r.net; });
	const rank = {};
	order.forEach(function (n, i) { rank[n] = i; });
	function totalFailed() { let n = 0; Object.keys(byName).forEach(function (k) { n += byName[k].failed.length; }); return n; }
	function reroute(nets) {
		const done = {};
		nets.slice().sort(function (a, b) { return (rank[a] === undefined ? 1e9 : rank[a]) - (rank[b] === undefined ? 1e9 : rank[b]); })
			.forEach(function (nm) {
				if (done[nm]) return;                                  // 成对网已经随对端布过
				const pp = AI.R.pairOfNet(nm);
				if (pp) { done[pp[0]] = 1; done[pp[1]] = 1; } else done[nm] = 1;
				AI.R.reseat(model, nm, byName, byNet, compByDes, o);
			});
	}
	let attempts = 0, fixed = 0;
	const PASSES = o.repairPasses || 3;
	for (let pass = 0; pass < PASSES; pass++) {
		if (o.deadline && Date.now() > o.deadline) break;
		const list = [];
		Object.keys(byName).forEach(function (nm) {
			byName[nm].failed.forEach(function (pk) { list.push({ net: nm, key: pk }); });
		});
		if (!list.length) break;
		for (let i = 0; i < list.length; i++) {
			const F = list[i], key = F.key;
			if (byName[F.net].failed.indexOf(key) < 0) continue;      // 本轮已被修好
			const pad = (byNet[F.net] || []).filter(function (p) { return p.comp + '.' + p.num === key; })[0];
			if (!pad) continue;
			// 焊盘周围 RAD 内、属于别的网的「布线铜」（R:/RV:）→ 拆
			const victims = [];
			for (let k = 0; k < AI.G.items.length; k++) {
				const it = AI.G.items[k], l = it.label || '';
				if (l.indexOf('R:') !== 0 && l.indexOf('RV:') !== 0) continue;
				const nm = l.slice(l.indexOf(':') + 1);
				if (nm === F.net) continue;
				if (AI.dPointGeom(pad.x, pad.y, it.geom) > RAD) continue;
				if (victims.indexOf(nm) < 0) victims.push(nm);
			}
			if (!victims.length) {
				// 没有可拆的布线铜：试试「焊盘内逃逸孔」+ 重布本网
				const netId0 = AI.G.net(F.net);
				if (!AI.R.tryPadVia(netId0, pad)) continue;
				attempts++;
				const beforeV = totalFailed();
				AI.G.removeRouted(F.net);
				AI.R.reseat(model, F.net, byName, byNet, compByDes, o);
				if (totalFailed() >= beforeV) {
					AI.G.removeItemByLabel('PV:' + key);
					delete AI.R.extraVias[key];
					AI.G.removeRouted(F.net);
					AI.R.reseat(model, F.net, byName, byNet, compByDes, o);
				} else fixed++;
				continue;
			}
			attempts++;
			const before = totalFailed();
			AI.G.removeRouted(F.net);
			victims.forEach(function (nm) { AI.G.removeRouted(nm); });
			// 顺便把它周围的 fanout 排孔也清掉（栅栏型封锁只有这一步能解）
			const rippedVias = AI.R.ripFanoutVias(victims, pad.x, pad.y, RAD);
			// 顺便给它打个逃逸孔（若还没打）
			const padViaAdded = AI.R.tryPadVia(AI.G.net(F.net), pad);
			AI.R.reseat(model, F.net, byName, byNet, compByDes, o);
			reroute(victims);
			if (totalFailed() >= before) {
				// 没改善 → 整体回退（把这些网全拆了按原顺序重布，结果回到修复前）
				AI.G.removeRouted(F.net);
				victims.forEach(function (nm) { AI.G.removeRouted(nm); });
				if (padViaAdded) {
					AI.G.removeItemByLabel('PV:' + key);
					delete AI.R.extraVias[key];
				}
				AI.R.restoreFanoutVias(rippedVias);
				reroute([F.net].concat(victims));
			} else fixed++;
			// 心跳（v1.1）：repair 每一刀都可能是几十秒，必须让外面看得见
			if (o && o.onStep) {
				try { await o.onStep({ phase: 'repair', net: F.net, victims: victims.length, fixed: fixed, attempts: attempts, t: Date.now() }); } catch (e) { }
			}
		}
	}
	let segs = 0, vias = 0, len = 0, fp = 0;
	Object.keys(byName).forEach(function (k) {
		const r = byName[k];
		segs += r.segs.length; vias += r.vias.length; len += r.length; fp += r.failed.length;
	});
	out.routes = order.map(function (n) { return byName[n]; }).filter(Boolean);
	out.stats.segs = segs; out.stats.vias = vias; out.stats.length = Math.round(len); out.stats.failedPins = fp;
	out.stats.repair = { attempts: attempts, fixed: fixed };
	out.log = out.routes.map(function (r) {
		return { net: r.net, pins: r.pins, fail: r.failed.length, segs: r.segs.length, vias: r.vias.length, len: Math.round(r.length) };
	});
	return out.stats.repair;
};

// 回收「未被路径使用」的锚点桩：一端在焊盘、另一端 degree=1 的死铜。
// 判据：桩远端 (x2,y2) 必须被同网、同层的 route seg / via / pad 接住；带 via 的 fanout 桩一律保留。
// 必须在等长/落板之前调用；否则死桩会被计入长度，也会被 emit 写到板上。
AI.R.reclaimStubs = function (model, out) {
	const stubs = AI.R.stubs || {};
	const keys = Object.keys(stubs);
	out.stats = out.stats || {};
	if (!keys.length) { out.stats.reclaimedStubs = 0; out.stats.stubsKept = 0; return 0; }
	const segs = [], vias = [];
	(out.routes || []).forEach(function (r) {
		(r.segs || []).forEach(function (s) {
			segs.push({ net: r.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
		});
		(r.vias || []).forEach(function (v) { vias.push({ net: r.net, x: v.x, y: v.y }); });
	});
	function dPointSeg(px, py, s) {
		const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
		const L2 = dx * dx + dy * dy;
		let t = L2 ? ((px - s.x1) * dx + (py - s.y1) * dy) / L2 : 0;
		t = Math.max(0, Math.min(1, t));
		const qx = s.x1 + t * dx, qy = s.y1 + t * dy;
		return Math.sqrt((px - qx) * (px - qx) + (py - qy) * (py - qy));
	}
	function onPad(x, y, net, layer) {
		for (let i = 0; i < model.pads.length; i++) {
			const p = model.pads[i];
			if (p.net !== net) continue;
			if (!p.layers || p.layers.indexOf(layer) < 0) continue;
			const g = AI.padGeom(p, layer);
			if (g && AI.dPointGeom(x, y, g) <= 0.75) return true;
		}
		return false;
	}
	function used(st) {
		if (st.via) return true;                       // fanout 过孔：桩端已是真实铜
		const x = st.x2, y = st.y2, net = st.net, layer = st.layer;
		for (let i = 0; i < segs.length; i++) {
			const s = segs[i];
			if (s.net !== net || s.layer !== layer) continue;
			if (dPointSeg(x, y, s) <= 0.75) return true;
		}
		for (let i = 0; i < vias.length; i++) {
			const v = vias[i];
			if (v.net !== net) continue;
			if (Math.hypot(v.x - x, v.y - y) <= 0.75) return true;
		}
		return onPad(x, y, net, layer);
	}
	let reclaimed = 0, kept = 0;
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		const st = stubs[k];
		if (used(st)) kept++;
		else { delete stubs[k]; reclaimed++; }
	}
	out.stats.reclaimedStubs = reclaimed;
	out.stats.stubsKept = kept;
	return reclaimed;
};

// ---- pair-aware：锚线距离场 + 成对布线 ----
// 为什么不能用「两个独立网布完再事后蛇形」：那样只保证长度，不保证成对
// ——Demo2 实测 DP/DM 长度差 2.5 mil，空间平均最近距离 135 mil，各 2 孔。
// 做法：先布 A（高 viaCost），把 A 的铜变成 2D 距离场；布 B 时对「离 A 远」的格加代价、
// 对「换到另一层」重罚 +200，B 就会贴着 A 走同一层。
AI.R.pairField = function (segs, layer, cap) {
	const NX = AI.G.NX, NY = AI.G.NY, P = AI.G.PITCH;
	const pr = AI.pairRoute || {};
	const CAP = (cap === undefined || cap === null) ? (pr.cap === undefined ? 150 : pr.cap) : cap;
	const sat = CAP + 2 * P;
	const cells2D = NX * NY;
	const D = new Float32Array(cells2D);
	D.fill(sat);
	const Li = (layer === undefined || layer === null) ? undefined : AI.G.li[layer];
	let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
	(segs || []).forEach(function (s) {
		if (Li !== undefined && AI.G.li[s.layer] !== Li) return;
		const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
		const n = Math.max(1, Math.ceil(len / (P * 0.4)));
		for (let k = 0; k <= n; k++) {
			const t = k / n;
			const ix = AI.G.ix(s.x1 + (s.x2 - s.x1) * t), iy = AI.G.iy(s.y1 + (s.y2 - s.y1) * t);
			D[iy * NX + ix] = 0;
			if (ix < x0) x0 = ix; if (ix > x1) x1 = ix;
			if (iy < y0) y0 = iy; if (iy > y1) y1 = iy;
		}
	});
	if (x1 < 0) return { D: D, cap: CAP, layer: layer, empty: true, NX: NX, NY: NY };
	const m = Math.ceil(CAP / P) + 2;
	const bx0 = Math.max(1, x0 - m), bx1 = Math.min(NX - 2, x1 + m);
	const by0 = Math.max(1, y0 - m), by1 = Math.min(NY - 2, y1 + m);
	const D1 = 1, D2 = 1.41421356;
	// chamfer 距离变换（前向 + 后向两遍；比 BFS 快、误差 <2%）
	for (let iy = by0; iy <= by1; iy++) {
		for (let ix = bx0; ix <= bx1; ix++) {
			const i = iy * NX + ix;
			if (D[i] === 0) continue;
			let v = D[i];
			if (ix > bx0) v = Math.min(v, D[i - 1] + D1);
			if (iy > by0) {
				v = Math.min(v, D[i - NX] + D1);
				if (ix > bx0) v = Math.min(v, D[i - NX - 1] + D2);
				if (ix < bx1) v = Math.min(v, D[i - NX + 1] + D2);
			}
			D[i] = v;
		}
	}
	for (let iy = by1; iy >= by0; iy--) {
		for (let ix = bx1; ix >= bx0; ix--) {
			const i = iy * NX + ix;
			if (D[i] === 0) continue;
			let v = D[i];
			if (ix < bx1) v = Math.min(v, D[i + 1] + D1);
			if (iy < by1) {
				v = Math.min(v, D[i + NX] + D1);
				if (ix < bx1) v = Math.min(v, D[i + NX + 1] + D2);
				if (ix > bx0) v = Math.min(v, D[i + NX - 1] + D2);
			}
			D[i] = v;
		}
	}
	for (let i = 0; i < cells2D; i++) { D[i] *= P; if (D[i] > sat * P) D[i] = sat * P; }
	return { D: D, cap: CAP, layer: layer, NX: NX, NY: NY, bbox: [bx0, bx1, by0, by1] };
};

// 把距离场编译成「按格」的额外代价表：同层 near×min(d,dmax)；异层固定 +200；再叠加「偏好层」偏置
AI.R.pairPenaltyArr = function (pf, opt) {
	const o = opt || {};
	const NX = AI.G.NX, NY = AI.G.NY, N = AI.G.N;
	const A = new Float32Array(N);
	const near = (o.near === undefined) ? ((AI.pairRoute && AI.pairRoute.near !== undefined) ? AI.pairRoute.near : 0.35) : o.near;
	const farCost = (o.layerCost === undefined) ? 200 : o.layerCost;
	const dmax = (o.dmax === undefined) ? ((AI.pairRoute && AI.pairRoute.dmax !== undefined) ? AI.pairRoute.dmax : 30) : o.dmax;
	const prefer = (o.preferLayer === undefined) ? ((AI.pairRoute && AI.pairRoute.preferLayer !== undefined) ? AI.pairRoute.preferLayer : null) : o.preferLayer;
	const bias = (o.layerBias === undefined) ? ((AI.pairRoute && AI.pairRoute.layerBias !== undefined) ? AI.pairRoute.layerBias : 3) : o.layerBias;
	const cells2D = NX * NY;
	for (let L = 0; L < AI.G.layers.length; L++) {
		const base = L * cells2D;
		const other = (pf && pf.layer !== undefined && pf.layer !== null) && (AI.G.layers[L] !== pf.layer);
		const notPrefer = (prefer !== null && prefer !== undefined) && (AI.G.layers[L] !== prefer);
		const add = notPrefer ? bias : 0;
		for (let i = 0; i < cells2D; i++) {
			let v;
			if (!pf || pf.empty) v = 0;
			else if (other) v = farCost;
			else v = near * Math.min(pf.D[i], dmax);
			A[base + i] = v + add;
		}
	}
	return A;
};

// ---- 长度感知成对布（v0.8）：A 的折线平移成 B 的「等长通道」----
// v0.7 的 B 只受距离场吸引，会贴着障碍被挤成 5 mil 阶梯：真实路径 DM 876.4 vs DP 677.9（+198.5）。
// 平移一条 A 的折线，长度天然等于 A；B 的 A* 只负责「撞到别的铜时局部让开」。
// 映射：通道 = A 的点 + v(t)，v 在两端偏移 v1/v2 之间按弧长线性插值（焊盘间距通常不等距）。
AI.R.orderPath = function (segs) {
	const key = function (x, y) { return Math.round(x * 10) + ',' + Math.round(y * 10); };
	const nodes = {};
	(segs || []).forEach(function (s, i) {
		const a = key(s.x1, s.y1), b = key(s.x2, s.y2);
		(nodes[a] = nodes[a] || []).push(i);
		(nodes[b] = nodes[b] || []).push(i);
	});
	const used = {};
	let start = null;
	for (const k in nodes) if (nodes[k].length === 1) { start = k; break; }
	if (start === null) for (const k in nodes) { start = k; break; }
	if (start === null) return [];
	const pts = [];
	let cur = start, guard = 0;
	while (guard++ < 5000) {
		const list = (nodes[cur] || []).filter(function (i) { return !used[i]; });
		if (!list.length) break;
		const s = segs[list[0]];
		used[list[0]] = 1;
		const aIsCur = key(s.x1, s.y1) === cur;
		const p0 = aIsCur ? { x: s.x1, y: s.y1 } : { x: s.x2, y: s.y2 };
		const p1 = aIsCur ? { x: s.x2, y: s.y2 } : { x: s.x1, y: s.y1 };
		if (!pts.length) pts.push({ x: p0.x, y: p0.y, layer: s.layer });
		pts.push({ x: p1.x, y: p1.y, layer: s.layer });
		cur = key(p1.x, p1.y);
	}
	return pts;
};

// 用 A 的折线 + 两端焊盘偏移，生成 B 的通道折线（带层）
AI.R.buildGuide = function (rA, padsA, padsB, opt) {
	const o = opt || {};
	const pr = AI.pairRoute || {};
	const pts = AI.R.orderPath(rA.segs);
	if (!pts || pts.length < 2) return { ok: false, why: 'path-empty' };
	const n = pts.length;
	function nearest(list, x, y) {
		let best = null, bd = Infinity;
		(list || []).forEach(function (p) {
			const d = Math.hypot(p.x - x, p.y - y);
			if (d < bd) { bd = d; best = p; }
		});
		return best;
	}
	function stubEndOf(p) {
		// 用焊盘中心当通道端点：fanout 短桩的朝向可能正好背离通道（实测 USB_DM 的桩端
		// 离 A 起点 70 mil，按桩端做端点会把整条通道带偏）。焊盘铜本身是 A* 的目标格。
		return { x: p.x, y: p.y };
	}
	const p0 = pts[0], pN = pts[n - 1];
	const padB0 = nearest(padsB, p0.x, p0.y), padBN = nearest(padsB, pN.x, pN.y);
	if (!padB0 || !padBN || padB0 === padBN) return { ok: false, why: 'b-pads' };
	const u0 = stubEndOf(padB0), uN = stubEndOf(padBN);
	const v1x = u0.x - p0.x, v1y = u0.y - p0.y;
	const v2x = uN.x - pN.x, v2y = uN.y - pN.y;
	// 偏移过大说明两端焊盘不平行（不是一条通道），不要硬套
	if (Math.hypot(v1x, v1y) > 80 || Math.hypot(v2x, v2y) > 80) {
		return { ok: false, why: 'offset-big:' + Math.round(Math.hypot(v1x, v1y)) + '/' + Math.round(Math.hypot(v2x, v2y)) };
	}
	// 累计弧长
	const S0 = [0];
	for (let i = 1; i < n; i++) S0.push(S0[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
	const total = S0[n - 1] || 1;
	// 加密：长段至少每 20 mil 一个点。否则「端部渐变」会把整条 268 mil 的长段
	// 从 miter 点直接连到焊盘，通道中段偏离 A 60 mil（实测 avgDist 60.6）。
	const dens = [];
	for (let i = 0; i < n - 1; i++) {
		const a = pts[i], b = pts[i + 1];
		const L = Math.hypot(b.x - a.x, b.y - a.y);
		const k = Math.max(1, Math.ceil(L / 20));
		const lay = pts[i + 1].layer;          // orderPath 把层记在「段终点」上
		for (let j = 0; j < k; j++) {
			const t = j / k;
			dens.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, layer: lay });
		}
	}
	dens.push({ x: pts[n - 1].x, y: pts[n - 1].y, layer: pts[n - 1].layer });
	const m2 = dens.length;
	const S = [0];
	for (let i = 1; i < m2; i++) S.push(S[i - 1] + Math.hypot(dens[i].x - dens[i - 1].x, dens[i].y - dens[i - 1].y));
	// 目标间距：焊盘间距（34–40 mil）比铜箔间距（27 mil）大，纯平移会让 B 全程离 A 35+ mil。
	// 所以通道 = A 的「等距法向偏移」（miter 连接），两端渐变回焊盘，B 的 A* 只补最后几十 mil。
	const gap = (o.gap !== undefined) ? o.gap : ((pr.gap === undefined) ? 27 : pr.gap);
	function tangentAt(i) {
		const a = dens[Math.max(0, i - 1)], b = dens[Math.min(m2 - 1, i + 1)];
		const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
		return { x: dx / L, y: dy / L };
	}
	const mi = Math.floor(m2 / 2), tmid = tangentAt(mi);
	const nmid = { x: -tmid.y, y: tmid.x };
	const aMid = dens[Math.floor(m2 / 2)], bMid = { x: (u0.x + uN.x) / 2, y: (u0.y + uN.y) / 2 };
	const side = (((bMid.x - aMid.x) * nmid.x + (bMid.y - aMid.y) * nmid.y) >= 0) ? 1 : -1;
	// 每段的单位法向（指向 B 那一侧）
	const segN = [];
	for (let i = 0; i < m2 - 1; i++) {
		const dx = dens[i + 1].x - dens[i].x, dy = dens[i + 1].y - dens[i].y, L = Math.hypot(dx, dy) || 1;
		segN.push({ nx: -dy / L * side, ny: dx / L * side });
	}
	const gp = [];
	const ramp = (o.ramp !== undefined) ? o.ramp : 45;
	for (let i = 0; i < m2; i++) {
		let nx, ny;
		if (i === 0) { nx = segN[0].nx; ny = segN[0].ny; }
		else if (i === m2 - 1) { nx = segN[m2 - 2].nx; ny = segN[m2 - 2].ny; }
		else {
			const a = segN[i - 1], b = segN[i];
			const k = 1 + (a.nx * b.nx + a.ny * b.ny);
			if (k < 0.25) { nx = b.nx; ny = b.ny; }            // 急转：退化成 bevel，避免 miter 尖刺
			else { nx = (a.nx + b.nx) / k; ny = (a.ny + b.ny) / k; }
			const ml = Math.hypot(nx, ny);
			if (ml > 2) { nx = nx / ml * 2; ny = ny / ml * 2; }  // miter 长度上限 2×gap
		}
		// 两端渐变回「焊盘偏移」，让 B 的 A* 不用再补长连接段
		const w = Math.max(0, Math.min(1, Math.min(S[i], total - S[i]) / ramp));
		const f = S[i] / total;
		const px = v1x * (1 - f) + v2x * f, py = v1y * (1 - f) + v2y * f;
		const ox = w * nx * gap + (1 - w) * px;
		const oy = w * ny * gap + (1 - w) * py;
		gp.push({ x: dens[i].x + ox, y: dens[i].y + oy, layer: dens[i].layer });
	}
	const gsegs = [];
	let glen = 0;
	for (let i = 1; i < m2; i++) {
		const a = gp[i - 1], b = gp[i];
		const d = Math.hypot(b.x - a.x, b.y - a.y);
		if (d < 1e-6) continue;
		gsegs.push({ layer: dens[i - 1].layer, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
		glen += d;
	}
	if (!gsegs.length) return { ok: false, why: 'guide-empty' };
	// 通道两端到 B 焊盘的空中距离（A* 需要自己补这两小段）
	const c0 = Math.hypot(gp[0].x - u0.x, gp[0].y - u0.y);
	const c1 = Math.hypot(gp[m2 - 1].x - uN.x, gp[m2 - 1].y - uN.y);
	return { ok: true, segs: gsegs, total: total, glen: Math.round(glen * 10) / 10, conn: [Math.round(c0 * 10) / 10, Math.round(c1 * 10) / 10], v1: [Math.round(v1x * 10) / 10, Math.round(v1y * 10) / 10], v2: [Math.round(v2x * 10) / 10, Math.round(v2y * 10) / 10], start: [Math.round(u0.x * 10) / 10, Math.round(u0.y * 10) / 10], end: [Math.round(uN.x * 10) / 10, Math.round(uN.y * 10) / 10], gap: gap, side: side };
};

// 通道折线 → 每层距离场（mil）+ 最近通道点弧长（mil，给等长/平滑用）
AI.R.guideField = function (gsegs, cap) {
	const NX = AI.G.NX, NY = AI.G.NY, P = AI.G.PITCH, NL = AI.G.layers.length;
	const N2 = NX * NY;
	const SAT = 1e6;
	const CAP = (cap === undefined || cap === null) ? 60 : cap;
	const per = new Array(NL);
	const Dany = new Float32Array(N2); Dany.fill(SAT);
	const Sany = new Float32Array(N2); Sany.fill(-1);
	let acc = 0;
	(gsegs || []).forEach(function (s) {
		const L = AI.G.li[s.layer];
		if (L === undefined) return;
		if (!per[L]) {
			const D = new Float32Array(N2); D.fill(SAT);
			const S = new Float32Array(N2); S.fill(-1);
			per[L] = { D: D, S: S, x0: 1e9, x1: -1, y0: 1e9, y1: -1 };
		}
		const F = per[L];
		const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
		const n = Math.max(1, Math.ceil(len / 2));
		for (let k = 0; k <= n; k++) {
			const t = k / n;
			const ix = AI.G.ix(s.x1 + (s.x2 - s.x1) * t), iy = AI.G.iy(s.y1 + (s.y2 - s.y1) * t);
			const c = iy * NX + ix;
			if (F.D[c] !== 0) { F.D[c] = 0; F.S[c] = acc + len * t; }
			if (ix < F.x0) F.x0 = ix; if (ix > F.x1) F.x1 = ix;
			if (iy < F.y0) F.y0 = iy; if (iy > F.y1) F.y1 = iy;
		}
		acc += len;
	});
	const D1 = 1, D2 = 1.41421356;
	const m = Math.ceil(CAP / P) + 2;
	for (let L = 0; L < NL; L++) {
		const F = per[L];
		if (!F || F.x1 < 0) continue;
		const bx0 = Math.max(1, F.x0 - m), bx1 = Math.min(NX - 2, F.x1 + m);
		const by0 = Math.max(1, F.y0 - m), by1 = Math.min(NY - 2, F.y1 + m);
		const D = F.D, S = F.S;
		for (let iy = by0; iy <= by1; iy++) {
			for (let ix = bx0; ix <= bx1; ix++) {
				const i = iy * NX + ix;
				if (D[i] === 0) continue;
				let v = D[i], sv = S[i];
				if (ix > bx0) { const j = i - 1; const nv = D[j] + D1; if (nv < v) { v = nv; sv = S[j]; } }
				if (iy > by0) {
					const j = i - NX; const nv = D[j] + D1; if (nv < v) { v = nv; sv = S[j]; }
					if (ix > bx0) { const j2 = i - NX - 1; const nv2 = D[j2] + D2; if (nv2 < v) { v = nv2; sv = S[j2]; } }
					if (ix < bx1) { const j2 = i - NX + 1; const nv2 = D[j2] + D2; if (nv2 < v) { v = nv2; sv = S[j2]; } }
				}
				if (v !== D[i] || sv !== S[i]) { D[i] = v; S[i] = sv; }
			}
		}
		for (let iy = by1; iy >= by0; iy--) {
			for (let ix = bx1; ix >= bx0; ix--) {
				const i = iy * NX + ix;
				if (D[i] === 0) continue;
				let v = D[i], sv = S[i];
				if (ix < bx1) { const j = i + 1; const nv = D[j] + D1; if (nv < v) { v = nv; sv = S[j]; } }
				if (iy < by1) {
					const j = i + NX; const nv = D[j] + D1; if (nv < v) { v = nv; sv = S[j]; }
					if (ix < bx1) { const j2 = i + NX + 1; const nv2 = D[j2] + D2; if (nv2 < v) { v = nv2; sv = S[j2]; } }
					if (ix > bx0) { const j2 = i + NX - 1; const nv2 = D[j2] + D2; if (nv2 < v) { v = nv2; sv = S[j2]; } }
				}
				if (v !== D[i] || sv !== S[i]) { D[i] = v; S[i] = sv; }
			}
		}
		for (let iy = by0; iy <= by1; iy++) {
			for (let ix = bx0; ix <= bx1; ix++) {
				const i = iy * NX + ix;
				if (D[i] === 0) continue;
				if (D[i] < SAT) D[i] = Math.min(D[i], SAT) * P;
			}
		}
	}
	for (let L = 0; L < NL; L++) {
		const F = per[L];
		if (!F) continue;
		for (let i = 0; i < N2; i++) {
			if (F.D[i] < Dany[i]) { Dany[i] = F.D[i]; Sany[i] = F.S[i]; }
		}
	}
	return { ok: true, D: Dany, S: Sany, per: per, total: acc, cap: CAP, sat: SAT, layers: per.map(function (f) { return !!f; }) };
};

// 通道 → A* 按格代价：通道同层 ≈0（贴住），异层 +far（别乱换层）；离通道越远越贵
AI.R.guidePenaltyArr = function (gf, opt) {
	const o = opt || {};
	const NX = AI.G.NX, NY = AI.G.NY, N = AI.G.N, NL = AI.G.layers.length;
	const N2 = NX * NY;
	const near = (o.near === undefined) ? 0.5 : o.near;
	const dmax = (o.dmax === undefined) ? 60 : o.dmax;
	const far = (o.farCost === undefined) ? 25 : o.farCost;
	const A = new Float32Array(N);
	for (let L = 0; L < NL; L++) {
		const F = gf.per[L];
		const base = L * N2;
		for (let i = 0; i < N2; i++) {
			const da = gf.D[i];
			if (da >= gf.sat) { A[base + i] = far + near * dmax; continue; }
			const dl = F ? F.D[i] : gf.sat;
			if (dl <= da + 2.5) A[base + i] = near * Math.min(dl, dmax);
			else A[base + i] = far + near * Math.min(da, dmax);
		}
	}
	return A;
};

// 成对布 A → 场 → B（B 失败回退普通布并标 degraded，门禁会拦下）
AI.R.routePair = function (model, pair, byNet, compByDes, opt) {
	const o = opt || {};
	const A = pair[0], B = pair[1];
	// 次级对（连接器侧的 *_C，如 USB_DP_C/DM_C）用单独的配置：
	// 它和主对挤在同一条走廊里时，会把主对硬生生撑开（实测主对长度已对齐、但 avgDist 72 / p50 56，
	// 而 C 对自己 21 mil 贴得很好 —— 就是它占了中间那条带）。给它指定内层，把 L1 走廊还给主对。
	const isSecondary = /_C$/.test(String(B)) || /_C$/.test(String(A));
	const pr = (isSecondary && AI.pairRouteC) ? AI.pairRouteC : (AI.pairRoute || {});
	const pv = (o.pairViaCost === undefined) ? (pr.viaCost === undefined ? 400 : pr.viaCost) : o.pairViaCost;
	// A / B 分开的过孔代价（v0.9.1）：A 是锚线，少打孔（400）；B 要在被挤满的板上找活路，
	// 放开到 14（= 普通网）。实测「整对都用 400」时 B 在 U3.32 布不出来 → 回退普通布 → avgDist 37–40。
	const pvB = (o.pairViaCostB === undefined) ? (pr.viaCostB === undefined ? pv : pr.viaCostB) : o.pairViaCostB;
	const prefer = (o.pairLayer === undefined) ? (pr.preferLayer === undefined ? 1 : pr.preferLayer) : o.pairLayer;
	// 硬锁层：差分对锁 L1（人工布线规则：USB 走 L1）。
	// 用 layerLock 而不是只提高 viaCost —— 实测 viaCost=400 时 A 仍会绕到 L2 再回来（2 个过孔、同层率 57%）。
	const lock = (o.pairLock === undefined) ? (pr.layer === undefined ? null : pr.layer) : o.pairLock;
	const res = { pair: [A, B], degraded: false, note: [], lockLayer: lock };
	const prevLock = AI.A.layerLock;
	AI.A.layerLock = lock;

	// A：先布锚线；只给「偏好层」偏置（不动 proximity，A 没有对端）
	AI.R.pf = null;                       // A 不受任何走廊约束（避免上一对的场残留）
	AI.A.setPenalty(AI.R.pairPenaltyArr(null, { preferLayer: prefer, layerBias: (o.pairBias === undefined ? pr.layerBias : o.pairBias) }));
	const rA = AI.R.routeNet(model, A, byNet[A], compByDes, Object.assign({}, o, { viaCost: pv }));
	res.a = rA;
	if (!rA.segs.length) { res.degraded = true; res.note.push('A-no-segs'); }

	// 锚线所在层 = A 铜长度最多的那层
	const lenBy = {};
	rA.segs.forEach(function (s) { lenBy[s.layer] = (lenBy[s.layer] || 0) + Math.hypot(s.x2 - s.x1, s.y2 - s.y1); });
	let refLayer = AI.G.layers[0], bestLen = -1;
	Object.keys(lenBy).forEach(function (k) { if (lenBy[k] > bestLen) { bestLen = lenBy[k]; refLayer = Number(k); } });
	res.refLayer = refLayer;
	const pf = AI.R.pairField(rA.segs, refLayer, (o.pairCap === undefined ? (pr.cap === undefined ? 150 : pr.cap) : o.pairCap));
	AI.R.pf = pf;

	// v0.8：先试「A 的平移等长通道」；没有通道/B 被挡死时退回 v0.7 的距离场
	const useGuide = (o.pairGuide === undefined) ? !!pr.guide : !!o.pairGuide;
	let guide = null, rB = null;
	if (useGuide) {
		try { guide = AI.R.buildGuide(rA, byNet[A] || [], byNet[B] || [], o); } catch (e) { guide = { ok: false, why: 'err:' + String(e && e.message) }; }
		if (guide && guide.ok) {
			const gf = AI.R.guideField(guide.segs, (o.pairGuideCap === undefined ? 60 : o.pairGuideCap));
			guide.field = gf;
			const pen = AI.R.guidePenaltyArr(gf, {
				near: (o.pairGuideNear === undefined ? (pr.guideNear === undefined ? 0.5 : pr.guideNear) : o.pairGuideNear),
				dmax: (o.pairGuideDmax === undefined ? (pr.guideDmax === undefined ? 60 : pr.guideDmax) : o.pairGuideDmax),
				farCost: (o.pairGuideFar === undefined ? (pr.guideFar === undefined ? 25 : pr.guideFar) : o.pairGuideFar)
			});
			AI.A.setPenalty(pen);
			// 平滑只许在通道内拉直（v0.7 的 smooth 会跑到 58 mil 外）
			if (o.smooth) AI.R.pf = { D: gf.D, cap: gf.cap, layer: refLayer, empty: false };
			rB = AI.R.routeNet(model, B, byNet[B], compByDes, Object.assign({}, o, { viaCost: pvB }));
			AI.A.setPenalty(null);
			if (o.smooth) AI.R.pf = null;
			if (rB.failed.length) {
				res.note.push('guide-reject:' + rB.failed.join(','));
				AI.G.removeRouted(B);
				rB = null;
			} else {
				// 通道必须真的把 B 摁在 A 旁边，否则退回距离场（0.5 mil 通道失灵的兜底）
				const q = AI.R.pairMetrics({ routes: [rA, rB] }, [A, B]);
				const N2 = AI.G.NX * AI.G.NY;
				let zeros = 0, sats = 0;
				for (let i = 0; i < N2; i++) { if (gf.D[i] === 0) zeros++; else if (gf.D[i] >= gf.sat) sats++; }
				if (!q.ok || q.avgDist > 32 || q.sameLayer < 0.85) {
					res.note.push('guide-q:' + (q.ok ? (q.avgDist + '/' + q.sameLayer) : 'bad'));
					res.guideDbg = { v1: guide.v1, v2: guide.v2, total: Math.round(guide.total * 10) / 10, glen: guide.glen, conn: guide.conn, gap: guide.gap, side: guide.side, avgDist: q.ok ? q.avgDist : null, sameLayer: q.ok ? q.sameLayer : null, zeros: zeros, sats: sats, bLen: Math.round(rB.length * 10) / 10,
						bSegs: rB.segs.map(function (s) { return [s.layer, Math.round(s.x1), Math.round(s.y1), Math.round(s.x2), Math.round(s.y2)]; }),
						bVias: rB.vias.map(function (v) { return [Math.round(v.x), Math.round(v.y)]; }),
						gSegs: guide.segs.map(function (s) { return [s.layer, Math.round(s.x1 * 10) / 10, Math.round(s.y1 * 10) / 10, Math.round(s.x2 * 10) / 10, Math.round(s.y2 * 10) / 10]; }) };
					AI.G.removeRouted(B);
					rB = null;
				} else {
					res.guide = { v1: guide.v1, v2: guide.v2, total: Math.round(guide.total * 10) / 10, glen: guide.glen, conn: guide.conn, gap: guide.gap, side: guide.side, avgDist: q.avgDist, sameLayer: q.sameLayer, zeros: zeros, sats: sats };
				}
			}
		} else if (guide) res.note.push('guide-skip:' + (guide.why || '?'));
	}
	if (!rB) {
		AI.A.setPenalty(AI.R.pairPenaltyArr(pf, { dmax: pr.dmax, near: (o.pairNear === undefined ? pr.near : o.pairNear), preferLayer: prefer, layerBias: (o.pairBias === undefined ? pr.layerBias : o.pairBias), layerCost: (o.pairLayerCost === undefined ? pr.layerCost : o.pairLayerCost) }));
		rB = AI.R.routeNet(model, B, byNet[B], compByDes, Object.assign({}, o, { viaCost: pvB }));
		AI.A.setPenalty(null);
	}
	if (rB.failed.length) {
		res.note.push('B-fallback:' + rB.failed.join(','));
		AI.G.removeRouted(B);
		rB = AI.R.routeNet(model, B, byNet[B], compByDes, o);
		res.degraded = true;
		res.bFallbackFailed = rB.failed.length;
	}
	// v1.5：对内换层次数必须对称（编辑器 DRC 的 differentialPair 规则会拦）。
	// Demo2 实测：A(DP) 1 孔、B(DM) 2 孔 → 报 1 条 "Differential Pair Error"（位置就在座子出口），
	// 而且该违规与线宽无关（把 usb 改回 8 mil 复测仍在同一处）。
	// 做法：B 的孔数与 A 不一致时，按需要把 B 的 viaCost 调大/调小重试，取「孔数更接近 + 无失败」的那版。
	// 只在 profile 打开 pairSymVias 时生效，避免影响已经收口的老板（Demo）。
	const wantSym = (o.pairSymVias === undefined) ? !!pr.pairSymVias : !!o.pairSymVias;
	if (wantSym && !res.degraded && !rB.failed.length) {
		const target = rA.vias.length;
		const penOf = function () {
			return AI.R.pairPenaltyArr(pf, {
				dmax: pr.dmax, near: (o.pairNear === undefined ? pr.near : o.pairNear),
				preferLayer: prefer, layerBias: (o.pairBias === undefined ? pr.layerBias : o.pairBias),
				layerCost: (o.pairLayerCost === undefined ? pr.layerCost : o.pairLayerCost)
			});
		};
		let bestCost = pvB, bestDiff = Math.abs(target - rB.vias.length), bestVias = rB.vias.length;
		if (bestDiff >= 1) {
			const tries = [pvB * 0.4, pvB * 2.5, pvB * 0.15, pvB * 6, 60, 900];
			for (let si = 0; si < tries.length && bestDiff >= 1; si++) {
				const v = Math.max(1, Math.round(tries[si]));
				if (v === pvB || v === bestCost) continue;
				AI.G.removeRouted(B);
				AI.A.setPenalty(penOf());
				const r2 = AI.R.routeNet(model, B, byNet[B], compByDes, Object.assign({}, o, { viaCost: v }));
				AI.A.setPenalty(null);
				res.symTries = (res.symTries || 0) + 1;
				if (r2.failed.length) continue;
				const diff2 = Math.abs(target - r2.vias.length);
				if (diff2 < bestDiff) { bestDiff = diff2; bestCost = v; bestVias = r2.vias.length; }
			}
		}
		// 无论选到哪一版，最后都把 B 的铜清掉、用选定的 viaCost 重画一次，
		// 保证"栅格里的铜"与"返回的 rB"一致（否则最后一轮试错的铜会留在板上）。
		if (bestCost !== pvB) {
			AI.G.removeRouted(B);
			AI.A.setPenalty(penOf());
			const rf = AI.R.routeNet(model, B, byNet[B], compByDes, Object.assign({}, o, { viaCost: bestCost }));
			AI.A.setPenalty(null);
			if (!rf.failed.length) { rB = rf; res.symViaCost = bestCost; bestVias = rf.vias.length; }
		} else {
			AI.G.removeRouted(B);
			AI.A.setPenalty(penOf());
			const rf = AI.R.routeNet(model, B, byNet[B], compByDes, Object.assign({}, o, { viaCost: pvB }));
			AI.A.setPenalty(null);
			if (!rf.failed.length) rB = rf;
		}
		res.symVias = { a: rA.vias.length, b: bestVias, diff: Math.abs(rA.vias.length - bestVias) };
	}
	AI.A.layerLock = prevLock;
	res.b = rB;
	// 清掉距离场：否则后续普通网拉直时会被误当成「成对 B」而受走廊限制
	AI.R.pf = null;
	res.field = { layer: refLayer, cap: pf.cap, empty: !!pf.empty, prefer: prefer };
	return res;
};

// 时钟网：禁过孔（viaCost=∞ + layerLock）/ 锁单层 / 记录是否超长
// ---- 时钟专用走廊（软禁区）----
// 为什么需要它：时钟网先布、锁 L1、禁孔，A* 只按最短路走，会贴着同一排引脚
// 的「逃逸桩端」擦过去；6 mil 线宽 + 6 mil 间距在 0.5 mm 节距的引脚排上足够把
// 邻脚的出线口封死（实测时钟禁孔 ≈ +6 失败 pin）。
// 做法：只给时钟网一份「按格额外代价」——其他网的每个桩端 (x2,y2) 周围 radius 内 +cost，
// 让时钟线主动绕开别人的逃逸口；代价远小于 nopath，只改变选路、不拒绝布线。
AI.R.stubPenaltyArr = function (net, opt) {
	const o = opt || {};
	const cfg = AI.clockRoute || {};
	const radius = (o.stubRadius === undefined) ? (cfg.stubRadius === undefined ? 12 : cfg.stubRadius) : o.stubRadius;
	const cost = (o.stubCost === undefined) ? (cfg.stubCost === undefined ? 6 : cfg.stubCost) : o.stubCost;
	const N = AI.G.N, NX = AI.G.NX, NY = AI.G.NY, P = AI.G.PITCH;
	const A = new Float32Array(N);
	const self = String(net);
	const stubs = AI.R.stubs || {};
	const keys = Object.keys(stubs);
	const cells2D = NX * NY;
	const rr = radius * radius;
	let n = 0, cells = 0;
	for (let k = 0; k < keys.length; k++) {
		const st = stubs[keys[k]];
		if (!st || String(st.net) === self) continue;
		const L = AI.G.li[st.layer];
		if (L === undefined) continue;
		const base = L * cells2D;
		const ix0 = AI.G.ix(st.x2 - radius), ix1 = AI.G.ix(st.x2 + radius);
		const iy0 = AI.G.iy(st.y2 - radius), iy1 = AI.G.iy(st.y2 + radius);
		for (let iy = iy0; iy <= iy1; iy++) {
			for (let ix = ix0; ix <= ix1; ix++) {
				const dx = ix * P - st.x2, dy = iy * P - st.y2;
				if (dx * dx + dy * dy > rr) continue;
				const c = base + iy * NX + ix;
				if (A[c] < cost) { A[c] = cost; cells++; }
			}
		}
		n++;
	}
	A.stubCount = n;
	A.stubCells = cells;
	return A;
};

AI.R.routeClock = function (model, net, pads, compByDes, opt) {
	const cfg = AI.clockRoute || {};
	const o = Object.assign({}, opt || {}, { viaCost: (cfg.viaCost === undefined ? Infinity : cfg.viaCost) });
	// 走廊开关：默认按 profile；诊断时可用 opt.clockKeep=false 关掉对照
	const keep = (o.clockKeep === undefined) ? (cfg.keepStubs !== false) : !!o.clockKeep;
	const pen = keep ? AI.R.stubPenaltyArr(net, o) : null;
	AI.A.setPenalty(pen);
	AI.A.layerLock = (cfg.layer === undefined ? null : cfg.layer);
	let r = null;
	try { r = AI.R.routeNet(model, net, pads, compByDes, o); }
	finally { AI.A.setPenalty(null); AI.A.layerLock = null; }
	if (!r) return r;
	const rad = (o.stubRadius === undefined) ? (cfg.stubRadius === undefined ? 12 : cfg.stubRadius) : o.stubRadius;
	const cst = (o.stubCost === undefined) ? (cfg.stubCost === undefined ? 6 : cfg.stubCost) : o.stubCost;
	const eucLen = AI.R.segsLenE(r.segs);
	r.clock = {
		layer: (cfg.layer === undefined ? null : cfg.layer),
		maxLen: (cfg.maxLen === undefined ? null : cfg.maxLen),
		len: Math.round(eucLen * 10) / 10,
		vias: r.vias.length,
		overLength: (cfg.maxLen !== undefined && eucLen > cfg.maxLen),
		corridor: pen ? { stubs: pen.stubCount, cells: pen.stubCells, radius: rad, cost: cst } : null
	};
	return r;
};

// 采样铜箔成点，用于量「对内平均最近距离 / 同层率」
AI.R.sampleTracks = function (segs, step) {
	const out = [];
	const st = step || 5;
	(segs || []).forEach(function (s) {
		const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
		const n = Math.max(1, Math.ceil(len / st));
		for (let k = 0; k <= n; k++) {
			const t = k / n;
			out.push({ x: s.x1 + (s.x2 - s.x1) * t, y: s.y1 + (s.y2 - s.y1) * t, layer: s.layer });
		}
	});
	return out;
};

AI.R.pairMetrics = function (out, pair) {
	const A = (out.routes || []).filter(function (r) { return r.net === pair[0]; })[0];
	const B = (out.routes || []).filter(function (r) { return r.net === pair[1]; })[0];
	const m = { pair: pair.slice(), ok: false };
	if (!A || !B) { m.err = 'missing-route'; return m; }
	const PA = AI.R.sampleTracks(A.segs), PB = AI.R.sampleTracks(B.segs);
	if (!PA.length || !PB.length) { m.err = 'no-copper'; return m; }
	let sum = 0, max = 0, same = 0;
	const ds = [];
	for (let i = 0; i < PA.length; i++) {
		const a = PA[i];
		let best = Infinity, bl = null;
		for (let j = 0; j < PB.length; j++) {
			const b = PB[j];
			const dx = a.x - b.x, dy = a.y - b.y;
			const d2 = dx * dx + dy * dy;
			if (d2 < best) { best = d2; bl = b.layer; }
		}
		const d = Math.sqrt(best);
		sum += d;
		ds.push(d);
		if (d > max) max = d;
		if (bl === a.layer) same++;
	}
	ds.sort(function (x, y) { return x - y; });
	const pc = function (q) { return ds.length ? Math.round(ds[Math.min(ds.length - 1, Math.floor(q * ds.length))] * 10) / 10 : null; };
	m.avgDist = Math.round((sum / PA.length) * 10) / 10;
	m.p50 = pc(0.5); m.p90 = pc(0.9);
	m.maxDist = Math.round(max * 10) / 10;
	m.sameLayer = Math.round((same / PA.length) * 1000) / 1000;
	m.vias = { a: A.vias.length, b: B.vias.length };
	m.len = { a: Math.round(A.length * 10) / 10, b: Math.round(B.length * 10) / 10 };
	// 真实（欧氏）路径长度：d2_len / G3 用的就是它；res.length 是曼哈顿口径，不能当等长依据
	function euc(segs) { let L = 0; (segs || []).forEach(function (s) { L += Math.hypot(s.x2 - s.x1, s.y2 - s.y1); }); return L; }
	m.lenE = { a: Math.round(euc(A.segs) * 10) / 10, b: Math.round(euc(B.segs) * 10) / 10 };
	m.lenDiff = Math.round(Math.abs(m.lenE.a - m.lenE.b) * 10) / 10;
	m.ok = true;
	return m;
};

// v1.7：真实（欧氏）长度。旧的 r.length 是曼哈顿口径（|dx|+|dy|）——45° 约束后对角线变多，
// 曼哈顿会把 45° 段按 2 倍算，时钟网会被误判超长（Demo OSC_IN 实测 欧氏 363 / 曼哈顿 410）。
AI.R.segsLenE = function (segs) {
	let L = 0;
	(segs || []).forEach(function (s) { L += Math.hypot(s.x2 - s.x1, s.y2 - s.y1); });
	return L;
};

// v1.7 拐角统计：给一组同网线段（含短桩）统计拐角
// 规则：同层、共享端点（0.01 mil 取整）且该点恰好只有 2 条线段相接 → 计为拐角；
//       180°=直行（或共线分段）不计；135°=45° 折；90°=直角；其它单列。
//       T 形分支/接头（≥3 条相接）不当作拐角（那是分支点，不是走线拐弯）。
AI.R.cornerStats = function (segs) {
	const P = {};
	function add(l, x, y, dx, dy) {
		// v1.7：按 0.1 mil 归并（预布线的列端点 1279.99 与布线栅格端点 1280 只差 0.01，
		// 旧版按 0.01 归并会把「矩阵列线 + 走线」在焊盘处的 90° 接头漏掉；编辑器会合并它们）
		const k = l + '|' + Math.round(x * 10) + '|' + Math.round(y * 10);
		(P[k] = P[k] || []).push([dx, dy, x, y]);
	}
	for (let i = 0; i < (segs || []).length; i++) {
		const s = segs[i];
		add(s.layer, s.x1, s.y1, s.x2 - s.x1, s.y2 - s.y1);
		add(s.layer, s.x2, s.y2, s.x1 - s.x2, s.y1 - s.y2);
	}
	const out = { bends45: 0, bends90: 0, bendsOther: 0, corners90: [], corners45: [] };
	Object.keys(P).forEach(function (k) {
		const arr = P[k];
		if (arr.length !== 2) return;
		const a = arr[0], b = arr[1];
		const la = Math.hypot(a[0], a[1]), lb = Math.hypot(b[0], b[1]);
		if (la < 1e-9 || lb < 1e-9) return;
		let c = (a[0] * b[0] + a[1] * b[1]) / (la * lb);
		c = Math.max(-1, Math.min(1, c));
		const ang = Math.acos(c) * 180 / Math.PI;
		if (ang >= 174 || ang <= 6) return;          // 直行 / 回折重叠都不算拐角
		const rec = { layer: Number(k.split('|')[0]), x: Math.round(a[2] * 10) / 10, y: Math.round(a[3] * 10) / 10, deg: Math.round(ang) };
		if (Math.abs(ang - 90) <= 6) { out.bends90++; if (out.corners90.length < 60) out.corners90.push(rec); }
		else if (Math.abs(ang - 135) <= 6) { out.bends45++; if (out.corners45.length < 60) out.corners45.push(rec); }
		else out.bendsOther++;
	});
	return out;
};

// v1.7 路由后处理：把「同网、同层、恰好 2 段相接的 90° 拐角」切成 45° 倒角。
// 为什么需要：A* 的 45° 约束只作用于单条路径内部；多脚网里后一根走线从上一根的端点
// 垂直接出（树的端点接头）仍会留下 90°。实测 Demo2 上 A* 约束后剩 3 处 GND 直角都属这类。
// 几何：两段各从拐点缩进 c（c = min(5, 0.4·len1, 0.4·len2)），加一段 45° 斜边；
//       斜边落在两段之间的小三角里，距两条中心线 ≤ c/√2 ≤ 3.5 mil < 间距 6，
//       不会碰别的网（A* 掩码已保证别的铜离这两段的中心线 ≥ clearance + 半线宽）。
AI.R.chamferCorners = function (out) {
	const routeByNet = {};
	const items = [];
	(out.routes || []).forEach(function (r) {
		routeByNet[r.net] = r;
		(r.segs || []).forEach(function (s) { items.push({ kind: 'R', route: r, obj: s, net: r.net }); });
	});
	for (const k in (out.stubs || {})) {
		const st = out.stubs[k];
		if (!st) continue;
		const r = routeByNet[st.net];
		if (!r) continue;
		items.push({ kind: 'S', route: r, obj: st, net: st.net });
	}
	const P = {};
	items.forEach(function (it, ii) {
		const o = it.obj;
		const k0 = o.layer + '|' + Math.round(o.x1 * 10) + '|' + Math.round(o.y1 * 10);
		(P[k0] = P[k0] || []).push({ ii: ii, end: 0 });
		const k1 = o.layer + '|' + Math.round(o.x2 * 10) + '|' + Math.round(o.y2 * 10);
		(P[k1] = P[k1] || []).push({ ii: ii, end: 1 });
	});
	const adds = [];
	let fixed = 0, skipped = 0;
	Object.keys(P).forEach(function (k) {
		const arr = P[k];
		if (arr.length !== 2) return;
		const a = items[arr[0].ii], b = items[arr[1].ii];
		if (a === b) return;
		if (a.net !== b.net || a.obj.layer !== b.obj.layer) return;
		const A = a.obj, B = b.obj;
		const aEnd0 = arr[0].end === 0, bEnd0 = arr[1].end === 0;
		const jax = aEnd0 ? A.x1 : A.x2, jay = aEnd0 ? A.y1 : A.y2;
		const jbx = bEnd0 ? B.x1 : B.x2, jby = bEnd0 ? B.y1 : B.y2;
		if (Math.abs(jax - jbx) > 0.06 || Math.abs(jay - jby) > 0.06) return;
		const oax = aEnd0 ? A.x2 : A.x1, oay = aEnd0 ? A.y2 : A.y1;
		const obx = bEnd0 ? B.x2 : B.x1, oby = bEnd0 ? B.y2 : B.y1;
		const vax = oax - jax, vay = oay - jay;
		const vbx = obx - jbx, vby = oby - jby;
		const la = Math.hypot(vax, vay), lb = Math.hypot(vbx, vby);
		if (la < 1e-6 || lb < 1e-6) return;
		let cos = (vax * vbx + vay * vby) / (la * lb);
		cos = Math.max(-1, Math.min(1, cos));
		const ang = Math.acos(cos) * 180 / Math.PI;
		if (Math.abs(ang - 90) > 6) return;
		const c = Math.min(5, 0.4 * la, 0.4 * lb);
		if (c < 1) { skipped++; return; }
		const nax = jax + vax / la * c, nay = jay + vay / la * c;
		const nbx = jbx + vbx / lb * c, nby = jby + vby / lb * c;
		if (aEnd0) { A.x1 = nax; A.y1 = nay; } else { A.x2 = nax; A.y2 = nay; }
		if (bEnd0) { B.x1 = nbx; B.y1 = nby; } else { B.x2 = nbx; B.y2 = nby; }
		adds.push({ route: a.route || b.route, layer: A.layer, x1: nax, y1: nay, x2: nbx, y2: nby });
		fixed++;
	});
	adds.forEach(function (s) {
		if (!s.route || !s.route.segs) return;
		s.route.segs.push({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
	});
	return { fixed: fixed, skipped: skipped };
};

// v1.8 电源线宽策略（用户 2026-12-20 裁定：不要「所有电源统一加粗」）——粗干线 + 焊盘细颈：
//   1) 布线仍按 classWidth 的窄宽度（保可布性）；布线后在能加粗的地方抬到 widenWidth；
//   2) 段内每 ≤10 mil 求净空，宽度变化处切段：一小段被卡住不再把整根长线拖细
//      （v1.7 一根 A* 段只有一个宽度，Demo GND 265 mil 的 12 mil 就因 USB1 槽孔整根细）；
//   3) 小焊盘（短边 < tapPadMax=20 mil）的入线前 tapLen=25 mil 保持细颈 tapWidth
//      （≤ classWidth、≤ 焊盘短边）→「细线连到主线」；大焊盘口能加粗就加粗；
//   4) 净空判据与 v1.7 相同：其他网铜/短桩/焊盘/过孔/板边/keepout/槽类通孔 +40 外扩/NPTH 孔；
//      其他电源网按「将来到其 widenWidth」的保守半宽算，避免两条粗线互撞。
//   （局部铺铜是替代方案，本板 pinches 都在 0.5 mm 焊盘口、铺铜也只能填到同一净空包络，v1.8 未启用。）
AI.R.widenRoutes = function (out, model) {
	const W = AI.widenWidth || null;
	const stat = { nets: {}, widened: 0, total: 0, pieces: 0, taps: 0 };
	if (!W) return stat;
	const tgt = AI.target || {};
	const clear = Math.max(6, tgt.clearance || 0);
	const edgeNeed = (tgt.edge === undefined) ? 12 : tgt.edge;
	const STEP = (AI.widenStep === undefined || AI.widenStep === null) ? 10 : AI.widenStep;
	const TAPLEN = (AI.tapLen === undefined || AI.tapLen === null) ? 25 : AI.tapLen;
	const TAPPAD = (AI.tapPadMax === undefined || AI.tapPadMax === null) ? 20 : AI.tapPadMax;
	const TAPW = AI.tapWidth || null;
	const wantOf = function (r) {
		const cls = AI.netClass(r.net);
		return (W[r.net] !== undefined) ? W[r.net] : W[cls];
	};
	const tapBaseOf = function (r) {
		const cls = AI.netClass(r.net);
		let v = (TAPW && (TAPW[r.net] !== undefined ? TAPW[r.net] : TAPW[cls]));
		if (v === undefined || v === null) v = 10;
		return v;
	};
	const pads = model.pads || [];
	// ---- 障碍物预处理（带外接框快速排除）----
	const tracks = [];
	(out.routes || []).forEach(function (r) {
		const want = wantOf(r);
		(r.segs || []).forEach(function (s) {
			const cw = (s.w !== undefined) ? s.w : r.width;
			const hw = Math.max(cw, (want !== undefined && want !== null) ? want : cw) / 2;
			tracks.push({
				net: r.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, h: hw,
				x0: Math.min(s.x1, s.x2) - hw, y0: Math.min(s.y1, s.y2) - hw,
				x1b: Math.max(s.x1, s.x2) + hw, y1b: Math.max(s.y1, s.y2) + hw
			});
		});
	});
	const stubs = [];
	Object.keys(out.stubs || {}).forEach(function (k) {
		const st = out.stubs[k];
		if (!st) return;
		stubs.push({
			key: k, net: st.net, layer: st.layer, x1: st.x1, y1: st.y1, x2: st.x2, y2: st.y2,
			x0: Math.min(st.x1, st.x2) - 3, y0: Math.min(st.y1, st.y2) - 3,
			x1b: Math.max(st.x1, st.x2) + 3, y1b: Math.max(st.y1, st.y2) + 3
		});
	});
	const padObs = [];
	const slotObs = [];
	pads.forEach(function (p) {
		if (!p.layers || !p.layers.length) return;
		const isSlot = p.layers.length > 2 && Math.max(p.w, p.h) >= 40;
		const ss = Math.min(p.w, p.h);
		const seen = {};
		for (let k = 0; k < p.layers.length; k++) {
			const lay = p.layers[k];
			if (seen[lay]) continue;
			seen[lay] = 1;
			const g = AI.padGeom(p, lay);
			const bb = AI.geomBBox(g);
			padObs.push({ net: p.net, layer: lay, g: g, ss: ss, x0: bb.x0, y0: bb.y0, x1b: bb.x1, y1b: bb.y1 });
			if (isSlot) {
				const gi = AI.inflateGeom(g, 40);
				const bi = AI.geomBBox(gi);
				slotObs.push({ layer: lay, g: gi, x0: bi.x0, y0: bi.y0, x1b: bi.x1, y1b: bi.y1 });
			}
		}
	});
	const vias = [];
	(out.routes || []).forEach(function (r) { (r.vias || []).forEach(function (v) { vias.push({ net: r.net, x: v.x, y: v.y, r: AI.drc.viaDia / 2 }); }); });
	Object.keys(out.stubs || {}).forEach(function (k) { const st = out.stubs[k]; if (st && st.via) vias.push({ net: st.net, x: st.via.x, y: st.via.y, r: AI.drc.viaDia / 2 }); });
	const NH = AI.npthHoles || [];
	const KOS = AI.G.keepout || [];

	// 一段直线按净空能容纳的最大半宽（含 v1.7 的槽孔/NPTH/keepout 全部判据）
	const maxHalf = function (x1, y1, x2, y2, layer, net, want, stubHalfOf) {
		const M = want / 2 + clear + 2;
		const qx0 = Math.min(x1, x2), qy0 = Math.min(y1, y2), qx1 = Math.max(x1, x2), qy1 = Math.max(y1, y2);
		const overlap = function (o) {
			return !(o.x1b < qx0 - M || o.x0 > qx1 + M || o.y1b < qy0 - M || o.y0 > qy1 + M);
		};
		let half = want / 2;
		for (let i = 0; i < tracks.length; i++) {
			const t = tracks[i];
			if (t.net === net || t.layer !== layer) continue;
			if (!overlap(t)) continue;
			const d = AI.geom.segSeg(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) - t.h;
			if (d - half < clear) half = d - clear;
		}
		for (let i = 0; i < stubs.length; i++) {
			const t = stubs[i];
			if (t.net === net || t.layer !== layer) continue;
			if (!overlap(t)) continue;
			const sh = stubHalfOf ? stubHalfOf(t) : 3;
			const d = AI.geom.segSeg(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) - sh;
			if (d - half < clear) half = d - clear;
		}
		for (let i = 0; i < padObs.length; i++) {
			const p = padObs[i];
			if (p.net === net || p.layer !== layer) continue;
			if (!overlap(p)) continue;
			const d = AI.dSegGeom(x1, y1, x2, y2, p.g);
			if (d - half < clear) half = d - clear;
		}
		for (let i = 0; i < slotObs.length; i++) {
			const p = slotObs[i];
			if (p.layer !== layer) continue;
			if (!overlap(p)) continue;
			const d = AI.dSegGeom(x1, y1, x2, y2, p.g);
			if (d - half < clear + 1) half = d - clear - 1;
		}
		for (let i = 0; i < NH.length; i++) {
			const h = NH[i];
			const d = AI.geom.pSeg(h.x, h.y, x1, y1, x2, y2) - h.r;
			if (d - half < clear) half = d - clear;
		}
		for (let i = 0; i < vias.length; i++) {
			const v = vias[i];
			if (v.net === net) continue;
			const d = AI.geom.pSeg(v.x, v.y, x1, y1, x2, y2) - v.r;
			if (d - half < clear) half = d - clear;
		}
		if (KOS.length) {
			const myNetId = AI.G.net(net);
			for (let i = 0; i < KOS.length; i++) {
				const ko = KOS[i];
				if (ko.net !== null && ko.net !== undefined && AI.G.net(ko.net) === myNetId) continue;
				if (ko.only && ko.only.length) {
					let hit = false;
					for (let q = 0; q < ko.only.length; q++) if (AI.G.net(ko.only[q]) === myNetId) { hit = true; break; }
					if (!hit) continue;
				}
				let kx0, ky0, kx1, ky1, rect;
				if (ko.x0 !== undefined && ko.x1 !== undefined && ko.y0 !== undefined && ko.y1 !== undefined) {
					rect = true; kx0 = ko.x0; ky0 = ko.y0; kx1 = ko.x1; ky1 = ko.y1;
				} else { rect = false; kx0 = ko.x - ko.r; ky0 = ko.y - ko.r; kx1 = ko.x + ko.r; ky1 = ko.y + ko.r; }
				if (kx1 + want / 2 < qx0 || kx0 - want / 2 > qx1 || ky1 + want / 2 < qy0 || ky0 - want / 2 > qy1) continue;
				let d;
				if (rect) d = AI.geom.segRect(x1, y1, x2, y2, ko.x0, ko.y0, ko.x1, ko.y1);
				else d = AI.geom.pSeg(ko.x, ko.y, x1, y1, x2, y2) - ko.r;
				if (d < 0) d = 0;
				if (d < half) half = d;
			}
		}
		const len = Math.hypot(x2 - x1, y2 - y1);
		const steps = Math.max(1, Math.ceil(len / 5));
		for (let k = 0; k <= steps; k++) {
			const tt = k / steps;
			const ed = AI.edgeClear(x1 + (x2 - x1) * tt, y1 + (y2 - y1) * tt, 0);
			if (ed - half < edgeNeed) half = ed - edgeNeed;
		}
		return half;
	};

	(out.routes || []).forEach(function (r) {
		const want = wantOf(r);
		if (want === undefined || want === null) return;
		const tapBase = tapBaseOf(r);
		let wd = 0, tot = 0, taps = 0, pieces = 0;
		const newSegs = [];
		(r.segs || []).forEach(function (s) {
			const cur = (s.w !== undefined) ? s.w : r.width;
			tot++;
			if (!(want > cur + 0.05)) { s.w = cur; newSegs.push(s); return; }
			const L = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
			if (L < 0.01) { s.w = cur; newSegs.push(s); return; }
			// 焊盘口细颈：端点落在小焊盘里 → 前 tapLen 保持 tap（≤ classWidth、≤ 焊盘短边）
			const tapRanges = [];
			[[s.x1, s.y1, 0], [s.x2, s.y2, 1]].forEach(function (e) {
				let tw = null;
				for (let i = 0; i < padObs.length; i++) {
					const p = padObs[i];
					if (p.layer !== s.layer || p.net !== r.net) continue;
					if (p.ss >= TAPPAD) continue;
					if (AI.dPointGeom(e[0], e[1], p.g) > 0.5) continue;
					const t = Math.min(cur, tapBase, p.ss);
					if (tw === null || t < tw) tw = t;
				}
				if (tw !== null) {
					if (e[2] === 0) tapRanges.push([0, Math.min(L, TAPLEN), tw]);
					else tapRanges.push([Math.max(0, L - TAPLEN), L, tw]);
				}
			});
			const cuts = [0, L];
			if (L > STEP) { for (let k = 1; k * STEP < L; k++) cuts.push(k * STEP); }
			tapRanges.forEach(function (tr) { cuts.push(tr[0]); cuts.push(tr[1]); });
			cuts.sort(function (a, c) { return a - c; });
			const segOut = [];
			for (let ci = 0; ci < cuts.length - 1; ci++) {
				const a = cuts[ci], c = cuts[ci + 1];
				if (c - a < 0.05) continue;
				const x1 = s.x1 + (s.x2 - s.x1) * (a / L), y1 = s.y1 + (s.y2 - s.y1) * (a / L);
				const x2 = s.x1 + (s.x2 - s.x1) * (c / L), y2 = s.y1 + (s.y2 - s.y1) * (c / L);
				const mid = (a + c) / 2;
				let nw = null, tap = false;
				for (let ti = 0; ti < tapRanges.length; ti++) {
					const tr = tapRanges[ti];
					if (mid > tr[0] - 0.001 && mid < tr[1] + 0.001) {
						nw = (nw === null) ? tr[2] : Math.min(nw, tr[2]);
						tap = true;
					}
				}
				if (nw === null) {
					const half = maxHalf(x1, y1, x2, y2, s.layer, r.net, want);
					nw = Math.floor(half * 2 * 10) / 10;
					if (nw < cur) nw = cur;
					if (nw > want) nw = want;
				}
				if (tap) taps++;
				if (segOut.length && Math.abs(segOut[segOut.length - 1].w - nw) < 0.001) {
					segOut[segOut.length - 1].x2 = x2; segOut[segOut.length - 1].y2 = y2;
				} else {
					segOut.push(Object.assign({}, s, { x1: x1, y1: y1, x2: x2, y2: y2, w: nw }));
				}
			}
			for (let i = 0; i < segOut.length; i++) {
				const ns = segOut[i];
				newSegs.push(ns);
				pieces++;
				if (ns.w > cur + 0.05) wd++;
			}
		});
		r.segs = newSegs;
		stat.nets[r.net] = { want: want, widened: wd, segs: tot, pieces: pieces, taps: taps, tapBase: tapBase };
		stat.widened += wd; stat.total += tot; stat.pieces += pieces; stat.taps += taps;
	});

	// v1.9b（2026-12-20 用户指出）：短桩（fanout / anchor / escape）原来在 emit 里一律按 6 mil 写死，
	// 于是 5V 输入排针、F1 保险丝、LDO、5V 输出排针这些大焊盘都挂着 6 mil 的“细线”，看着像没加粗。
	// 这里在走线加粗之后（用最终走线宽度做净空）给电源/地短桩加粗：
	//   大焊盘（短边 ≥ tapPadMax）→ cap = min(want, 焊盘短边)
	//   小焊盘（短边 < tapPadMax）→ cap = min(tapWidth, 焊盘短边)   （仍是细颈，但不再固定 6）
	//   实际宽 = clamp(净空允许值, 6, cap)；没有净空就保持 6；信号网（want 未定义）不动。
	// 先按最终走线宽度重建 tracks（maxHalf 用它），再算每个桩的 cap。
	tracks.length = 0;
	(out.routes || []).forEach(function (r) {
		(r.segs || []).forEach(function (s) {
			const hw = ((s.w !== undefined) ? s.w : r.width) / 2;
			tracks.push({
				net: r.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, h: hw,
				x0: Math.min(s.x1, s.x2) - hw, y0: Math.min(s.y1, s.y2) - hw,
				x1b: Math.max(s.x1, s.x2) + hw, y1b: Math.max(s.y1, s.y2) + hw
			});
		});
	});
	const stubCaps = {};
	const stStat = { total: 0, caps: 0, widened: 0 };
	const outStubKeys = Object.keys(out.stubs || {});
	outStubKeys.forEach(function (k) {
		const st = out.stubs[k];
		if (!st) return;
		stStat.total++;
		const want = wantOf({ net: st.net });
		if (want === undefined || want === null || want <= 6.05) return;
		let ss = null;
		for (let i = 0; i < padObs.length; i++) {
			const p = padObs[i];
			if (p.net !== st.net || p.layer !== st.layer) continue;
			if (AI.dPointGeom(st.x1, st.y1, p.g) <= 0.5 || AI.dPointGeom(st.x2, st.y2, p.g) <= 0.5) {
				if (ss === null || p.ss < ss) ss = p.ss;
			}
		}
		const tap = tapBaseOf({ net: st.net });
		let cap;
		if (ss === null) cap = Math.min(want, tap);
		else if (ss < TAPPAD) cap = Math.min(want, tap, ss);
		else cap = Math.min(want, ss);
		if (cap <= 6.05) return;
		stubCaps[k] = cap;
		stStat.caps++;
	});
	// 给其他网的桩用“cap 半宽”做保守净空（避免两桩同时加粗后互撞）
	if (outStubKeys.length) {
		for (let i = 0; i < stubs.length; i++) {
			const t = stubs[i];
			const hw = Math.max(3, (stubCaps[t.key] !== undefined ? stubCaps[t.key] : 6) / 2);
			t.x0 = Math.min(t.x1, t.x2) - hw; t.y0 = Math.min(t.y1, t.y2) - hw;
			t.x1b = Math.max(t.x1, t.x2) + hw; t.y1b = Math.max(t.y1, t.y2) + hw;
		}
	}
	outStubKeys.forEach(function (k) {
		const st = out.stubs[k];
		if (!st) return;
		const cap = stubCaps[k];
		if (cap === undefined) return;
		const cur = (st.w !== undefined) ? st.w : 6;
		if (cap <= cur + 0.05) { st.w = cur; return; }
		const half = maxHalf(st.x1, st.y1, st.x2, st.y2, st.layer, st.net, cap, function (t) {
			if (t.key === k) return 0;
			const c = stubCaps[t.key];
			return ((c !== undefined) ? Math.max(c, (t.w !== undefined ? t.w : 6)) : 6) / 2;
		});
		let nw = Math.floor(half * 2 * 10) / 10;
		if (nw < cur) nw = cur;
		if (nw > cap) nw = cap;
		st.w = nw;
		if (nw > 6.05) stStat.widened++;
	});
	stat.stubs = stStat;
	return stat;
};

// 几何门禁：pair 平均距 / 同层率 / 每网孔数 / 时钟 0 孔 + 环路长度
AI.R.geometryGate = function (out, model) {
	const cfg = AI.gate || {};
	const pairMaxDist = (cfg.pairMaxDist === undefined) ? 30 : cfg.pairMaxDist;
	const pairSameLayer = (cfg.pairSameLayer === undefined) ? 0.9 : cfg.pairSameLayer;
	const pairMaxVias = (cfg.pairMaxVias === undefined) ? 1 : cfg.pairMaxVias;
	const clockMaxVias = (cfg.clockMaxVias === undefined) ? 0 : cfg.clockMaxVias;
	const clockMaxLen = (AI.clockRoute && AI.clockRoute.maxLen !== undefined) ? AI.clockRoute.maxLen : 250;
	// 软对（gate.pairSoft）：只判平均间距与「布通」，同层率/孔数只报不判。
	// 用于连接器侧的次级差分对（如 USB_DP_C/DM_C）：它们从 L1 连接器出发必然要跨到内层，
	// 同层率天然低；拿硬门禁去逼它，布线器只会把两条线挤在顶层把别的网封死。
	const softPairs = {};
	(cfg.pairSoft || []).forEach(function (k) { softPairs[k] = 1; });
	const res = { ok: true, pairs: [], clocks: [], violations: [], manualRequired: false };
	const byName = {};
	(out.routes || []).forEach(function (r) { byName[r.net] = r; });
	const pairs = (AI.pairs || []).filter(function (pp) { return byName[pp[0]] && byName[pp[1]]; });
	pairs.forEach(function (pp) {
		const m = AI.R.pairMetrics(out, pp);
		m.soft = !!softPairs[pp[0] + '/' + pp[1]];
		res.pairs.push(m);
		if (!m.ok) {
			res.violations.push({ kind: 'pair-missing', pair: pp, value: m.err });
			return;
		}
		if (m.avgDist > pairMaxDist) res.violations.push({ kind: 'pair-dist', pair: pp, value: m.avgDist, limit: pairMaxDist });
		if (m.soft) return;                                  // 软对：同层率/孔数只报不判
		if (m.sameLayer < pairSameLayer) res.violations.push({ kind: 'pair-layer', pair: pp, value: m.sameLayer, limit: pairSameLayer });
		if (m.vias.a > pairMaxVias) res.violations.push({ kind: 'pair-via', pair: pp, net: pp[0], value: m.vias.a, limit: pairMaxVias });
		if (m.vias.b > pairMaxVias) res.violations.push({ kind: 'pair-via', pair: pp, net: pp[1], value: m.vias.b, limit: pairMaxVias });
	});
	const clockNets = {};
	(AI.clocks || []).forEach(function (n) { if (byName[n]) clockNets[n] = 1; });
	Object.keys(byName).forEach(function (n) { if (AI.netClass(n) === 'clock') clockNets[n] = 1; });
	Object.keys(clockNets).sort().forEach(function (n) {
		const r = byName[n];
		const eucLen = AI.R.segsLenE(r.segs);
		const c = {
			net: n, len: Math.round(eucLen * 10) / 10, vias: r.vias.length,
			maxLen: clockMaxLen, overLength: eucLen > clockMaxLen,
			failed: r.failed.length
		};
		res.clocks.push(c);
		if (c.vias > clockMaxVias) res.violations.push({ kind: 'clock-via', net: n, value: c.vias, limit: clockMaxVias });
		if (c.overLength) res.violations.push({ kind: 'clock-len', net: n, value: c.len, limit: clockMaxLen });
	});
	// v1.7 拐角统计门禁：全部已布铜（走线 + 短桩）不允许 90° 拐角（只许直行 / 45° 折）
	// 统计口径与 ai_verify 的 R.corners 一致（同层、2 段相接的接头；T 形分支不算）。
	const bySegs = {};
	(out.routes || []).forEach(function (r) {
		const arr = bySegs[r.net] = bySegs[r.net] || [];
		(r.segs || []).forEach(function (s) { arr.push({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }); });
	});
	Object.keys(out.stubs || {}).forEach(function (k) {
		const st = out.stubs[k];
		if (!st) return;
		const arr = bySegs[st.net] = bySegs[st.net] || [];
		arr.push({ layer: st.layer, x1: st.x1, y1: st.y1, x2: st.x2, y2: st.y2 });
	});
	const cstat = { bends45: 0, bends90: 0, bendsOther: 0, nets90: {}, samples90: [] };
	Object.keys(bySegs).forEach(function (n) {
		const cs = AI.R.cornerStats(bySegs[n]);
		cstat.bends45 += cs.bends45; cstat.bends90 += cs.bends90; cstat.bendsOther += cs.bendsOther;
		if (cs.bends90) {
			cstat.nets90[n] = cs.bends90;
			for (let i = 0; i < cs.corners90.length && cstat.samples90.length < 12; i++) {
				const c = cs.corners90[i];
				cstat.samples90.push({ net: n, layer: c.layer, x: c.x, y: c.y });
			}
		}
	});
	const cornerMax90 = (cfg.cornerMax90 === undefined) ? 0 : cfg.cornerMax90;
	cstat.ok = (cstat.bends90 <= cornerMax90);
	res.corners = cstat;
	if (cstat.bends90 > cornerMax90) {
		res.violations.push({ kind: 'corner-90', value: cstat.bends90, limit: cornerMax90, nets: Object.keys(cstat.nets90) });
	}
	res.ok = res.violations.length === 0;
	res.manualRequired = !res.ok;
	return res;
};

// 原位重成对：先按普通网布通整板（DP/DM 也各走各的，保证 0 失败），
// 然后把 DP/DM 两条**拆掉**（正好腾出它们原来的两条走廊），在这块空出来的空间里重新成对布；
// 只有「新方案 0 失败 pin 且平均最近距离更小」才采用，否则回滚到原几何。
// 理由：整板先布时，别的网已经绕开了 DP/DM 的走廊；直接换几何不会把别的网挤死。
AI.R.repairPairInPlace = async function (model, out, compByDes, byNet, opt) {
	const o = opt || {};
	const byName = {};
	(out.routes || []).forEach(function (r) { byName[r.net] = r; });
	const report = [];
	function reAdd(r) {
		const id = AI.G.net(r.net);
		(r.segs || []).forEach(function (s) { AI.G.addTrack(id, s.layer, s.x1, s.y1, s.x2, s.y2, r.width || 8, 'R'); });
		(r.vias || []).forEach(function (v) { AI.G.addVia(id, v.x, v.y, AI.drc.viaDia, 'RV'); });
	}
	(AI.pairs || []).forEach(function (pp) {
		if (!byName[pp[0]] || !byName[pp[1]]) return;
		const before = AI.R.pairMetrics(out, pp);
		if (!before.ok) return;
		const oldA = byName[pp[0]], oldB = byName[pp[1]];
		const snapA = { segs: oldA.segs.slice(), vias: oldA.vias.slice(), length: oldA.length, failed: oldA.failed.slice(), width: oldA.width, net: oldA.net, pins: oldA.pins, connected: oldA.connected };
		const snapB = { segs: oldB.segs.slice(), vias: oldB.vias.slice(), length: oldB.length, failed: oldB.failed.slice(), width: oldB.width, net: oldB.net, pins: oldB.pins, connected: oldB.connected };
		AI.G.removeRouted(pp[0]);
		AI.G.removeRouted(pp[1]);
		// 多候选择优（v1.1）：成对布的各种 sub-参数（near/dmax/bias/layerCost/viaCostB）单独试太浪费，
		// 而原位重布本来就是"拆了重来"，索性跑一组候选、按几何打分取最好的一条。
		// 2026-12-13 实测（Demo，改成 placement 后 failedPins 0 / 自检 0，只差主对成对度）：
		// 主对 avgDist 78.5 / 同层率 0 → 说明 B 被挤到别的层且拉不回来；
		// 所以候选里必须同时包含「加大贴线力度 near」「加大异层代价 layerCost」「B 放开过孔 viaCostB」三类。
		const CANDS = [
			{},
			{ pairBias: 6 },
			{ pairNear: 0.5, pairBias: 6 },
			{ pairNear: 1.0 },
			{ pairLayerCost: 400 },
			{ pairNear: 1.0, pairLayerCost: 400 },
			{ pairViaCostB: 14 },
			{ pairNear: 1.0, pairLayerCost: 600, pairViaCostB: 14 },
			// 硬锁 L1（同层率由构造保证）+ 通道引导（B 沿 A 的平移通道走）
			{ pairLock: 1 },
			{ pairLock: 1, pairNear: 1.0 },
			{ pairGuide: true },
			{ pairGuide: true, pairNear: 1.0 }
		];
		const cand = [];
		let pr = null, after = { ok: false }, scoreBest = Infinity;
		for (let ci = 0; ci < CANDS.length; ci++) {
			let r1 = null;
			try {
				r1 = AI.R.routePair(model, pp, byNet, compByDes, Object.assign({}, o, CANDS[ci]));
			} catch (e) { r1 = null; }
			const m1 = r1 ? AI.R.pairMetrics({ routes: [r1.a, r1.b] }, pp) : { ok: false };
			const f1 = r1 ? (r1.a.failed.length + r1.b.failed.length) : 99;
			// 打分：布通优先，其次 avgDist，再其次同层率（0.9 以下重罚，因为它也是硬门禁）
			const sc = (f1 > 0 || !m1.ok) ? 1e6
				: (m1.avgDist + (m1.sameLayer < 0.9 ? 200 : 0) + (1 - m1.sameLayer) * 20);
			cand.push({ c: CANDS[ci], avgDist: m1.ok ? m1.avgDist : null, sameLayer: m1.ok ? m1.sameLayer : null, failedNew: f1, score: Math.round(sc * 10) / 10 });
			if (r1 && sc < scoreBest) { scoreBest = sc; pr = r1; after = m1; }
			// 拆掉这个候选的铜，下一个候选从同一块空地开始
			if (r1) { AI.G.removeRouted(pp[0]); AI.G.removeRouted(pp[1]); }
		}
		const failedNew = pr ? (pr.a.failed.length + pr.b.failed.length) : 99;
		const better = pr && failedNew === 0 && after.ok &&
			(after.avgDist < before.avgDist - 0.5 || (before.avgDist > 30 && after.avgDist <= 30));
		report.push({
			pair: pp, action: better ? 'repaired' : 'rollback',
			before: { avgDist: before.avgDist, sameLayer: before.sameLayer, vias: before.vias },
			after: after.ok ? { avgDist: after.avgDist, sameLayer: after.sameLayer, vias: after.vias } : null,
			failedNew: failedNew,
			cands: cand
		});
		if (better) {
			// 把选中的那一版重新落进栅格（上面每个候选结束后都拆掉了）
			byName[pp[0]] = pr.a;
			byName[pp[1]] = pr.b;
			reAdd(pr.a);
			reAdd(pr.b);
			return;
		}
		// 回滚：拆掉新铜，把原几何放回栅格
		AI.G.removeRouted(pp[0]);
		AI.G.removeRouted(pp[1]);
		byName[pp[0]] = snapA;
		byName[pp[1]] = snapB;
		reAdd(snapA);
		reAdd(snapB);
	});
	out.routes = out.routes.map(function (r) { return byName[r.net] || r; });
	let segs = 0, vias = 0, len = 0, fp = 0;
	Object.keys(byName).forEach(function (k) {
		const r = byName[k];
		segs += r.segs.length; vias += r.vias.length; len += r.length; fp += r.failed.length;
	});
	out.stats.segs = segs; out.stats.vias = vias; out.stats.length = Math.round(len); out.stats.failedPins = fp;
	out.stats.pairInPlace = report;
	out.log = out.routes.map(function (r) {
		return { net: r.net, pins: r.pins, fail: r.failed.length, segs: r.segs.length, vias: r.vias.length, len: Math.round(r.length) };
	});
	return report;
};

// 全部网络
// v1.0：改成 async —— 每布完一个网可通过 o.onNet 让出主线程（逐网落板/存盘/刷新界面）。
// 不传 onNet 时行为与原来的同步版完全一致，只是调用方要 await。
AI.R.routeAll = async function (model, opt) {
	const o = opt || {};
	// 失败 pin 口袋保护（第二遍）：别的网不许进失败焊盘周围 r 内
	AI.G.keepout = o.keepoutPads || null;
	// 双向 A*（v0.9，opt-in）：同一条连接两个前沿各扩一半，成功连接的扩展数约 1/2–1/4。
	// 失败时仍回落到单向两遍搜索（不改变「布不通」的判定），所以只影响速度、不影响可布性。
	AI.A.bi = !!o.bidir;
	// v1.7：45° 约束（profile 默认开；opt 可关，仅作对照）。走线只允许 0°/±45° 转向，
	// 90° 拐角、直角"几字形"都由拐角统计门禁兜底（见 geometryGate 的 corner-90）。
	AI.A.angle45 = (o.angle45 === undefined) ? (AI.angle45 !== false) : !!o.angle45;
	const compByDes = {};
	model.comps.forEach(function (c) { compByDes[c.d] = c; });
	const byNet = {};
	model.pads.forEach(function (p) {
		if (p.net === null || p.net === undefined) return;
		(byNet[p.net] = byNet[p.net] || []).push(p);
	});
	const names = Object.keys(byNet).filter(function (n) { return !(o.skip && o.skip.indexOf(n) >= 0); });
	// orderVariant：同一份代码换一种「布线顺序」重跑。2 层板上的失败几乎都是「被先布的网围成口袋」，
	// 换顺序就能换掉围墙的构成。排到最后必须有字典序兜底，否则结果随 getAll() 顺序漂移（R12）。
	const V = o.orderVariant || 0;
	names.sort(function (a, b) {
		const pa = AI.R.priority(a), pb = AI.R.priority(b);
		const na = byNet[a].length, nb = byNet[b].length;
		if (V === 1) {                       // 大网优先（把 3.3V/GND 这种先占主干）
			if (na !== nb) return nb - na;
			if (pa !== pb) return pa - pb;
		} else if (V === 2) {                // 同优先级里大网优先
			if (pa !== pb) return pa - pb;
			if (na !== nb) return nb - na;
		} else {                             // V=0 原顺序；V>=3 只按优先级 + 反字典序
			if (pa !== pb) return pa - pb;
			if (V < 3 && na !== nb) return na - nb;
		}
		if (V >= 3) return a > b ? -1 : (a < b ? 1 : 0);
		return a < b ? -1 : (a > b ? 1 : 0);
	});

	// 时钟网集合必须在 fanout 之前定好：fanout 会对时钟脚「只打桩不打孔」
	// clockPlain=true 只用于诊断对照：按普通网处理（允许过孔、不提前），用来隔离「时钟先行」的影响
	const clockNames = o.clockPlain ? [] : names.filter(function (n) { return AI.netClass(n) === 'clock' || (AI.clocks || []).indexOf(n) >= 0; });
	const clockSet = {};
	clockNames.forEach(function (n) { clockSet[n] = 1; });
	AI.R.clockSet = clockSet;

	// 矩阵总线预布（列 L1 / 行 In2+焊盘内过孔），必须在任何 A* 之前
	const matrix = o.matrix === false ? { off: true } : AI.R.matrixPreRoute(model, o);
	// 细间距 fanout 预布
	const fan = (o.fanout === false) ? { stubs: 0, parts: 0, off: true } : AI.R.fanout(model, o);
	// 补齐所有焊盘的锚点短桩（保证每个焊盘都有走线端点）
	const anchors = (o.anchors === false) ? { off: true } : AI.R.anchorAll(model, o);
	const routes = [], log = [];
	let totalSegs = 0, totalVias = 0, totalLen = 0, failedPins = 0;
	const t0 = Date.now();

	// 布线顺序：时钟（硬约束，永远最先）→ 其余严格按变体优先级；差分对成员在
	// 自己的优先级位置上「相邻成对」布（A 先、B 后），而不是无条件提前——
	// 实测无条件提前会让 USB 抢占 L1 走廊，legacy v2+boost 从 0 失败恶化到 10 失败。
	const pairs = (o.noPair || o.pairInPlace) ? [] : (AI.pairs || []).filter(function (pp) {
		return pp && pp.length === 2 && pp[0] !== pp[1] && byNet[pp[0]] && byNet[pp[1]] &&
			names.indexOf(pp[0]) >= 0 && names.indexOf(pp[1]) >= 0;
	});
	const pairOf = {};
	pairs.forEach(function (pp) { pairOf[pp[0]] = pp; pairOf[pp[1]] = pp; });
	AI.R.pairActive = pairs;
	AI.R.dbgPairs = { count: pairs.length, list: pairs.map(function (pp) { return pp.join('/'); }), names: names.length, firstSeq: [] };
	let seq = o.clockNatural ? [] : clockNames.slice();
	names.forEach(function (n) {
		if (clockSet[n] && !o.clockNatural) return;
		if (pairOf[n]) {
			if (seq.indexOf(pairOf[n][0]) < 0) { seq.push(pairOf[n][0]); seq.push(pairOf[n][1]); }
			return;
		}
		seq.push(n);
	});
	// pairFirst（v1.2）：把差分对排到**时钟之后的第一位**——成对布先占走廊，别的网再绕它。
	// 为什么需要：实测（Demo 0 失败 / 自检 0 的那一版）主对 avgDist 72，DP 与 DM 被夹在 L16 的
	// 两条不同走廊里（中间全是别人的铜）。而 pairInPlace 是"最后才重排"，那时空间已满，怎么调参数都没用。
	if (o.pairFirst) {
		const pairSeq = [];
		pairs.forEach(function (pp) { pairSeq.push(pp[0]); pairSeq.push(pp[1]); });
		for (let i = seq.length - 1; i >= 0; i--) if (pairOf[seq[i]]) seq.splice(i, 1);
		// 插到时钟之后（seq 前段是时钟网）
		let at = 0;
		while (at < seq.length && clockSet[seq[at]]) at++;
		seq = seq.slice(0, at).concat(pairSeq, seq.slice(at));
	}
	// pairLast：把差分对整体挪到队尾（先让所有普通网占位，最后用剩余走廊成对布）。
	// 与「按优先级插在中间」是两种不同取舍，作为变体交给门禁挑。
	if (o.pairLast) {
		const pairSeq = [];
		pairs.forEach(function (pp) { pairSeq.push(pp[0]); pairSeq.push(pp[1]); });
		for (let i = seq.length - 1; i >= 0; i--) if (pairOf[seq[i]]) seq.splice(i, 1);
		pairSeq.forEach(function (n) { seq.push(n); });
	}
	// rescue：第一遍失败的网，第二遍整板重跑时直接排到时钟之后（差分对仍整对）。
	// 失败 pin 绝大多数是「被先布的网围成口袋」——顺序就是解药；把失败网放到最前面
	// 让它先占住逃逸口，再把原先抢它位置的网按原优先级重布。
	const rescueUsed = [];
	if (o.rescue && o.rescue.length) {
		const rs = [];
		for (let i = seq.length - 1; i >= 0; i--) {
			const n = seq[i];
			if (o.rescue.indexOf(n) >= 0 && !pairOf[n]) { rs.unshift(n); seq.splice(i, 1); }
		}
		seq = rs.concat(seq);
		rescueUsed.push.apply(rescueUsed, rs);
	}
	const hadDone = {};
	const pairReport = [];

	function pushRoute(r) {
		routes.push(r);
		totalSegs += r.segs.length; totalVias += r.vias.length; totalLen += r.length;
		failedPins += r.failed.length;
		log.push({ net: r.net, pins: r.pins, fail: r.failed.length, segs: r.segs.length, vias: r.vias.length, len: Math.round(r.length) });
	}
	function skipRest(from) {
		for (let k = from; k < seq.length; k++) {
			const n = seq[k];
			if (hadDone[n]) continue;
			hadDone[n] = 1;
			const left = byNet[n];
			pushRoute({ net: n, width: AI.classWidth[AI.netClass(n)] || 6, pins: left.length, connected: 1, segs: [], vias: [], failed: left.slice(1).map(function (p) { return p.comp + '.' + p.num; }), length: 0, skipped: true });
		}
	}

	for (let i = 0; i < seq.length; i++) {
		const n = seq[i];
		if (hadDone[n]) continue;
		if (o.deadline && Date.now() > o.deadline) { skipRest(i); break; }
		const before = routes.length;
		if (pairOf[n]) {
			const pr = AI.R.routePair(model, pairOf[n], byNet, compByDes, o);
			pairReport.push({ pair: pr.pair, degraded: pr.degraded, note: pr.note, refLayer: pr.refLayer, field: pr.field, guide: pr.guide || null, guideDbg: pr.guideDbg || null });
			hadDone[pr.pair[0]] = 1; hadDone[pr.pair[1]] = 1;
			pushRoute(pr.a); pushRoute(pr.b);
		} else {
			hadDone[n] = 1;
			const r = (clockSet[n] && !o.clockPlainRoute)
				? AI.R.routeClock(model, n, byNet[n], compByDes, o)
				: AI.R.routeNet(model, n, byNet[n], compByDes, o);
			pushRoute(r);
		}
		// 逐网钩子（v1.0）：每布完一个网就 await 一次，让调用方「立刻画到板上 / 存盘 / 刷新界面」。
		// 单线程的编辑器里，只有 await 才会让出主线程 —— 这是「看得见布线过程」的唯一办法。
		// 注意：只有关掉 rip-up / repair / pairInPlace 时，「画出来的」才等于「最终结果」。
		if (o.onNet) {
			for (let k = before; k < routes.length; k++) { await o.onNet(routes[k]); }
		}
	}
	AI.A.setPenalty(null);
	AI.A.layerLock = null;

	const result = {
		routes: routes, log: log, fanout: fan, anchors: anchors, matrix: matrix, stubs: AI.R.stubs,
		pairs: pairReport, clockNets: clockNames, rescue: rescueUsed, dbgPairs: AI.R.dbgPairs,
		stats: {
			nets: names.length, segs: totalSegs, vias: totalVias,
			length: Math.round(totalLen), failedPins: failedPins,
			rescueUsed: rescueUsed.length,
			ms: Date.now() - t0, grid: AI.G.N, expandedLast: AI.A.expanded
		}
	};

	// rip-up & reroute：收掉首轮失败的 pin
	if (o.ripUp !== false) await AI.R.ripUp(model, result, compByDes, byNet, o);
	// 空间局部 rip-up：把围死焊盘的那一圈别人的铜拆干净再补
	if (o.repair !== false) await AI.R.repairPass(model, result, compByDes, byNet, o);
	// 原位重成对：整板 0 失败之后，只把 DP/DM 拆掉、在原走廊里重新成对布（失败则回滚）
	if (o.pairInPlace) await AI.R.repairPairInPlace(model, result, compByDes, byNet, o);
	// 回收未使用的锚点桩（必须在自检/等长/落板之前）
	if (o.reclaimStubs !== false) AI.R.reclaimStubs(model, result);
	// v1.7：90° 拐角切 45° 倒角（同网 2 段相接的 90°，A* 内部转向已 ≤45°）
	if (o.chamferCorners !== false) {
		try { result.chamfer = AI.R.chamferCorners(result); } catch (e) { result.chamferErr = String(e && e.message); }
	}
	// v1.7：电源线加粗（布线仍按 classWidth 的窄宽度保证可布性；这里只在有净空的地方抬宽）
	if (o.widen !== false) {
		try { result.widen = AI.R.widenRoutes(result, model); } catch (e) { result.widenErr = String(e && e.message); }
	}
	result.stats.ms = Date.now() - t0;
	return result;
};
