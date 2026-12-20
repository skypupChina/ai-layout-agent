// ai_01_model.js - 板模型：器件位姿 + 封装焊盘真实几何 + 网表映射 + 现有铜箔

// 冷启动后第一次 openDocument 可能返回空 tabId，统一在这里重试（等待工程就绪）
AI.openPcb = async function () {
	let tabId = null;
	for (let i = 0; i < 6 && !tabId; i++) {
		tabId = await eda.dmt_EditorControl.openDocument(AI.pcbUuid);
		if (tabId) break;
		try { await eda.dmt_Project.waitForReady(); } catch (e) { }
		await new Promise(function (r) { setTimeout(r, 1500); });
	}
	if (!tabId) throw new Error('openDocument 返回空 tabId');
	const ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId);
	return { tabId: tabId, ready: ready };
};

AI.buildModel = async function () {
	const t0 = Date.now();
	const model = {
		version: AI.version, board: AI.board,
		comps: [], fps: {}, pads: [], tracks: [], vias: [],
		stats: {}, ms: 0
	};

	// --- 1) 器件 ---
	const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
	for (let i = 0; i < comps.length; i++) {
		const c = comps[i];
		const fp = c.getState_Footprint();
		model.comps.push({
			d: c.getState_Designator(), id: c.getState_PrimitiveId(),
			x: c.getState_X(), y: c.getState_Y(),
			rot: c.getState_Rotation() || 0, layer: c.getState_Layer() || 1,
			fp: fp ? fp.uuid : null, fpName: fp ? fp.name : null
		});
	}
	model.stats.comps = model.comps.length;

	// --- 1b) 坐标平移：板框最小角 (x0,y0) → (0,0)。emit 落板时再平移回去。 ---
	const OX = AI.board.x0 || 0, OY = AI.board.y0 || 0;
	if (OX !== 0 || OY !== 0) {
		for (let i = 0; i < model.comps.length; i++) { model.comps[i].x -= OX; model.comps[i].y -= OY; }
	}

	// --- 2) 封装焊盘几何（每个封装只取一次） ---
	for (let i = 0; i < model.comps.length; i++) {
		const u = model.comps[i].fp;
		if (!u || model.fps[u]) continue;
		let g = null;
		try { g = await eda.lib_Footprint.getGeometry(u, 'project'); } catch (e) { g = null; }
		if (!g) { model.fps[u] = { missing: true, pads: [] }; continue; }
		model.fps[u] = {
			name: model.comps[i].fpName,
			body: g.bodyBBox || null,
			pads: (g.pads || []).map(function (p) {
				return {
					n: String(p.padNumber), x: p.x, y: p.y,
					w: p.width, h: p.height, rot: p.rotation || 0,
					shape: p.shape, type: p.type, plated: !!p.plated,
					layers: p.layerIds || null
				};
			})
		};
	}
	model.stats.fps = Object.keys(model.fps).length;
	model.stats.fpMissing = Object.keys(model.fps).filter(function (k) { return model.fps[k].missing; }).length;

	// --- 3) 焊盘绝对坐标（旋转 = 器件旋转 + 焊盘自身旋转，本板全为 0） ---
	const padIndex = {};   // "DES|pinnum" -> pad
	for (let i = 0; i < model.comps.length; i++) {
		const c = model.comps[i];
		const F = model.fps[c.fp];
		if (!F || F.missing) continue;
		const th = c.rot * Math.PI / 180, cs = Math.cos(th), sn = Math.sin(th);
		const odd = Math.abs(Math.round(c.rot / 90)) % 2 === 1;
		for (let k = 0; k < F.pads.length; k++) {
			const p = F.pads[k];
			const px = p.x * cs - p.y * sn;
			const py = p.x * sn + p.y * cs;
			let layers = (p.layers && p.layers.length) ? p.layers.slice() : [c.layer];
			// 底层放置的器件：封装几何报的是顶层层号 → 映射到底层
			// （Demo2 实测：12 个 TinyPad 测试点在底层，放置焊盘 195 顶 / 12 底）
			if ((c.layer || 1) === 2 && layers.length === 1 && layers[0] === 1) layers = [2];
			const pad = {
				comp: c.d, compId: c.id, num: p.n, net: null,
				x: c.x + px, y: c.y + py,
				w: odd ? p.h : p.w, h: odd ? p.w : p.h,
				shape: p.shape, plated: p.plated, layers: layers
			};
			model.pads.push(pad);
			padIndex[c.d + '|' + p.n] = pad;
		}
	}
	model.stats.pads = model.pads.length;

	// --- 4) 网表 → 焊盘网络（Protel2：'(' + 网络名 + 'DES-PIN ...' 行 + ')'） ---
	model.netlist = { ok: false };
	try {
		const f = await eda.pcb_ManufactureData.getNetlistFile('AI-NET', 'Protel2');
		let txt = null;
		if (f) {
			try { txt = await f.text(); } catch (e) { txt = null; }
			if (txt === null && f.size) {
				try { txt = await new Response(f).text(); } catch (e) { }
			}
		}
		if (txt) {
			const lines = txt.split(/\r?\n/);
			let curName = null, curPins = null, groups = 0, hits = 0, miss = 0;
			const netNames = [];
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i].trim();
				if (!line) continue;
				if (line === '(') { curName = null; curPins = []; continue; }
				if (line === ')') {
					if (curName && curPins) {
						groups++;
						netNames.push(curName);
						for (let j = 0; j < curPins.length; j++) {
							const key = curPins[j];
							const pad = padIndex[key];
							if (pad) { pad.net = curName; hits++; } else { miss++; }
						}
					}
					curName = null; curPins = null; continue;
				}
				if (curName === null) { curName = line.split(/\s+/)[0]; continue; }
				if (curPins) {
					const tok = line.split(/\s+/)[0];
					const dash = tok.lastIndexOf('-');
					if (dash > 0) curPins.push(tok.slice(0, dash) + '|' + tok.slice(dash + 1));
				}
			}
			model.netlist = { ok: true, nets: groups, hits: hits, miss: miss, names: netNames };
			model.stats.nets = groups;
		} else {
			model.netlist = { ok: false, err: 'netlist blob text unavailable' };
		}
	} catch (e) {
		model.netlist = { ok: false, err: String(e && e.message) };
	}

	// --- 5) 现有铜箔（用于 M0 标定 / 后续清线） ---
	const lines = (await eda.pcb_PrimitiveLine.getAll()) || [];
	for (let i = 0; i < lines.length; i++) {
		const L = lines[i];
		model.tracks.push({
			id: L.getState_PrimitiveId(),
			net: L.getState_Net(), layer: L.getState_Layer(),
			x1: L.getState_StartX(), y1: L.getState_StartY(),
			x2: L.getState_EndX(), y2: L.getState_EndY(),
			w: L.getState_LineWidth()
		});
	}
	const vias = (await eda.pcb_PrimitiveVia.getAll()) || [];
	for (let i = 0; i < vias.length; i++) {
		const v = vias[i];
		model.vias.push({
			net: v.getState_Net(), x: v.getState_X(), y: v.getState_Y(),
			d: v.getState_Diameter(), h: v.getState_HoleDiameter()
		});
	}
	model.stats.tracks = model.tracks.length;
	model.stats.vias = model.vias.length;
	model.ms = Date.now() - t0;
	return model;
};

// ---- G1.5 晶振放置门禁（只读；不改板、不清线、不布线）----
// 判据（profile.clockPlacement）：晶振焊盘 ↔ MCU 对应 OSC 脚 ≤ mcuMaxDist；负载电容 ↔ 晶振 ≤ capMaxDist；同层。
// 不通过就*中断*，只给 suggestMove{dx,dy} + 人工提示——长走线硬连晶振是禁止的返工方向。
AI.placementCheck = function (model, opt) {
	const cfg = (opt && opt.config) || AI.clockPlacement || {};
	const mcuMax = (cfg.mcuMaxDist === undefined) ? 300 : cfg.mcuMaxDist;
	const capMax = (cfg.capMaxDist === undefined) ? 150 : cfg.capMaxDist;
	const sameLayer = !(cfg.requireSameLayer === false);
	const OX = AI.board.x0 || 0, OY = AI.board.y0 || 0;
	const res = {
		gate: 'G1.5', ok: true, reason: null,
		limit: { mcu: mcuMax, cap: capMax, requireSameLayer: sameLayer },
		crystal: null, mcu: null, nets: [], caps: [], worst: null,
		suggestMove: null, manual: null, warn: []
	};
	if (!model || !model.pads || !model.pads.length) {
		res.ok = false; res.reason = 'no-pads';
		res.manual = '模型里没有焊盘（网表未导入？）——先确认 S3 导入与网表，再谈放置。';
		return res;
	}

	// 1) 时钟网：AI.netClass === 'clock'（OSC1/OSC2、OSC_IN/OSC_OUT、XTAL*）
	const clockNet = {};
	model.pads.forEach(function (p) {
		if (p.net === null || p.net === undefined) return;
		if (AI.netClass(p.net) === 'clock') clockNet[String(p.net)] = 1;
	});
	// profile.clocks 里点名但 netClass 没归到 clock 的，也算（防止命名差异）
	(AI.clocks || []).forEach(function (n) { if (model.pads.some(function (p) { return p.net === n; })) clockNet[n] = 1; });
	const netNames = Object.keys(clockNet).sort();
	if (!netNames.length) {
		res.ok = false; res.reason = 'no-clock-net';
		res.manual = '找不到时钟网（OSC*/XTAL*）——先确认晶振在原理图上接到了 MCU，再谈放置门禁。';
		return res;
	}

	// 2) 器件归类（按**角色**，不按位号前缀）
	//    本板实测位号不是 X1/U3：晶振是 `8M`（4 脚贴片）、MCU 是 `APM32F407RGT6`（LQFP-64）。
	//    所以先按「谁接在时钟网上」筛，再看脚数与时钟脚数定角色：
	//    MCU    = 时钟器件里总脚数最多；
	//    晶振   = 除 MCU 外、同时接 ≥2 个时钟脚的器件（有 X*/Y* 位号时优先，其次脚数最少）；
	//    负载电容 = 只接 1 个时钟脚、其余脚接地的 C*。
	const compsByDes = {};
	model.comps.forEach(function (c) { compsByDes[c.d] = c; });
	const padsByComp = {};
	model.pads.forEach(function (p) { (padsByComp[p.comp] = padsByComp[p.comp] || []).push(p); });
	function clockPads(des) { return (padsByComp[des] || []).filter(function (p) { return p.net !== null && clockNet[String(p.net)]; }); }
	const desList = Object.keys(padsByComp);

	const withClock = desList.filter(function (d) { return clockPads(d).length; });
	let mcu = null;
	withClock.slice().sort(function (a, b) {
		const na = (padsByComp[a] || []).length, nb = (padsByComp[b] || []).length;
		if (na !== nb) return nb - na;                       // 脚数最多 = MCU
		return clockPads(b).length - clockPads(a).length || (a < b ? -1 : 1);
	}).forEach(function (d) { if (!mcu) mcu = d; });

	let crystal = null;
	const others = withClock.filter(function (d) { return d !== mcu; });
	const named = others.filter(function (d) { return /^[XY]\d/.test(d) && clockPads(d).length; });
	const byClockPins = others.filter(function (d) { return clockPads(d).length >= 2 && (padsByComp[d] || []).length <= 8; });
	const pick = (named.length ? named : byClockPins).sort(function (a, b) {
		const na = (padsByComp[a] || []).length, nb = (padsByComp[b] || []).length;
		return na - nb || (a < b ? -1 : 1);                  // 脚数最少 = 晶振本体
	});
	if (pick.length) crystal = pick[0];
	if (!crystal && others.length) {
		// 最后退路：脚数最少、且不是电容的那一个
		const c2 = others.slice().sort(function (a, b) {
			return (padsByComp[a] || []).length - (padsByComp[b] || []).length || (a < b ? -1 : 1);
		});
		if (c2.length) crystal = c2[0];
	}
	if (!crystal || !mcu) {
		res.ok = false; res.reason = !crystal ? 'no-crystal' : 'no-mcu';
		res.manual = !crystal
			? '找不到晶振器件（时钟网上除 MCU 外、同时接 2 个时钟脚的器件）——先确认晶振位号/网表。'
			: '找不到接时钟脚的 MCU —— 先确认晶振接到 MCU 哪两个脚。';
		res.clockComps = withClock.map(function (d) { return { des: d, pads: (padsByComp[d] || []).length, clockPads: clockPads(d).length }; });
		return res;
	}
	const C0 = compsByDes[crystal], U0 = compsByDes[mcu];
	res.crystal = { des: crystal, x: Math.round(C0.x + OX), y: Math.round(C0.y + OY), layer: C0.layer };
	res.mcu = { des: mcu, x: Math.round(U0.x + OX), y: Math.round(U0.y + OY), layer: U0.layer, pins: (padsByComp[mcu] || []).length };

	// 3) 每个时钟网：晶振焊盘 ↔ MCU 焊盘最小距（焊盘中心到中心）
	const cPad = clockPads(crystal), uPad = clockPads(mcu);
	netNames.forEach(function (net) {
		const a = cPad.filter(function (p) { return p.net === net; });
		const b = uPad.filter(function (p) { return p.net === net; });
		if (!a.length || !b.length) {
			res.warn.push({ net: net, why: !a.length ? 'crystal-net-missing' : 'mcu-net-missing' });
			return;
		}
		let best = null;
		a.forEach(function (pa) {
			b.forEach(function (pb) {
				const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
				if (!best || d < best.dist) {
					best = {
						net: net, dist: Math.round(d * 10) / 10,
						crystal: crystal + '.' + pa.num, mcu: mcu + '.' + pb.num,
						crystalXY: [Math.round(pa.x + OX), Math.round(pa.y + OY)],
						mcuXY: [Math.round(pb.x + OX), Math.round(pb.y + OY)],
						crystalLayer: (pa.layers || [1])[0], mcuLayer: (pb.layers || [1])[0],
						// 焊盘中心距之外再给一个「铜边净空」，便于判断是不是仅差几 mil
						edge: Math.round((d - Math.max(pa.w, pa.h) / 2 - Math.max(pb.w, pb.h) / 2) * 10) / 10
					};
				}
			});
		});
		res.nets.push(best);
	});

	// 4) 负载电容：除晶振/MCU 外「只接 1 个时钟脚」的器件（本板位号是 C_OSC1 / C_OSC2，不是 C15）；
	//    取该网最近的「电容焊盘 ↔ 晶振焊盘」中心距
	const capDes = desList.filter(function (d) {
		if (d === crystal || d === mcu) return false;
		const n = clockPads(d).length;
		if (n !== 1) return false;
		if (/^C/i.test(d)) return true;
		return (padsByComp[d] || []).length <= 4;             // 无 C 前缀但只有 2 脚的小器件也当电容
	}).sort();
	capDes.forEach(function (d) {
		const cps = clockPads(d);
		let best = null;
		cps.forEach(function (cp) {
			// 优先比「同网」的晶振焊盘：OSC_IN 的电容要挨着 OSC_IN 那只脚
			const sameNet = cPad.filter(function (p) { return String(p.net) === String(cp.net); });
			const pool = sameNet.length ? sameNet : cPad;
			pool.forEach(function (xp) {
				const dd = Math.hypot(cp.x - xp.x, cp.y - xp.y);
				if (!best || dd < best.dist) {
					best = {
						des: d, net: String(cp.net), dist: Math.round(dd * 10) / 10,
						cap: d + '.' + cp.num, crystal: crystal + '.' + xp.num,
						capXY: [Math.round(cp.x + OX), Math.round(cp.y + OY)],
						crystalXY: [Math.round(xp.x + OX), Math.round(xp.y + OY)],
						layer: (cp.layers || [1])[0]
					};
				}
			});
		});
		if (best) res.caps.push(best);
	});

	// 5) 判定
	const vMCU = res.nets.filter(function (n) { return n.dist > mcuMax; });
	const vLayer = [];
	if (sameLayer) {
		res.nets.forEach(function (n) {
			const cu = compsByDes[crystal].layer || 1, mu = compsByDes[mcu].layer || 1;
			if (cu !== mu) vLayer.push({ net: n.net, crystalLayer: cu, mcuLayer: mu });
		});
	}
	const vCap = res.caps.filter(function (c) { return c.dist > capMax; });
	res.nets.sort(function (a, b) { return b.dist - a.dist; });
	res.worst = res.nets.length ? res.nets[0] : null;
	if (res.worst) res.distance = res.worst.dist;
	res.violations = { mcu: vMCU.length, cap: vCap.length, layer: vLayer.length };
	res.ok = !(vMCU.length || vCap.length || vLayer.length);
	if (res.ok) return res;

	// 6) suggestMove：把晶振（连同负载电容整体）朝 MCU 方向平移到「限值 −10% 余量」以内
	res.reason = vMCU.length ? 'mcu-too-far' : (vCap.length ? 'cap-too-far' : 'layer-mismatch');
	const W = res.worst || res.nets[0] || null;
	let xs = res.crystal.x, ys = res.crystal.y;
	if (W) {
		const need = W.dist - mcuMax;
		xs = W.crystalXY[0]; ys = W.crystalXY[1];
		const xt = W.mcuXY[0], yt = W.mcuXY[1];
		let ux = xt - xs, uy = yt - ys;
		const L = Math.hypot(ux, uy) || 1;
		ux /= L; uy /= L;
		const step = need + Math.max(10, mcuMax * 0.1);          // 额外留 10% 余量
		const r5 = function (v) { return Math.round(v / 5) * 5; };  // 对齐 5 mil 栅格
		const dx = r5(ux * step), dy = r5(uy * step);
		res.suggestMove = {
			dx: dx, dy: dy,
			from: { x: xs, y: ys }, to: { x: xs + dx, y: ys + dy },
			alsoMove: res.caps.map(function (c) { return c.des; }),
			moveWith: '晶振 + 负载电容（' + (res.caps.map(function (c) { return c.des; }).join('/') || '无') + '）整体平移，不要只动晶振',
			expectDist: Math.round((W.dist - Math.hypot(dx, dy)) * 10) / 10,
			target: Math.round(mcuMax * 0.9)
		};
	}
	const parts = [];
	if (vMCU.length) {
		parts.push('晶振焊盘↔MCU OSC 脚超限：' + vMCU.map(function (n) {
			return n.net + ' ' + n.crystal + '↔' + n.mcu + ' = ' + n.dist + ' mil（限 ' + mcuMax + '）';
		}).join('；'));
	}
	// 电容离晶振太远时，单给晶振一个 dx/dy 是没用的（Demo 的 C6/C7 在 1.2 m 外），
	// 必须直接给「每个电容应该挪到晶振旁的哪个位置」。
	if (vCap.length) {
		const r5b = function (v) { return Math.round(v / 5) * 5; };
		res.capMove = vCap.map(function (c, i) {
			const cx = c.crystalXY[0], cy = c.crystalXY[1];
			const far = (cx < res.mcu.x) ? -1 : 1;           // 放到晶振「背离 MCU」的一侧，别挡晶振→MCU 的出线
			const near = -far;
			const cand = [[far * 75, 0], [near * 75, 0], [0, 75], [0, -75]];   // 按序号散开，避免两个电容抢同一个点
			const off = cand[i % cand.length];
			const to = [r5b(cx + off[0]), r5b(cy + off[1])];
			return {
				des: c.des, net: c.net, from: c.capXY, to: to,
				dx: to[0] - c.capXY[0], dy: to[1] - c.capXY[1],
				nowDist: c.dist, targetDist: Math.round(Math.hypot(to[0] - cx, to[1] - cy)),
				note: '移到晶振旁 75 mil 内（实际落位请再核间距/避让，别压在焊盘或散热焊盘上）'
			};
		});
		parts.push('负载电容离晶振太远：' + vCap.map(function (c) {
			return c.des + ' ' + c.dist + ' mil（限 ' + capMax + '）';
		}).join('；') + ' —— 这几个电容要**搬到晶振旁**，不是跟着晶振平移：'
			+ res.capMove.map(function (m) {
				return m.des + ' → (' + m.to[0] + ',' + m.to[1] + ')（dx=' + m.dx + ', dy=' + m.dy + '，到晶振约 ' + m.targetDist + ' mil）';
			}).join('；'));
	}
	if (vLayer.length) parts.push('晶振与 MCU 不同层（要求同层）：' + JSON.stringify(vLayer));
	parts.push('人工操作：' + (res.suggestMove
		? '在 PCB 编辑器里把 ' + crystal + '（含负载电容）整体平移 dx=' + res.suggestMove.dx + ' mil, dy=' + res.suggestMove.dy +
		'，即从 (' + xs + ',' + ys + ') 移到 (' + res.suggestMove.to.x + ',' + res.suggestMove.to.y + ')；'
		: '把晶振与负载电容移近 MCU 的对应 OSC 脚；'));
	parts.push('保持顶层（同层）、电容到晶振 ≤' + capMax + ' mil，禁止用长走线把晶振硬连到 MCU；移动后先重跑放置门禁检查，通过了再清线布线。');
	res.manual = parts.join(' ');
	return res;
};

// 网络分类用的名字（供线宽/优先级使用）
AI.netClass = function (net) {
	const n = String(net || '');
	// Demo 命名（3V3/VBUS/+5V）与 Demo2/PX4 命名（3.3V/VBAT/USB±）并存，加法式扩展
	if (n === '3V3' || n === 'VBUS' || n === '3.3V' || n === 'VBAT') return 'power';
	if (n === '+5V' || n === 'GND') return 'rails';
	if (/^USB_/.test(n) || n === 'CC1' || n === 'CC2' || /^USB[+-]/.test(n)) return 'usb';
	if (/^OSC/.test(n) || /^XTAL/.test(n)) return 'clock';   // OSC1/OSC2、OSC_IN/OSC_OUT
	if (/^(ACOL|BCOL|AROW|BROW)/.test(n)) return 'matrix';
	if (/^(U1_COM|U2_COM)/.test(n)) return 'matrix';
	// v1.5 修正：旧正则 /^(SPI_|I2C)/ 只认 SPI_xxx，**匹配不到 SPI1_/SPI3_ 这种带编号的**，
	// 于是 Demo2 的两路 SPI（SPI1_*、SPI3_*）全被归成 'rest'（优先级 40、最后布），
	// 被 3.3V 抢走 SPL06/ICM-42605 那排 0.5 mm 口袋的唯一出口 → 四个相邻脚 nopath。
	// 现在把所有总线类（SPI/I2C/USART/UART/CAN/SDIO，带不带编号都算）归 ctrl。
	if (/^(SPI|I2C|USART|UART|CAN|SDIO)/.test(n) || n === 'NRST' || n === 'BOOT0' || n === 'MODE' || n === 'SWDIO' || n === 'SWCLK' || /^OSC_/.test(n)) return 'ctrl';
	return 'rest';
};
