// ai_02_check.js - 离线 DRC 复刻（"我们的尺子"）+ 形状精确的焊盘几何
// 单位 mil。焊盘形状：RECT/POLYGON → AABB；OVAL/ELLIPSE → 胶囊体（脊柱线段 + 半径）；
// 通孔焊盘（layers 覆盖 >2 层）在内层按「钻孔桶」= 短边直径圆处理（与编辑器 DRC 实测一致）。
AI.geom = {
	pSeg: function (px, py, x1, y1, x2, y2) {
		const dx = x2 - x1, dy = y2 - y1;
		const L2 = dx * dx + dy * dy;
		let t = L2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / L2 : 0;
		if (t < 0) t = 0; else if (t > 1) t = 1;
		const qx = x1 + t * dx, qy = y1 + t * dy;
		return Math.sqrt((px - qx) * (px - qx) + (py - qy) * (py - qy));
	},
	orient: function (ax, ay, bx, by, cx, cy) {
		const v = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
		return v > 1e-9 ? 1 : (v < -1e-9 ? -1 : 0);
	},
	segsIntersect: function (ax, ay, bx, by, cx, cy, dx, dy) {
		return (AI.geom.orient(ax, ay, bx, by, cx, cy) !== AI.geom.orient(ax, ay, bx, by, dx, dy)) &&
			(AI.geom.orient(cx, cy, dx, dy, ax, ay) !== AI.geom.orient(cx, cy, dx, dy, bx, by));
	},
	segSeg: function (ax, ay, bx, by, cx, cy, dx, dy) {
		if (AI.geom.segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
		const g = AI.geom;
		return Math.min(
			g.pSeg(ax, ay, cx, cy, dx, dy), g.pSeg(bx, by, cx, cy, dx, dy),
			g.pSeg(cx, cy, ax, ay, bx, by), g.pSeg(dx, dy, ax, ay, bx, by)
		);
	},
	pRect: function (px, py, rx0, ry0, rx1, ry1) {
		const dx = Math.max(rx0 - px, 0, px - rx1);
		const dy = Math.max(ry0 - py, 0, py - ry1);
		return Math.sqrt(dx * dx + dy * dy);
	},
	segRect: function (ax, ay, bx, by, rx0, ry0, rx1, ry1) {
		if ((ax >= rx0 && ax <= rx1 && ay >= ry0 && ay <= ry1) ||
			(bx >= rx0 && bx <= rx1 && by >= ry0 && by <= ry1)) return 0;
		const g = AI.geom;
		let best = Infinity;
		best = Math.min(best, g.segSeg(ax, ay, bx, by, rx0, ry0, rx1, ry0));
		best = Math.min(best, g.segSeg(ax, ay, bx, by, rx1, ry0, rx1, ry1));
		best = Math.min(best, g.segSeg(ax, ay, bx, by, rx1, ry1, rx0, ry1));
		best = Math.min(best, g.segSeg(ax, ay, bx, by, rx0, ry1, rx0, ry0));
		return best;
	},
	rectRect: function (a, b) {
		const dx = Math.max(a.x0 - b.x1, 0, b.x0 - a.x1);
		const dy = Math.max(a.y0 - b.y1, 0, b.y0 - a.y1);
		return Math.sqrt(dx * dx + dy * dy);
	}
};

// 某层上焊盘的有效几何
AI.padGeom = function (pad, layer) {
	const nl = pad.layers ? pad.layers.length : 1;
	const w = pad.w, h = pad.h;
	// 通孔焊盘（跨 >2 层）：按整块焊盘在全层生效（编辑器 DRC 实测按焊盘+槽孔算，桶模型会漏判）
	if (pad.shape === 'OVAL' || pad.shape === 'ELLIPSE') {
		const r = Math.min(w, h) / 2;
		const len = Math.max(w, h) - 2 * r;
		if (w >= h) return { kind: 'seg', x1: pad.x - len / 2, y1: pad.y, x2: pad.x + len / 2, y2: pad.y, r: r };
		return { kind: 'seg', x1: pad.x, y1: pad.y - len / 2, x2: pad.x, y2: pad.y + len / 2, r: r };
	}
	return { kind: 'rect', x0: pad.x - w / 2, y0: pad.y - h / 2, x1: pad.x + w / 2, y1: pad.y + h / 2 };
};

// 距离：线段 ↔ 几何
AI.dSegGeom = function (ax, ay, bx, by, g) {
	const G = AI.geom;
	if (g.kind === 'circle') return G.pSeg(g.cx, g.cy, ax, ay, bx, by) - g.r;
	if (g.kind === 'seg') return G.segSeg(ax, ay, bx, by, g.x1, g.y1, g.x2, g.y2) - g.r;
	return G.segRect(ax, ay, bx, by, g.x0, g.y0, g.x1, g.y1);
};
// 距离：点 ↔ 几何
AI.dPointGeom = function (px, py, g) {
	const G = AI.geom;
	if (g.kind === 'circle') return Math.sqrt((px - g.cx) * (px - g.cx) + (py - g.cy) * (py - g.cy)) - g.r;
	if (g.kind === 'seg') return G.pSeg(px, py, g.x1, g.y1, g.x2, g.y2) - g.r;
	return G.pRect(px, py, g.x0, g.y0, g.x1, g.y1);
};
// 距离：几何 ↔ 几何
AI.dGeomGeom = function (a, b) {
	const G = AI.geom;
	if (a.kind === 'rect' && b.kind === 'rect') return G.rectRect(a, b);
	if (a.kind === 'rect') return AI.dSegGeom(b.x1, b.y1, b.x2, b.y2, a) - (b.kind === 'circle' || b.kind === 'seg' ? 0 : 0);
	if (a.kind === 'seg' && b.kind === 'rect') return AI.dSegGeom(a.x1, a.y1, a.x2, a.y2, b);
	if (b.kind === 'seg' && a.kind === 'rect') return AI.dSegGeom(b.x1, b.y1, b.x2, b.y2, a);
	// 圆/胶囊组合
	if (a.kind === 'circle' && b.kind === 'circle') {
		return Math.sqrt((a.cx - b.cx) * (a.cx - b.cx) + (a.cy - b.cy) * (a.cy - b.cy)) - a.r - b.r;
	}
	if (a.kind === 'circle' && b.kind === 'seg') return G.pSeg(a.cx, a.cy, b.x1, b.y1, b.x2, b.y2) - a.r - b.r;
	if (a.kind === 'seg' && b.kind === 'circle') return G.pSeg(b.cx, b.cy, a.x1, a.y1, a.x2, a.y2) - a.r - b.r;
	return G.segSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.r - b.r;
};
// 几何外框（用于粗筛）
AI.geomBBox = function (g) {
	if (g.kind === 'circle') return { x0: g.cx - g.r, y0: g.cy - g.r, x1: g.cx + g.r, y1: g.cy + g.r };
	if (g.kind === 'seg') return { x0: Math.min(g.x1, g.x2) - g.r, y0: Math.min(g.y1, g.y2) - g.r, x1: Math.max(g.x1, g.x2) + g.r, y1: Math.max(g.y1, g.y2) + g.r };
	return g;
};

// ---- 板框真实形状（AI.board.outline，原始板坐标）→ 平移后多边形 + 点到边界的距离 ----
AI.outlineShifted = function () {
	if (AI._outline !== undefined) return AI._outline;
	const o = (AI.board && AI.board.outline) || null;
	if (!o || o.length < 3) { AI._outline = null; return null; }
	const OX = AI.board.x0 || 0, OY = AI.board.y0 || 0;
	AI._outline = o.map(function (p) { return [p[0] - OX, p[1] - OY]; });
	return AI._outline;
};

// { inside, d }：d = 点到板框边界的最小距离（mil）
AI.outlineDist = function (x, y) {
	const P = AI.outlineShifted();
	if (!P) {
		const W = AI.board.w, H = AI.board.h;
		return { inside: (x >= 0 && y >= 0 && x <= W && y <= H), d: Math.min(x, y, W - x, H - y) };
	}
	let inside = false, best = Infinity;
	for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
		const xi = P[i][0], yi = P[i][1], xj = P[j][0], yj = P[j][1];
		const d = AI.geom.pSeg(x, y, xi, yi, xj, yj);
		if (d < best) best = d;
		// 射线法判内外
		if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
	}
	return { inside: inside, d: best };
};

// 铜边缘到板框的净空（>0 合法）。x,y = 圆心/线心，half = 半径/半线宽
AI.edgeClear = function (x, y, half) {
	const r = AI.outlineDist(x, y);
	return (r.inside ? r.d : -r.d) - half;
};

// 主检查入口
AI.check = function (model, opt) {
	const o = opt || {};
	const R = AI.drc;
	const res = { counts: {}, minGap: {}, violations: [], checked: {} };
	function bump(k, excess, info) {
		if (excess < (res.minGap[k] === undefined ? Infinity : res.minGap[k])) res.minGap[k] = +excess.toFixed(3);
		if (excess < 0) {
			res.counts[k] = (res.counts[k] || 0) + 1;
			if (res.violations.length < 300) res.violations.push(Object.assign({ rule: k, excess: +excess.toFixed(3) }, info));
		}
	}
	const tracks = model.tracks, pads = model.pads, vias = model.vias;
	const same = function (a, b) { return a !== null && a !== undefined && a === b; };
	const W = model.board.w, H = model.board.h;

	// pad 的每层几何缓存
	const padLayerGeom = pads.map(function (p) {
		const m = {};
		(p.layers || [1]).forEach(function (l) { m[l] = AI.padGeom(p, l); });
		return m;
	});

	// 1) track ↔ track
	let n = 0;
	for (let i = 0; i < tracks.length; i++) {
		const A = tracks[i], aw = (A.w || 6) / 2;
		for (let j = i + 1; j < tracks.length; j++) {
			const B = tracks[j];
			if (A.layer !== B.layer || same(A.net, B.net)) continue;
			const bw = (B.w || 6) / 2;
			if (Math.max(A.x1, A.x2) + aw + 12 < Math.min(B.x1, B.x2) - bw) continue;
			if (Math.min(A.x1, A.x2) - aw - 12 > Math.max(B.x1, B.x2) + bw) continue;
			if (Math.max(A.y1, A.y2) + aw + 12 < Math.min(B.y1, B.y2) - bw) continue;
			if (Math.min(A.y1, A.y2) - aw - 12 > Math.max(B.y1, B.y2) + bw) continue;
			n++;
			const gap = AI.geom.segSeg(A.x1, A.y1, A.x2, A.y2, B.x1, B.y1, B.x2, B.y2) - aw - bw;
			bump('trackTrack', gap - R.trackTrack, { layer: A.layer, a: A.net, b: B.net });
		}
	}
	res.checked.trackTrack = n;

	// 2) track ↔ pad（逐层）
	n = 0;
	for (let i = 0; i < pads.length; i++) {
		const p = pads[i];
		for (let j = 0; j < tracks.length; j++) {
			const T = tracks[j];
			const g = padLayerGeom[i][T.layer];
			if (!g || same(p.net, T.net)) continue;
			const hw = (T.w || 6) / 2;
			const bb = AI.geomBBox(g);
			if (bb.x1 + hw + 12 < Math.min(T.x1, T.x2) || bb.x0 - hw - 12 > Math.max(T.x1, T.x2)) continue;
			if (bb.y1 + hw + 12 < Math.min(T.y1, T.y2) || bb.y0 - hw - 12 > Math.max(T.y1, T.y2)) continue;
			n++;
			const gap = AI.dSegGeom(T.x1, T.y1, T.x2, T.y2, g) - hw;
			bump('trackPad', gap - R.trackPad, { layer: T.layer, a: T.net, b: p.comp + '.' + p.num, padNet: p.net });
		}
	}
	res.checked.trackPad = n;

	// 3) pad ↔ pad（公共层取最小）
	n = 0;
	for (let i = 0; i < pads.length; i++) {
		const a = pads[i];
		for (let j = i + 1; j < pads.length; j++) {
			const b = pads[j];
			if (same(a.net, b.net)) continue;
			const ls = Object.keys(padLayerGeom[i]).filter(function (l) { return padLayerGeom[j][l]; });
			if (!ls.length) continue;
			let gap = Infinity;
			for (let k = 0; k < ls.length; k++) {
				const g1 = padLayerGeom[i][ls[k]], g2 = padLayerGeom[j][ls[k]];
				const bb1 = AI.geomBBox(g1), bb2 = AI.geomBBox(g2);
				if (bb1.x0 - bb2.x1 > 60 || bb2.x0 - bb1.x1 > 60) continue;
				const d = AI.dGeomGeom(g1, g2);
				if (d < gap) gap = d;
			}
			if (gap === Infinity) continue;
			n++;
			bump('padPad', gap - R.padPad, { a: a.comp + '.' + a.num, aNet: a.net, b: b.comp + '.' + b.num, bNet: b.net });
		}
	}
	res.checked.padPad = n;

	// 4) via ↔ track
	n = 0;
	for (let i = 0; i < vias.length; i++) {
		const V = vias[i], vr = (V.d || 20) / 2;
		for (let j = 0; j < tracks.length; j++) {
			const T = tracks[j];
			if (same(V.net, T.net)) continue;
			const hw = (T.w || 6) / 2;
			n++;
			const gap = AI.geom.pSeg(V.x, V.y, T.x1, T.y1, T.x2, T.y2) - vr - hw;
			bump('viaTrack', gap - R.viaAny, { a: V.net, b: T.net, layer: T.layer });
		}
	}
	res.checked.viaTrack = n;

	// 5) via ↔ pad
	n = 0;
	for (let i = 0; i < vias.length; i++) {
		const V = vias[i], vr = (V.d || 20) / 2;
		for (let j = 0; j < pads.length; j++) {
			const p = pads[j];
			if (same(V.net, p.net)) continue;
			let gap = Infinity;
			const keys = Object.keys(padLayerGeom[j]);
			for (let k = 0; k < keys.length; k++) {
				const d = AI.dPointGeom(V.x, V.y, padLayerGeom[j][keys[k]]) - vr;
				if (d < gap) gap = d;
			}
			if (gap > 60) continue;
			n++;
			bump('viaPad', gap - R.viaAny, { a: V.net, b: p.comp + '.' + p.num, padNet: p.net });
		}
	}
	res.checked.viaPad = n;

	// 6) via ↔ via
	n = 0;
	for (let i = 0; i < vias.length; i++) {
		const A = vias[i], ar = (A.d || 20) / 2, ah = (A.h || 12) / 2;
		for (let j = i + 1; j < vias.length; j++) {
			const B = vias[j], br = (B.d || 20) / 2, bh = (B.h || 12) / 2;
			const c = Math.sqrt((A.x - B.x) * (A.x - B.x) + (A.y - B.y) * (A.y - B.y));
			if (c > 60) continue;
			n++;
			if (!same(A.net, B.net)) bump('viaViaCopper', c - ar - br - R.viaAny, { a: A.net, b: B.net, at: [A.x, A.y] });
			bump('holeHole', c - ah - bh - R.holeHole, { a: A.net, b: B.net, at: [A.x, A.y] });
		}
	}
	res.checked.viaVia = n;

	// 7) 板边（按板框真实多边形，不用外接矩形）
	n = 0;
	for (let i = 0; i < tracks.length; i++) {
		const T = tracks[i], hw = (T.w || 6) / 2;
		let e = Infinity;
		const len = Math.abs(T.x2 - T.x1) + Math.abs(T.y2 - T.y1);
		const steps = Math.max(1, Math.ceil(len / 5));
		for (let s = 0; s <= steps; s++) {
			const t = s / steps;
			const ee = AI.edgeClear(T.x1 + (T.x2 - T.x1) * t, T.y1 + (T.y2 - T.y1) * t, hw);
			if (ee < e) e = ee;
		}
		n++;
		bump('edgeTrack', e - R.edgeTrack, { a: T.net, layer: T.layer, at: [T.x1, T.y1] });
	}
	for (let i = 0; i < vias.length; i++) {
		const V = vias[i], vr = (V.d || 20) / 2, hr = (V.h || 12) / 2;
		const eCopper = AI.edgeClear(V.x, V.y, vr);
		const eHole = AI.edgeClear(V.x, V.y, hr);
		bump('edgeVia', eCopper - R.edgeTrack, { a: V.net, at: [V.x, V.y] });
		bump('edgeHole', eHole - R.edgeHole, { a: V.net, at: [V.x, V.y] });
	}
	res.checked.edge = n;
	return res;
};

// 几何外扩（只给布线栅格用；尺子保持精确）
AI.inflateGeom = function (g, d) {
	if (g.kind === 'rect') return { kind: 'rect', x0: g.x0 - d, y0: g.y0 - d, x1: g.x1 + d, y1: g.y1 + d };
	if (g.kind === 'seg') return { kind: 'seg', x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, r: g.r + d };
	return { kind: 'circle', cx: g.cx, cy: g.cy, r: g.r + d };
};