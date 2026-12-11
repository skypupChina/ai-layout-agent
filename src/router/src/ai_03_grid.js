// ai_03_grid.js - 栅格与占用（按网络构建掩码，不做近似）
// 核心：布某网 N 之前，把所有「非 N」的铜箔按 halo 光栅化进 mask / maskVia。
//   mask   : 走线用（halo = clearance + 本网半线宽 + 栅格余量）
//   maskVia: 过孔用（halo = clearance + 10 + 栅格余量，全层都要空）
// 语义简单且严格：mask[c]===0 才可走；本网自己的铜不在掩码里，所以可以在自己焊盘上自由出线。
AI.G = {
	PITCH: 5, NX: 0, NY: 0, N: 0, W: 0, H: 0,
	layers: [1, 15, 16, 17, 18, 2],
	li: { 1: 0, 15: 1, 16: 2, 17: 3, 18: 4, 2: 5 },
	items: [],          // {net, layers[], geom}
	mask: null, maskVia: null,
	netId: {}, netName: [], nextNet: 1, noNet: 65535,
	stats: { items: 0, maskCells: 0, buildMs: 0, builds: 0 }
};

AI.G.init = function (model) {
	const P = AI.G.PITCH;
	AI.G.W = model.board.w; AI.G.H = model.board.h;
	AI.G.NX = Math.floor((model.board.w - 1) / P) + 1;
	AI.G.NY = Math.floor((model.board.h - 1) / P) + 1;
	AI.G.N = AI.G.NX * AI.G.NY * AI.G.layers.length;
	AI.G.mask = new Uint8Array(AI.G.N);
	AI.G.maskVia = new Uint8Array(AI.G.N);
	AI.G.items = [];
	AI.G.netId = {}; AI.G.netName = [null]; AI.G.nextNet = 1;
	// 铜本体（每层一个 net 表）：只要格子在「自己的铜」里，就一定可走
	AI.G.copper = [];
	for (let i = 0; i < 6; i++) AI.G.copper.push(new Uint16Array(AI.G.N));
	// 孔位掩码（2D）：任何孔（过孔/通孔焊盘）中心 18 mil 内都会挡新过孔
	AI.G.holeMask = new Uint8Array(AI.G.NX * AI.G.NY);
	AI.G.viaNear = new Uint8Array(AI.G.NX * AI.G.NY);   // 过孔铜距互斥（2*10+6=26）
	return { NX: AI.G.NX, NY: AI.G.NY, N: AI.G.N };
};

AI.G.net = function (name) {
	const key = (name === null || name === undefined) ? '__NONET__' : String(name);
	if (AI.G.netId[key] === undefined) {
		const id = (key === '__NONET__') ? AI.G.noNet : AI.G.nextNet++;
		AI.G.netId[key] = id;
		if (id !== AI.G.noNet) AI.G.netName[id] = key;
	}
	return AI.G.netId[key];
};

AI.G.ix = function (x) { const i = Math.round(x / AI.G.PITCH); return i < 0 ? 0 : (i >= AI.G.NX ? AI.G.NX - 1 : i); };
AI.G.iy = function (y) { const i = Math.round(y / AI.G.PITCH); return i < 0 ? 0 : (i >= AI.G.NY ? AI.G.NY - 1 : i); };
AI.G.cell = function (li, ix, iy) { return (li * AI.G.NY + iy) * AI.G.NX + ix; };
AI.G.cellXY = function (c) {
	const ix = c % AI.G.NX;
	const iy = ((c / AI.G.NX) | 0) % AI.G.NY;
	const li = (c / (AI.G.NX * AI.G.NY)) | 0;
	return { li: li, ix: ix, iy: iy, x: ix * AI.G.PITCH, y: iy * AI.G.PITCH };
};

// 登记一块铜（不立即光栅化，等 buildMasks 按目标网络筛）
AI.G.addItem = function (netId, layers, geom, flags) {
	AI.G.items.push({
		net: netId, layers: layers, geom: geom,
		isVia: !!(flags && flags.isVia), hasHole: !!(flags && flags.hasHole),
		label: (flags && flags.label) || ''
	});
	AI.G.stats.items = AI.G.items.length;
	// 铜本体标进 copper（格子中心落在铜内），供「自己的铜永远可走」判定
	const P = AI.G.PITCH;
	const bb = AI.geomBBox(geom);
	for (let k = 0; k < layers.length; k++) {
		const L = AI.G.li[layers[k]];
		if (L === undefined) continue;
		const cu = AI.G.copper[L];
		for (let iy = AI.G.iy(bb.y0); iy <= AI.G.iy(bb.y1); iy++) {
			for (let ix = AI.G.ix(bb.x0); ix <= AI.G.ix(bb.x1); ix++) {
				if (AI.dPointGeom(ix * P, iy * P, geom) <= 0) {
					const c = (L * AI.G.NY + iy) * AI.G.NX + ix;
					if (cu[c] === 0) cu[c] = netId;
				}
			}
		}
	}
	// 孔位掩码：过孔、通孔焊盘
	if ((flags && (flags.isVia || flags.hasHole))) {
		AI.G.markHole(geom);
	}
};

// 把孔中心 18 mil 内的格子标住（孔距 5.9 + 两倍孔半径 6）
AI.G.markHole = function (geom, radius) {
	const P = AI.G.PITCH, R = radius || 21;
	// 槽孔（seg/rect）按「孔的中心线/中心区」标记：胶囊取脊柱，矩形取中心线
	const cx = geom.kind === 'circle' ? geom.cx : (geom.kind === 'seg' ? (geom.x1 + geom.x2) / 2 : (geom.x0 + geom.x1) / 2);
	const cy = geom.kind === 'circle' ? geom.cy : (geom.kind === 'seg' ? (geom.y1 + geom.y2) / 2 : (geom.y0 + geom.y1) / 2);
	const ix0 = AI.G.ix(cx - R), ix1 = AI.G.ix(cx + R), iy0 = AI.G.iy(cy - R), iy1 = AI.G.iy(cy + R);
	for (let iy = iy0; iy <= iy1; iy++) {
		for (let ix = ix0; ix <= ix1; ix++) {
			const dx = ix * P - cx, dy = iy * P - cy;
			if (dx * dx + dy * dy <= R * R) AI.G.holeMask[iy * AI.G.NX + ix] = 1;
		}
	}
};

AI.G.loadPads = function (model) {
	const t0 = Date.now();
	for (let i = 0; i < model.pads.length; i++) {
		const p = model.pads[i];
		if (!p.layers || !p.layers.length) continue;
		const id = AI.G.net(p.net);
		const byGeom = {};
		const tht = (p.layers.length > 2);
		for (let k = 0; k < p.layers.length; k++) {
			let g = AI.padGeom(p, p.layers[k]);
			let extra = tht ? (Math.max(p.w, p.h) >= 40 ? 40 : 8) : 0;   // 槽类（USB 屏蔽脚）槽区比焊盘还大
			if (extra) g = AI.inflateGeom(g, extra);
			// 槽孔焊盘：孔距半径要按槽宽算（约 槽半宽 20 + 孔距 6 + 过孔孔半径 6 ≈ 32）
			if (tht && Math.max(p.w, p.h) >= 40) AI.G.markHole(g, 32);
			const key = g.kind + '|' + (g.kind === 'rect' ? [g.x0, g.y0, g.x1, g.y1] : (g.kind === 'seg' ? [g.x1, g.y1, g.x2, g.y2, g.r] : [g.cx, g.cy, g.r])).join(',');
			byGeom[key] = byGeom[key] || { g: g, layers: [] };
			byGeom[key].layers.push(p.layers[k]);
		}
		Object.keys(byGeom).forEach(function (k) { AI.G.addItem(id, byGeom[k].layers, byGeom[k].g, { hasHole: p.layers.length > 2, label: p.comp + '.' + p.num }); });
	}
	AI.G.stats.padLoadMs = Date.now() - t0;
	return AI.G.items.length;
};

AI.G.addTrack = function (netId, layer, x1, y1, x2, y2, w, tag) {
	AI.G.addItem(netId, [layer], { kind: 'seg', x1: x1, y1: y1, x2: x2, y2: y2, r: w / 2 }, { label: (tag || 'R') + ':' + (AI.G.netName[netId] || netId) });
};
AI.G.addVia = function (netId, x, y, d, tag) {
	AI.G.addItem(netId, AI.G.layers, { kind: 'circle', cx: x, cy: y, r: d / 2 }, { isVia: true, hasHole: true, label: (tag || 'RV') + ':' + (AI.G.netName[netId] || netId) });
	AI.G.markViaNear(x, y);
};

// 为某网构建掩码：haloTrack = clearance + 半线宽 + 余量；haloVia 固定
AI.G.buildMasks = function (netId, width) {
	const t0 = Date.now();
	const mask = AI.G.mask, maskVia = AI.G.maskVia;
	mask.fill(0); maskVia.fill(0);
	const P = AI.G.PITCH;
	const margin = 3;                                  // 栅格离散余量（对角切角已由 A* 禁止，3 足够）
	const haloTrack = AI.target.clearance + width / 2 + margin;
	const haloVia = AI.target.clearance + AI.drc.viaDia / 2 + margin;
	let marked = 0;
	for (let it = 0; it < AI.G.items.length; it++) {
		const item = AI.G.items[it];
		const sameNet = (item.net === netId);
		// 自己的普通铜不挡自己；但自己的过孔/通孔焊盘仍要参与「孔距」约束
		if (sameNet && !item.isVia && !item.hasHole) continue;
		const bb = AI.geomBBox(item.geom);
		const ix0 = AI.G.ix(bb.x0 - haloVia), ix1 = AI.G.ix(bb.x1 + haloVia);
		const iy0 = AI.G.iy(bb.y0 - haloVia), iy1 = AI.G.iy(bb.y1 + haloVia);
		for (let k = 0; k < item.layers.length; k++) {
			const L = AI.G.li[item.layers[k]];
			if (L === undefined) continue;
			const base = L * AI.G.NY * AI.G.NX;
			for (let iy = iy0; iy <= iy1; iy++) {
				const row = base + iy * AI.G.NX;
				for (let ix = ix0; ix <= ix1; ix++) {
					const d = AI.dPointGeom(ix * P, iy * P, item.geom);
					if (d <= haloVia) {
						const c = row + ix;
						maskVia[c] = 1;
						if (d <= haloTrack && !sameNet) { mask[c] = 1; marked++; }
					}
				}
			}
		}
	}
	// 板边禁区：走线/过孔必须离板框 >= edge + 半线宽（A* 之前完全没查这个）
	const em = AI.target.edge + width / 2 + 2;
	const b0 = Math.min(3, Math.floor(em / P));
	for (let L = 0; L < 6; L++) {
		const base = L * AI.G.NY * AI.G.NX;
		for (let iy = 0; iy < AI.G.NY; iy++) {
			const row = base + iy * AI.G.NX;
			const edgeRow = (iy < b0 || iy >= AI.G.NY - b0);
			if (edgeRow) { for (let ix = 0; ix < AI.G.NX; ix++) mask[row + ix] = 1; continue; }
			for (let ix = 0; ix < b0; ix++) { mask[row + ix] = 1; mask[row + AI.G.NX - 1 - ix] = 1; }
		}
	}
	AI.G.stats.maskCells = marked;
	AI.G.stats.buildMs += Date.now() - t0;
	AI.G.stats.builds++;
	return marked;
};

AI.G.passable = function (c, netId) {
	if (AI.G.mask[c] === 0) return true;
	// 落在自己的铜里 → 一定可走（密集引脚出线靠这条）
	const li = (c / (AI.G.NX * AI.G.NY)) | 0;
	return AI.G.copper[li][c] === netId;
};
AI.G.viaOk = function (c, netId) {
	// 只在 maskVia 上判定：它只含「别人的铜 + 别人的孔」，本网自己的铜不在里面，
	// 所以「过孔落在自己走线上」自然是合法的；而绕过这条会撞别人 —— 不做铜本体豁免。
	const NX = AI.G.NX, NY = AI.G.NY;
	const ix = c % NX, iy = ((c / NX) | 0) % NY;
	if (AI.G.holeMask[iy * NX + ix] !== 0) return false;   // 孔距（含同网）
	if (AI.G.viaNear[iy * NX + ix] !== 0) return false;    // 过孔铜距 >= 26（含同网）
	for (let L = 0; L < 6; L++) {
		if (AI.G.maskVia[(L * NY + iy) * NX + ix] !== 0) return false;
	}
	return true;
};

// 标记过孔铜距互斥区（26 mil：2*半径 + clearance）
AI.G.markViaNear = function (x, y) {
	const P = AI.G.PITCH, R = 26;
	const ix0 = AI.G.ix(x - R), ix1 = AI.G.ix(x + R), iy0 = AI.G.iy(y - R), iy1 = AI.G.iy(y + R);
	for (let iy = iy0; iy <= iy1; iy++) {
		for (let ix = ix0; ix <= ix1; ix++) {
			const dx = ix * P - x, dy = iy * P - y;
			if (dx * dx + dy * dy <= R * R) AI.G.viaNear[iy * AI.G.NX + ix] = 1;
		}
	}
};
// ---- rip-up 支持：按标签移除某网「布线产生的铜」，并从剩余 items 重建静态掩码 ----
AI.G.rebuildStatic = function () {
	for (let i = 0; i < 6; i++) AI.G.copper[i].fill(0);
	AI.G.holeMask.fill(0);
	AI.G.viaNear.fill(0);
	for (let i = 0; i < AI.G.items.length; i++) AI.G.markItemStatic(AI.G.items[i]);
};

AI.G.markItemStatic = function (item) {
	const P = AI.G.PITCH;
	const bb = AI.geomBBox(item.geom);
	for (let k = 0; k < item.layers.length; k++) {
		const L = AI.G.li[item.layers[k]];
		if (L === undefined) continue;
		const cu = AI.G.copper[L];
		for (let iy = AI.G.iy(bb.y0); iy <= AI.G.iy(bb.y1); iy++) {
			for (let ix = AI.G.ix(bb.x0); ix <= AI.G.ix(bb.x1); ix++) {
				if (AI.dPointGeom(ix * P, iy * P, item.geom) <= 0) {
					const c = (L * AI.G.NY + iy) * AI.G.NX + ix;
					if (cu[c] === 0) cu[c] = item.net;
				}
			}
		}
	}
	if (item.isVia || item.hasHole) {
		const g = item.geom;
		const cx = g.kind === 'circle' ? g.cx : (g.kind === 'seg' ? (g.x1 + g.x2) / 2 : (g.x0 + g.x1) / 2);
		const cy = g.kind === 'circle' ? g.cy : (g.kind === 'seg' ? (g.y1 + g.y2) / 2 : (g.y0 + g.y1) / 2);
		AI.G.markHoleAt(cx, cy, 21);
	}
	if (item.isVia) {
		const g = item.geom;
		if (g.kind === 'circle') AI.G.markViaNear(g.cx, g.cy);
	}
};

AI.G.markHoleAt = function (cx, cy, R) {
	const P = AI.G.PITCH;
	const ix0 = AI.G.ix(cx - R), ix1 = AI.G.ix(cx + R), iy0 = AI.G.iy(cy - R), iy1 = AI.G.iy(cy + R);
	for (let iy = iy0; iy <= iy1; iy++) {
		for (let ix = ix0; ix <= ix1; ix++) {
			const dx = ix * P - cx, dy = iy * P - cy;
			if (dx * dx + dy * dy <= R * R) AI.G.holeMask[iy * AI.G.NX + ix] = 1;
		}
	}
};

// 移除某网由「布线」产生的走线/过孔（保留焊盘、fanout 短桩 S:、矩阵预布 M:）
AI.G.removeRouted = function (netName) {
	const suffix = ':' + netName;
	const keep = [];
	let removed = 0;
	for (let i = 0; i < AI.G.items.length; i++) {
		const it = AI.G.items[i];
		const l = it.label || '';
		const isRouted = (l.indexOf('R:') === 0 || l.indexOf('RV:') === 0) && l.slice(-suffix.length) === suffix;
		if (isRouted) { removed++; continue; }
		keep.push(it);
	}
	AI.G.items = keep;
	AI.G.rebuildStatic();
	return removed;
};