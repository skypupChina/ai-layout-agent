// ai_01_model.js - 板模型：器件位姿 + 封装焊盘真实几何 + 网表映射 + 现有铜箔

// 冷启动后第一次 openDocument 可能返回空 tabId，统一在这里等待工程就绪后重试一次
AI.openPcb = async function () {
	let tabId = await eda.dmt_EditorControl.openDocument(AI.pcbUuid);
	if (!tabId) {
		try { await eda.dmt_Project.waitForReady(); } catch (e) { }
		tabId = await eda.dmt_EditorControl.openDocument(AI.pcbUuid);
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
			const layers = (p.layers && p.layers.length) ? p.layers.slice() : [c.layer];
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

// 网络分类用的名字（供线宽/优先级使用）
AI.netClass = function (net) {
	const n = String(net || '');
	if (n === '3V3' || n === 'VBUS') return 'power';
	if (n === '+5V' || n === 'GND') return 'rails';
	if (/^USB_/.test(n) || n === 'CC1' || n === 'CC2') return 'usb';
	if (/^(ACOL|BCOL|AROW|BROW)/.test(n)) return 'matrix';
	if (/^(U1_COM|U2_COM)/.test(n)) return 'matrix';
	if (/^(SPI_|I2C)/.test(n) || n === 'NRST' || n === 'BOOT0' || n === 'MODE' || n === 'SWDIO' || n === 'SWCLK' || /^OSC_/.test(n)) return 'ctrl';
	return 'rest';
};
