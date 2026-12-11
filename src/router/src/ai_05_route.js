// ai_05_route.js - 多端网络布线：焊盘锚点 → 逐盘连接树 + A* → 走线/过孔
AI.R = { treeMask: null, treeList: null };

AI.R.init = function () {
	AI.R.treeMask = new Uint8Array(AI.G.N);
	AI.R.treeList = [];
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

// 沿短桩整段采样，确认到「别人的铜」至少 need 距离（自己焊盘内的段自然满足）
AI.R.stubClear = function (netId, x1, y1, x2, y2, need) {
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
			if (AI.dPointGeom(px, py, it.geom) < need) return false;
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
	for (let i = 0; i < model.pads.length; i++) {
		const p = model.pads[i];
		if (p.net === null || p.net === undefined) continue;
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
				if (!AI.R.stubClear(netId, p.x, p.y, gx, gy, 9)) continue;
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
					const other = (p === a) ? b : a;
				const esc = AI.R.twoPadEscape(p, other);
				if (!esc) return;
				const nid = AI.G.net(p.net);
				if (!AI.R.stubClear(nid, p.x, p.y, esc.tipX, esc.tipY, 9)) { skipped++; return; }
				// 端点必须与 A* 起点同格：否则桩端(精确坐标)与路径起点(5mil 栅格)差半格，编辑器不认连接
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
		sorted.forEach(function (p, idx) {
			if (p.net === null || p.net === undefined) { skipped++; return; }  // 无网焊盘不做 fanout
			if (AI.R.pre[p.net]) { skipped++; return; }                       // 已被矩阵总线预布覆盖
			const esc = AI.R.padEscapeRaw(p, comp);
			if (!esc) { skipped++; return; }
			const nid = AI.G.net(p.net);
			const halfLen = Math.max(p.w, p.h) / 2;
			let placed = null;
			// 交错：偶数脚近排、奇数脚远排（相邻过孔中心距 = sqrt(pitch² + 22²) ≥ 26）
			for (let k = 0; k < 8 && !placed; k++) {
				const d = halfLen + 10 + ((idx % 2) ? 22 : 0) + k * 12;
				const vx = p.x + esc.sx * d, vy = p.y + esc.sy * d;
				if (!AI.R.tipFree(nid, vx, vy, 16)) continue;         // 过孔：到别人铜 ≥ 16
				if (AI.G.holeMask[AI.G.iy(vy) * AI.G.NX + AI.G.ix(vx)] !== 0) continue;  // 孔距 ≥ 18
				if (!AI.R.stubClear(nid, p.x, p.y, vx, vy, 9)) continue; // 短桩：到别人铜 ≥ 9
				placed = { x: vx, y: vy };
			}
			if (!placed) { skipped++; return; }
			// 吸附到栅格，保证桩端 = A* 起点 = 过孔中心
			placed.x = AI.G.ix(placed.x) * AI.G.PITCH;
			placed.y = AI.G.iy(placed.y) * AI.G.PITCH;
			const stub = { layer: esc.layer, x1: p.x, y1: p.y, x2: placed.x, y2: placed.y, net: p.net, via: placed };
			AI.R.stubs[des + '|' + p.num] = stub;
			AI.G.addTrack(nid, stub.layer, stub.x1, stub.y1, stub.x2, stub.y2, 6, 'S');
			AI.G.addVia(nid, placed.x, placed.y, AI.drc.viaDia, 'SV');
			stubs++; vias++;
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
	const w = o.width || AI.classWidth.matrix || 10;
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
		if (d <= RR) out.push({ label: it.label, net: AI.G.netName[it.net] || ('#' + it.net), d: Math.round(d * 10) / 10, via: it.isVia, hole: it.hasHole });
	}
	out.sort(function (a, b) { return a.d - b.d; });
	return out.slice(0, 10);
};

// 单网布通：返回 {net,width,pins,pinConnected,segs,vias,length,failed[]}
AI.R.routeNet = function (model, netName, pads, compByDes, opt) {
	const o = opt || {};
	const budget = o.budget || 250000;
	const netId = AI.G.net(netName);
	const cls = AI.netClass(netName);
	const width = o.width || AI.classWidth[cls] || 6;
	const res = { net: netName, width: width, pins: pads.length, segs: [], vias: [], failed: [], length: 0 };

	// 矩阵预布的铜要一起写回板子（栅格里已登记，这里只记账）
	const pre = AI.R.pre[netName] || null;
	if (pre) {
		pre.segs.forEach(function (s) { res.segs.push(s); res.length += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1); });
		pre.vias.forEach(function (v) { res.vias.push(v); });
	}

	// 为这个网重建掩码（挡住所有别人的铜）
	AI.G.buildMasks(netId, width);

	// 每个焊盘的目标：优先用「逃逸格」（细间距焊盘强制径向出线），否则用焊盘覆盖格
	const goals = pads.map(function (p) {
		const st = AI.R.stubs[p.comp + '|' + p.num];
		if (st) {
			const cells = [];
			if (st.via) {
				// 有 fanout 过孔：贯穿所有层，任意层都能连上
				for (let L = 0; L < 6; L++) cells.push(AI.G.cell(L, AI.G.ix(st.x2), AI.G.iy(st.y2)));
			} else {
				// 只有短桩：目标就是桩端那一个格（自身层）
				cells.push(AI.G.cell(AI.G.li[st.layer], AI.G.ix(st.x2), AI.G.iy(st.y2)));
			}
			return { pad: p, cells: cells, escape: null, stub: st, done: false };
		}
		let cells = [];
		for (let k = 0; k < p.layers.length; k++) {
			const arr = AI.R.padCells(p, p.layers[k]);
			for (let q = 0; q < arr.length; q++) cells.push(arr[q]);
		}
		return { pad: p, cells: cells, escape: null, done: false };
	});

	// 逃逸短桩：焊盘中心 → 逃逸点（沿焊盘长轴向外，天然不撞邻居）
	function stubOf(g) {
		if (!g.escape) return null;
		return { layer: g.escape.layer, x1: g.pad.x, y1: g.pad.y, x2: g.escape.x, y2: g.escape.y };
	}
	function pushStub(g) {
		const s = stubOf(g);
		if (!s) return;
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
		const connect = function (g, bud) {
			AI.A.goal.fill(0);
			for (let i = 0; i < g.cells.length; i++) AI.A.goal[g.cells[i]] = 1;
			let p = AI.A.search(netId, null, treeList, bud, 25, 0.15);
			if (p) return { path: p, reversed: false };
			AI.A.goal.fill(0);
			for (let i = 0; i < treeList.length; i++) AI.A.goal[treeList[i]] = 1;
			p = AI.A.search(netId, null, g.cells, bud, 25, 0.15);
			return p ? { path: p, reversed: true } : null;
		};
		const r0 = connect(best, budget);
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
		const path = r0.path;
		const rr = AI.R.pathToRoute(path);
		for (let i = 0; i < rr.segs.length; i++) {
			const s = rr.segs[i];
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
		best.done = true;
		remaining--;
	}
	res.connected = res.pins - res.failed.length;
	return res;
};

// rip-up & reroute：按 seal 找出抢占者，拆掉双方的布线铜，先布失败网再布抢占者
AI.R.ripUp = function (model, out, compByDes, byNet, opt) {
	const byName = {};
	out.routes.forEach(function (r) { byName[r.net] = r; });
	let attempts = 0, fixed = 0;
	for (let pass = 0; pass < 3; pass++) {
	const failed = out.routes.filter(function (r) { return r.failed.length; }).map(function (r) { return r.net; });
	if (!failed.length) break;
	for (let i = 0; i < failed.length && attempts < 16; i++) {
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
		// 先让被挡的网抢位置，再重布抢占者
		byName[F] = AI.R.routeNet(model, F, byNet[F], compByDes, opt);
		blockers.forEach(function (b) { byName[b] = AI.R.routeNet(model, b, byNet[b], compByDes, opt); });
		if (!byName[F].failed.length) fixed++;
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

// 网络排序：电源优先、矩阵其次；GND 交给铺铜
AI.R.priority = function (name) {
	if (name === 'GND') return 999;
	if (name === 'SWDIO' || name === 'SWCLK') return 8;   // 先布：它们要跨越大半个控制区
	if (name === 'VBUS') return 10;
	if (name === '3V3') return 12;
	if (name === '+5V') return 14;
	if (/^USB_/.test(name) || name === 'CC1' || name === 'CC2') return 20;
	if (/^(U1_COM|U2_COM)/.test(name)) return 25;
	if (/^(ACOL|BCOL|AROW|BROW)/.test(name)) return 30;
	return 40;
};

// 全部网络
AI.R.routeAll = function (model, opt) {
	const o = opt || {};
	const compByDes = {};
	model.comps.forEach(function (c) { compByDes[c.d] = c; });
	const byNet = {};
	model.pads.forEach(function (p) {
		if (p.net === null || p.net === undefined) return;
		(byNet[p.net] = byNet[p.net] || []).push(p);
	});
	const names = Object.keys(byNet).filter(function (n) { return !(o.skip && o.skip.indexOf(n) >= 0); });
	names.sort(function (a, b) {
		const pa = AI.R.priority(a), pb = AI.R.priority(b);
		if (pa !== pb) return pa - pb;
		const dp = byNet[a].length - byNet[b].length;
		if (dp !== 0) return dp;
		// 最后按名字定序：否则同优先级同引脚数的网络会随 getAll() 顺序变化 →
		// 每次运行结果不同（本轮 3→9→10 个未连通就是这么来的）
		return a < b ? -1 : (a > b ? 1 : 0);
	});

	// 矩阵总线预布（列 L1 / 行 In2+焊盘内过孔），必须在任何 A* 之前
	const matrix = o.matrix === false ? { off: true } : AI.R.matrixPreRoute(model, o);
	// 细间距 fanout 预布
	const fan = (o.fanout === false) ? { stubs: 0, parts: 0, off: true } : AI.R.fanout(model, o);
	// 补齐所有焊盘的锚点短桩（保证每个焊盘都有走线端点）
	const anchors = (o.anchors === false) ? { off: true } : AI.R.anchorAll(model, o);
	const routes = [], log = [];
	let totalSegs = 0, totalVias = 0, totalLen = 0, failedPins = 0;
	const t0 = Date.now();
	for (let i = 0; i < names.length; i++) {
		const n = names[i];
		if (o.deadline && Date.now() > o.deadline) {
			const left = byNet[n];
			routes.push({ net: n, width: AI.classWidth[AI.netClass(n)] || 6, pins: left.length, connected: 1, segs: [], vias: [], failed: left.slice(1).map(function (p) { return p.comp + '.' + p.num; }), length: 0 });
			failedPins += left.length - 1;
			log.push({ net: n, pins: left.length, fail: left.length - 1, segs: 0, vias: 0, len: 0, skipped: true });
			continue;
		}
		const r = AI.R.routeNet(model, n, byNet[n], compByDes, o);
		routes.push(r);
		totalSegs += r.segs.length; totalVias += r.vias.length; totalLen += r.length;
		failedPins += r.failed.length;
		log.push({ net: n, pins: r.pins, fail: r.failed.length, segs: r.segs.length, vias: r.vias.length, len: Math.round(r.length) });
	}
	const result = {
		routes: routes, log: log, fanout: fan, anchors: anchors, matrix: matrix, stubs: AI.R.stubs,
		stats: {
			nets: names.length, segs: totalSegs, vias: totalVias,
			length: Math.round(totalLen), failedPins: failedPins,
			ms: Date.now() - t0, grid: AI.G.N, expandedLast: AI.A.expanded
		}
	};

	// rip-up & reroute：收掉首轮失败的 pin
	if (o.ripUp !== false) AI.R.ripUp(model, result, compByDes, byNet, o);
	result.stats.ms = Date.now() - t0;
	return result;
};
