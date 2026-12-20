// ai_03_grid.js - 栅格与占用（按网络构建掩码，不做近似）
// 核心：布某网 N 之前，把所有「非 N」的铜箔按 halo 光栅化进 mask / maskVia。
//   mask   : 走线用（halo = clearance + 本网半线宽 + 栅格余量）
//   maskVia: 过孔用（halo = clearance + 10 + 栅格余量，全层都要空）
// 语义简单且严格：mask[c]===0 才可走；本网自己的铜不在掩码里，所以可以在自己焊盘上自由出线。
AI.G = {
	PITCH: 5, NX: 0, NY: 0, N: 0, W: 0, H: 0,
	layers: AI.copper.slice(),          // 物理层 id（Demo=6 层 / Demo2=2 层）
	li: (function () { const m = {}; for (let i = 0; i < AI.copper.length; i++) m[AI.copper[i]] = i; return m; })(),
	items: [],          // {net, layers[], geom}
	mask: null, maskVia: null,
	netId: {}, netName: [], nextNet: 1, noNet: 65535,
	stats: { items: 0, maskCells: 0, buildMs: 0, builds: 0 }
};

AI.G.init = function (model) {
	const P = AI.G.PITCH;
	AI.G.layers = AI.copper.slice();
	AI.G.li = (function () { const m = {}; for (let i = 0; i < AI.G.layers.length; i++) m[AI.G.layers[i]] = i; return m; })();
	AI.G.W = model.board.w; AI.G.H = model.board.h;
	AI.G.NX = Math.floor((model.board.w - 1) / P) + 1;
	AI.G.NY = Math.floor((model.board.h - 1) / P) + 1;
	AI.G.N = AI.G.NX * AI.G.NY * AI.G.layers.length;
	AI.G.mask = new Uint8Array(AI.G.N);
	AI.G.maskVia = new Uint8Array(AI.G.N);
	// 失败 pin 的「口袋保护」：{x,y,r,net} —— 除该网自己外，别的网不许进这个圆。
	// 用于第二遍重布：先让别的网让开，失败网再按原顺序布（比整板换顺序温和）。
	AI.G.keepout = null;
	AI.G.koCells = {};   // v1.7：当前网被禁区盖住的格（即使格子里是本网铜也不许走）
	AI.G.items = [];
	AI.G.netId = {}; AI.G.netName = [null]; AI.G.nextNet = 1;
	// 铜本体（每层一个 net 表）：只要格子在「自己的铜」里，就一定可走
	AI.G.copper = [];
	for (let i = 0; i < AI.G.layers.length; i++) AI.G.copper.push(new Uint16Array(AI.G.N));
	// 孔位掩码（2D）：任何孔（过孔/通孔焊盘）中心 18 mil 内都会挡新过孔
	AI.G.holeMask = new Uint8Array(AI.G.NX * AI.G.NY);
	AI.G.viaNear = new Uint8Array(AI.G.NX * AI.G.NY);   // 过孔铜距互斥（2*10+6=26）
	AI.G.buildEdgeField();
	return { NX: AI.G.NX, NY: AI.G.NY, N: AI.G.N };
};

// 板边距离场（2D，mil）：到板框真实多边形的距离；板外为负。
// 旧实现用「外接矩形内缩 3 格」近似，斜切角处既漏挡板外又只给到 15 mil，实测留下 4 条板边违规。
AI.G.buildEdgeField = function () {
	const NX = AI.G.NX, NY = AI.G.NY, P = AI.G.PITCH;
	const f = new Float32Array(NX * NY);
	for (let iy = 0; iy < NY; iy++) {
		for (let ix = 0; ix < NX; ix++) {
			const r = AI.outlineDist(ix * P, iy * P);
			f[iy * NX + ix] = r.inside ? r.d : -r.d;
		}
	}
	AI.G.edgeField = f;
	return f;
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
	// v1.7：槽孔/通孔焊盘的 geom 被外扩过（槽区比焊盘大），但外扩部分**不是真铜** ——
	// 否则本网可以把走线「走」进这块幽灵铜里（Demo 实测 GND 穿过 USB1 槽孔禁区，
	// trackPad 超 3.2 mil）。copperGeom 给出「真实焊盘几何」，copper 表只按它登记。
	// item.cg 要存下来：rip-up 后 rebuildStatic 重建 copper 表时也必须用它（否则幽灵铜又回来）。
	const cg = (flags && flags.copperGeom) ? flags.copperGeom : geom;
	AI.G.items.push({
		net: netId, layers: layers, geom: geom, cg: cg,
		isVia: !!(flags && flags.isVia), hasHole: !!(flags && flags.hasHole),
		label: (flags && flags.label) || ''
	});
	AI.G.stats.items = AI.G.items.length;
	const P = AI.G.PITCH;
	const bb = AI.geomBBox(cg);
	for (let k = 0; k < layers.length; k++) {
		const L = AI.G.li[layers[k]];
		if (L === undefined) continue;
		const cu = AI.G.copper[L];
		for (let iy = AI.G.iy(bb.y0); iy <= AI.G.iy(bb.y1); iy++) {
			for (let ix = AI.G.ix(bb.x0); ix <= AI.G.ix(bb.x1); ix++) {
				if (AI.dPointGeom(ix * P, iy * P, cg) <= 0) {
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

// 把孔中心 N mil 内的格子标住。N = 孔半径 + 过孔孔半径 + 孔距规则（本板 11.811），
// 旧实现写死 21（=6+6+5.9+3，按 Demo 的 5.9 孔距），在 Demo2 上实测放过了一对 22.36 mil 的孔（要求 23.8）。
AI.G.holeR = function () { return AI.drc.viaHole / 2 + AI.drc.viaHole / 2 + AI.drc.holeHole + 1; };
AI.G.markHole = function (geom, radius) {
	const P = AI.G.PITCH, R = radius || AI.G.holeR();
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
			const gReal = AI.padGeom(p, p.layers[k]);      // v1.7：真实焊盘几何（copper 表只按它登记）
			let g = gReal;
			let extra = tht ? (Math.max(p.w, p.h) >= 40 ? 40 : 8) : 0;   // 槽类（USB 屏蔽脚）槽区比焊盘还大
			if (extra) g = AI.inflateGeom(g, extra);
			// 槽孔焊盘：孔距半径要按槽宽算（约 槽半宽 20 + 孔距 6 + 过孔孔半径 6 ≈ 32）
			if (tht && Math.max(p.w, p.h) >= 40) AI.G.markHole(g, 32);
			const key = g.kind + '|' + (g.kind === 'rect' ? [g.x0, g.y0, g.x1, g.y1] : (g.kind === 'seg' ? [g.x1, g.y1, g.x2, g.y2, g.r] : [g.cx, g.cy, g.r])).join(',');
			byGeom[key] = byGeom[key] || { g: g, real: gReal, layers: [] };
			byGeom[key].layers.push(p.layers[k]);
		}
		Object.keys(byGeom).forEach(function (k) { AI.G.addItem(id, byGeom[k].layers, byGeom[k].g, { hasHole: p.layers.length > 2, label: p.comp + '.' + p.num, copperGeom: byGeom[k].real }); });
	}
	// v1.7：NPTH 定位孔（profile.npthHoles）——不是焊盘，API 拿不到；按「带孔异物」登记，
	// 所有网的走线/过孔都要让开（Demo 实测 GND 走线穿过 USB-C 的两个定位孔 → Track|Slot Region 违规）。
	if (AI.npthHoles && AI.npthHoles.length) {
		const nid = AI.G.net('#NPTH');
		for (let i = 0; i < AI.npthHoles.length; i++) {
			const h = AI.npthHoles[i];
			AI.G.addItem(nid, AI.G.layers.slice(), { kind: 'circle', cx: h.x, cy: h.y, r: h.r }, { hasHole: true, label: 'NPTH' });
		}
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
AI.G.buildMasks = function (netId, width, marginOverride) {
	const t0 = Date.now();
	const mask = AI.G.mask, maskVia = AI.G.maskVia;
	mask.fill(0); maskVia.fill(0);
	AI.G.koCells = {};
	const P = AI.G.PITCH;
	// 栅格离散余量：A* 已禁止对角切角，且掩码按「格心到铜面距离」判定，走线几何就落在格心上，
	// 因此余量 1 mil 已足够（实测间距仍有 6.x mil，DRC 下限 5.9055）。原 3 mil 会把
	// 29 mil 间隙的大焊盘排（右边一排 30x70 测试焊盘）挤成 0 格通道，直接封死整排。
	// marginOverride：宽线（GND/3V3，w>=12）用更大的余量。实测 GND 12 mil 在 USB1 的 VBUS 焊盘旁
	// 会出现 trackPad 短 3.2 mil —— 栅格掩码判的是「格心到铜面」，而线段是从格心到格心画的，
	// 45°/拐角处会切进去一点；6 mil 信号加了余量会把成对/时钟挤死，所以只给宽线加。
	const margin = (marginOverride === undefined || marginOverride === null)
		? (AI.target.margin === undefined ? 1 : AI.target.margin) : marginOverride;
	AI.G.ownK = Math.floor((width / 2) / P);          // 「自己的铜」深度门槛（见 passable）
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
	// 板边禁区：按板框真实多边形（斜切角/圆角）取距离场，不再用外接矩形。
	// 走线：铜边缘 ≥ target.edge；过孔：铜边缘 ≥ target.edge 且孔边缘 ≥ drc.edgeHole。
	const EF = AI.G.edgeField;
	const emTrack = AI.target.edge + width / 2 + 2;
	const emViaCu = AI.target.edge + AI.drc.viaDia / 2 + 2;
	const emViaHole = AI.drc.edgeHole + AI.drc.viaHole / 2 + 2;
	const emVia = Math.max(emViaCu, emViaHole);
	const cells2D = AI.G.NX * AI.G.NY;
	for (let L = 0; L < AI.G.layers.length; L++) {
		const base = L * cells2D;
		for (let i = 0; i < cells2D; i++) {
			const d = EF[i];
			if (d < emTrack) { mask[base + i] = 1; marked++; }
			if (d < emVia) maskVia[base + i] = 1;
		}
	}
	// 口袋保护（第二遍重布才有）：别的网不许进失败 pin 周围 r 内
	const KO = AI.G.keepout;
	if (KO && KO.length) {
		for (let k = 0; k < KO.length; k++) {
			const ko = KO[k];
			if (ko.net !== null && ko.net !== undefined && AI.G.net(ko.net) === netId) continue;
			// only（v1.3）：只封 listed 这几个网。用于「走廊提示」——把某几条线赶出过窄的窗口，
			// 而不是给整板加一片禁区（后者会把别人的出线口一起封死，实测失败 pin 1→6）。
			if (ko.only && ko.only.length) {
				let hit = false;
				for (let q = 0; q < ko.only.length; q++) { if (AI.G.net(ko.only[q]) === netId) { hit = true; break; } }
				if (!hit) continue;
			}
			// 矩形禁区（v1.3）：{x0,y0,x1,y1}。圆封不住「焊盘排上方那一条窄带」，
			// 只能封掉整条带才逼得出「从下方入场」（实测只封圆时 B 从圆的上下两侧绕过去，结论不变）。
			const isRect = (ko.x0 !== undefined && ko.x1 !== undefined && ko.y0 !== undefined && ko.y1 !== undefined);
			const KX0 = isRect ? ko.x0 : ko.x - ko.r;
			const KX1 = isRect ? ko.x1 : ko.x + ko.r;
			const KY0 = isRect ? ko.y0 : ko.y - ko.r;
			const KY1 = isRect ? ko.y1 : ko.y + ko.r;
			const ix0 = AI.G.ix(KX0), ix1 = AI.G.ix(KX1);
			const iy0 = AI.G.iy(KY0), iy1 = AI.G.iy(KY1);
			const rr = isRect ? Infinity : ko.r * ko.r;
			for (let L = 0; L < AI.G.layers.length; L++) {
				const base = L * cells2D;
				for (let iy = iy0; iy <= iy1; iy++) {
					for (let ix = ix0; ix <= ix1; ix++) {
						const dx = ix * P - ko.x, dy = iy * P - ko.y;
						if (dx * dx + dy * dy > rr) continue;
						const c = base + iy * AI.G.NX + ix;
						mask[c] = 1; maskVia[c] = 1; marked++;
						AI.G.koCells[c] = 1;
					}
				}
			}
		}
	}
	AI.G.stats.maskCells = marked;
	AI.G.stats.buildMs += Date.now() - t0;
	AI.G.stats.builds++;
	return marked;
};

// 掩码按「目标网的线宽」构建时顺带记下「自己的铜要有多深」的门槛：
// 走线有宽度，穿过窄铜（QFP 焊盘只有 11.8 mil 高）时铜会从焊盘边缘溢出去，
// 实测 GND 12 mil 走线从 GND 焊盘里斜穿出去，离旁边 I2C_SCL 焊盘只剩 5.93 mil（要求 5.98）。
// k = floor(半线宽 / 栅格)：w6 → 0（保持细间距出线原有的宽松度），w10/w12/w14 → 1。
AI.G.ownK = 0;
AI.G.passable = function (c, netId) {
	if (AI.G.koCells && AI.G.koCells[c]) return false;   // v1.7：禁区格不许走（哪怕格里有本网铜）
	if (AI.G.mask[c] === 0) return true;
	// 落在自己的铜里才可能可走（密集引脚出线靠这条）
	const NX = AI.G.NX, NY = AI.G.NY;
	const li = (c / (NX * NY)) | 0;
	const cu = AI.G.copper[li];
	if (cu[c] !== netId) return false;
	const k = AI.G.ownK;
	if (!k) return true;
	const ix = c % NX, iy = ((c / NX) | 0) % NY;
	for (let dy = -k; dy <= k; dy++) {
		const yy = iy + dy;
		if (yy < 0 || yy >= NY) return false;
		const row = yy * NX;
		for (let dx = -k; dx <= k; dx++) {
			const xx = ix + dx;
			if (xx < 0 || xx >= NX) return false;
			if (cu[row + xx] !== netId) return false;
		}
	}
	return true;
};
AI.G.viaOk = function (c, netId) {
	// 只在 maskVia 上判定：它只含「别人的铜 + 别人的孔」，本网自己的铜不在里面，
	// 所以「过孔落在自己走线上」自然是合法的；而绕过这条会撞别人 —— 不做铜本体豁免。
	const NX = AI.G.NX, NY = AI.G.NY;
	const ix = c % NX, iy = ((c / NX) | 0) % NY;
	if (AI.G.holeMask[iy * NX + ix] !== 0) return false;   // 孔距（含同网）
	if (AI.G.viaNear[iy * NX + ix] !== 0) return false;    // 过孔铜距 >= 26（含同网）
	for (let L = 0; L < AI.G.layers.length; L++) {
		if (AI.G.maskVia[(L * NY + iy) * NX + ix] !== 0) return false;
	}
	return true;
};

// 标记过孔铜距互斥区：2*半径 + clearance（本板 5.9843）+ 余量
AI.G.markViaNear = function (x, y) {
	const P = AI.G.PITCH, R = AI.drc.viaDia / 2 + AI.drc.viaDia / 2 + AI.drc.viaAny + 1;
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
	for (let i = 0; i < AI.G.layers.length; i++) AI.G.copper[i].fill(0);
	AI.G.holeMask.fill(0);
	AI.G.viaNear.fill(0);
	for (let i = 0; i < AI.G.items.length; i++) AI.G.markItemStatic(AI.G.items[i]);
};

AI.G.markItemStatic = function (item) {
	const P = AI.G.PITCH;
	const cg = item.cg || item.geom;                 // v1.7：copper 表只能用真实铜几何（不能用外扩的槽区）
	const bb = AI.geomBBox(cg);
	for (let k = 0; k < item.layers.length; k++) {
		const L = AI.G.li[item.layers[k]];
		if (L === undefined) continue;
		const cu = AI.G.copper[L];
		for (let iy = AI.G.iy(bb.y0); iy <= AI.G.iy(bb.y1); iy++) {
			for (let ix = AI.G.ix(bb.x0); ix <= AI.G.ix(bb.x1); ix++) {
				if (AI.dPointGeom(ix * P, iy * P, cg) <= 0) {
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
		AI.G.markHoleAt(cx, cy, AI.G.holeR());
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

// 焊盘内逃逸孔（label = 'PV:comp|num'）：可单独增删，不参与 removeRouted 的按网清理
AI.G.addPadVia = function (netId, x, y, d, key) {
	AI.G.addItem(netId, AI.G.layers, { kind: 'circle', cx: x, cy: y, r: d / 2 }, { isVia: true, hasHole: true, label: 'PV:' + key });
	AI.G.markViaNear(x, y);
};
AI.G.removeItemByLabel = function (label) {
	const keep = [];
	for (let i = 0; i < AI.G.items.length; i++) if (AI.G.items[i].label !== label) keep.push(AI.G.items[i]);
	const removed = AI.G.items.length - keep.length;
	AI.G.items = keep;
	if (removed) AI.G.rebuildStatic();
	return removed;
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