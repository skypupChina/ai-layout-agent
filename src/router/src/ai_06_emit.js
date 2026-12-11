// ai_06_emit.js - 把内存里的布线结果写到 PCB（清线 → 建线/过孔 → 保存）
AI.emit = async function (model, routeResult, opt) {
	const o = opt || {};
	const res = { cleared: null, poursRemoved: 0, lines: 0, vias: 0, errors: [] };

	// 1) 动铜之前先删铺铜（铺铜是铜箔快照：任何改铜/改器件/改网表之后都要先删、改完重铺）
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
			const r = await eda.pcb_PrimitiveLine.create(net, layer, Math.round(x1 * 1000) / 1000, Math.round(y1 * 1000) / 1000,
				Math.round(x2 * 1000) / 1000, Math.round(y2 * 1000) / 1000, w, false);
			if (r) res.lines++; else res.errors.push('line ' + net + ' ' + layer);
		} catch (e) { if (res.errors.length < 12) res.errors.push('line ' + net + ': ' + String(e && e.message)); }
	}

	routeResult.routes.forEach(function (r) {
		r.segs.forEach(function (s) { line(r.net, s.layer, s.x1, s.y1, s.x2, s.y2, r.width); });
	});
	// fanout 短桩
	Object.keys(routeResult.stubs || {}).forEach(function (k) {
		const s = routeResult.stubs[k];
		line(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, 6);
	});

	// 4) 写过孔
	for (let i = 0; i < routeResult.routes.length; i++) {
		const r = routeResult.routes[i];
		if (r.net === null || r.net === undefined) continue;
		for (let k = 0; k < r.vias.length; k++) {
			const v = r.vias[k];
			try {
				const created = await eda.pcb_PrimitiveVia.create(r.net, v.x, v.y, AI.drc.viaHole, AI.drc.viaDia);
				if (created) res.vias++; else res.errors.push('via ' + r.net);
			} catch (e) { if (res.errors.length < 20) res.errors.push('via ' + r.net + ': ' + String(e && e.message)); }
		}
	}
	// fanout 过孔
	const fvias = [];
	Object.keys(routeResult.stubs || {}).forEach(function (k) {
		const s = routeResult.stubs[k];
		if (s.via) fvias.push({ net: s.net, x: s.via.x, y: s.via.y });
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
