// ai_06_emit.js - 把内存里的布线结果写到 PCB（清线 → 建线/过孔 → 保存）
// 增量落板（v1.0，逐网可见）：只把**一个网**的铜写到板上——不清线、不删铺铜、不关重开。
// 用途：逐网布线时，每布完一个网就立刻画出来；编辑器会一条一条长出来，
// 中途中断也只丢“还没画的那一个网”，已落的部分留在板上（可续跑）。
// 注意：坐标平移必须和整板 emit 一致（OX/OY），否则落点会整体偏掉。
AI.emitNet = async function (model, route, stubs) {
	const OX = AI.board.x0 || 0, OY = AI.board.y0 || 0;
	const res = { net: route && route.net, lines: 0, vias: 0, stubs: 0, errors: [] };
	if (!route || route.net === null || route.net === undefined) return res;

	async function line(net, layer, x1, y1, x2, y2, w) {
		try {
			const ok = await eda.pcb_PrimitiveLine.create(net, layer,
				Math.round((x1 + OX) * 1000) / 1000, Math.round((y1 + OY) * 1000) / 1000,
				Math.round((x2 + OX) * 1000) / 1000, Math.round((y2 + OY) * 1000) / 1000, w, false);
			if (ok) res.lines++; else if (res.errors.length < 6) res.errors.push('line ' + net);
		} catch (e) { if (res.errors.length < 6) res.errors.push('line ' + net + ': ' + String(e && e.message)); }
	}
	async function via(net, x, y) {
		try {
			const ok = await eda.pcb_PrimitiveVia.create(net, x + OX, y + OY, AI.drc.viaHole, AI.drc.viaDia);
			if (ok) res.vias++; else if (res.errors.length < 12) res.errors.push('via ' + net);
		} catch (e) { if (res.errors.length < 12) res.errors.push('via ' + net + ': ' + String(e && e.message)); }
	}

	for (let i = 0; i < (route.segs || []).length; i++) {
		const s = route.segs[i];
		await line(route.net, s.layer, s.x1, s.y1, s.x2, s.y2, (s.w !== undefined ? s.w : route.width));
	}
	for (let i = 0; i < (route.vias || []).length; i++) await via(route.net, route.vias[i].x, route.vias[i].y);
	// 这个网的（短桩 + 逃逸桩）：必须和路径一起落，否则路径起点落在桩端、桩没画 → 断线
	const keys = Object.keys(stubs || {});
	for (let i = 0; i < keys.length; i++) {
		const s = stubs[keys[i]];
		if (!s || s.reclaimed || s.net !== route.net) continue;
		await line(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, (s.w !== undefined ? s.w : 6));
		res.stubs++;
		if (s.via) await via(s.net, s.via.x, s.via.y);
	}
	return res;
};

// 整网重画（v1.0）：先删掉该网在板上的全部线/孔，再按内存结果重画（含该网的短桩）。
// 用途：修复阶段（rip-up / 原位重成对）会改写已经布好的网；逐网 delete + 重画，
// 板子上就能看见"某个网被修了"，而且不需要清整板（已修好的网不受影响）。
AI.emitSyncNet = async function (model, route, stubs) {
	const net = route && route.net;
	const res = { net: net, deleted: 0, lines: 0, vias: 0, stubs: 0, errors: [] };
	if (!net) return res;
	try {
		const tracks = (await eda.pcb_PrimitiveLine.getAll()) || [];
		const killT = tracks.filter(function (t) { return String(t.getState_Net()) === String(net); })
			.map(function (t) { return t.getState_PrimitiveId(); });
		if (killT.length) { await eda.pcb_PrimitiveLine.delete(killT); res.deleted += killT.length; }
		const vs = (await eda.pcb_PrimitiveVia.getAll()) || [];
		const killV = vs.filter(function (v) { return String(v.getState_Net()) === String(net); })
			.map(function (v) { return v.getState_PrimitiveId(); });
		if (killV.length) { await eda.pcb_PrimitiveVia.delete(killV); res.deleted += killV.length; }
	} catch (e) { res.errors.push('del:' + String(e && e.message)); }
	const r2 = await AI.emitNet(model, route, stubs);
	res.lines = r2.lines; res.vias = r2.vias; res.stubs = r2.stubs;
	if (r2.errors && r2.errors.length) res.errors = res.errors.concat(r2.errors);
	return res;
};

AI.emit = async function (model, routeResult, opt) {
	const o = opt || {};
	const res = { cleared: null, poursRemoved: 0, lines: 0, vias: 0, errors: [] };
	// buildModel 把板框最小角平移到了原点；落板时加回去（Demo2：x0=440, y0=-1380）
	const OX = AI.board.x0 || 0, OY = AI.board.y0 || 0;

	// 1) 动铜之前先删铺铜（铺铜是铜箔快照：改铜/改器件/改网表前必须先删、改完重铺）
	try {
		const pours = (await eda.pcb_PrimitivePour.getAllPrimitiveId()) || [];
		if (pours.length) { await eda.pcb_PrimitivePour.delete(pours); res.poursRemoved = pours.length; }
	} catch (e) { res.errors.push('pour: ' + String(e && e.message)); }

	// 2) 清掉现有走线/过孔（内置引擎那版）
	try { res.cleared = await eda.pcb_Document.clearRouting(); } catch (e) { res.errors.push('clear: ' + String(e && e.message)); }
	await eda.pcb_Document.save();
	await new Promise(function (r) { setTimeout(r, 600); });

	// 3) 写线
	async function line(net, layer, x1, y1, x2, y2, w) {
		if (net === null || net === undefined) return;
		try {
			const r = await eda.pcb_PrimitiveLine.create(net, layer, Math.round((x1 + OX) * 1000) / 1000, Math.round((y1 + OY) * 1000) / 1000,
				Math.round((x2 + OX) * 1000) / 1000, Math.round((y2 + OY) * 1000) / 1000, w, false);
			if (r) res.lines++; else res.errors.push('line ' + net + ' ' + layer);
		} catch (e) { if (res.errors.length < 12) res.errors.push('line ' + net + ': ' + String(e && e.message)); }
	}

	routeResult.routes.forEach(function (r) {
		r.segs.forEach(function (s) { line(r.net, s.layer, s.x1, s.y1, s.x2, s.y2, (s.w !== undefined ? s.w : r.width)); });
	});
	// fanout / 锚点短桩（reclaimStubs 之后只剩被路径使用的桩）
	let stubCount = 0;
	Object.keys(routeResult.stubs || {}).forEach(function (k) {
		const s = routeResult.stubs[k];
		if (s.reclaimed) return;
		line(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, (s.w !== undefined ? s.w : 6));
		stubCount++;
	});
	res.stubs = stubCount;

	// 4) 写过孔
	for (let i = 0; i < routeResult.routes.length; i++) {
		const r = routeResult.routes[i];
		if (r.net === null || r.net === undefined) continue;
		for (let k = 0; k < r.vias.length; k++) {
			const v = r.vias[k];
			try {
				const created = await eda.pcb_PrimitiveVia.create(r.net, v.x + OX, v.y + OY, AI.drc.viaHole, AI.drc.viaDia);
				if (created) res.vias++; else res.errors.push('via ' + r.net);
			} catch (e) { if (res.errors.length < 20) res.errors.push('via ' + r.net + ': ' + String(e && e.message)); }
		}
	}
	// fanout 过孔
	const fvias = [];
	Object.keys(routeResult.stubs || {}).forEach(function (k) {
		const s = routeResult.stubs[k];
		if (s.via) fvias.push({ net: s.net, x: s.via.x + OX, y: s.via.y + OY });
	});
	for (let i = 0; i < fvias.length; i++) {
		const v = fvias[i];
		try {
			const created = await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, AI.drc.viaHole, AI.drc.viaDia);
			if (created) res.vias++; else res.errors.push('fvia ' + v.net);
		} catch (e) { if (res.errors.length < 24) res.errors.push('fvia: ' + String(e && e.message)); }
	}
	await new Promise(function (r) { setTimeout(r, 1500); });
	await eda.pcb_Document.save();

	// 【必做】编辑器在批量创建图元后不会重建连接拓扑：必须关文档再重开，
	// 否则 ratlines / DRC 里会出现大量假的 No Connection（实测 492 → 46）。
	try {
		const t0 = await eda.dmt_EditorControl.openDocument(AI.pcbUuid);
		await eda.dmt_EditorControl.closeDocument(t0);
		await new Promise(function (r) { setTimeout(r, 800); });
		const t1 = await eda.dmt_EditorControl.openDocument(AI.pcbUuid);
		await eda.dmt_EditorControl.waitForDocumentReady(t1);
		await new Promise(function (r) { setTimeout(r, 1200); });
		res.reopened = true;
	} catch (e) { res.reopenErr = String(e && e.message); }
	return res;
};
