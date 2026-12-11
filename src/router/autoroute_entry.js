// autoroute_entry.js - 全量布线入口（由 build.ps1 / pipeline.py 拼在 ai_00..ai_06 之后）
//
// 流程：开板 → 建模型 → 栅格/A*/路由初始化 → routeAll → 落板前自检 → emit 落板 → 回读计数。
// 返回 summary JSON（model/route/selfCheck/emit/board/ratlines），由 Python 侧解析判定。
//
// ==CFG== （编排层按工程改写此块；手工调试时直接改）
const CFG = {
	pcbUuid: '49c6dad971ed56f2',   // Demo 基线板
	outDir: '',                     // 可选：routes.json 落盘目录（空 = 不落盘）
	budgetMs: 600000                // routeAll 预算（超时不中断，只停止接新网络）
};
// ==/CFG==

AI.pcbUuid = CFG.pcbUuid;

const R = {};
try {
	const opened = await AI.openPcb();
	R.tabId = opened.tabId;
	R.ready = opened.ready;

	R.model = await AI.buildModel();
	R.modelStats = R.model.stats;

	AI.G.init(R.model);
	AI.A.init();
	AI.R.init();
	AI.G.loadPads(R.model);

	const t0 = Date.now();
	const out = AI.R.routeAll(R.model, { skip: [], budget: CFG.budgetMs, deadline: t0 + CFG.budgetMs });
	R.route = out.stats;
	R.fanout = out.fanout;
	R.failedNets = out.log.filter(function (l) { return l.fail > 0; }).map(function (l) { return { net: l.net, pins: l.pins, fail: l.fail }; });

	// 落板前自检：把内存结果当"伪板"跑一遍间距检查
	const pseudo = { board: R.model.board, pads: R.model.pads, tracks: [], vias: [] };
	out.routes.forEach(function (r) {
		r.segs.forEach(function (s) { pseudo.tracks.push({ net: r.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, w: r.width }); });
		r.vias.forEach(function (v) { pseudo.vias.push({ net: r.net, x: v.x, y: v.y, d: AI.drc.viaDia, h: AI.drc.viaHole }); });
	});
	Object.keys(out.stubs || {}).forEach(function (k) {
		const s = out.stubs[k];
		pseudo.tracks.push({ net: s.net, layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, w: 6 });
		pseudo.vias.push({ net: s.net, x: s.via ? s.via.x : s.x2, y: s.via ? s.via.y : s.y2, d: AI.drc.viaDia, h: AI.drc.viaHole });
	});
	const chk = AI.check(pseudo, {});
	R.selfCheck = { counts: chk.counts, top: chk.violations.slice(0, 6) };

	// 落板（清线 → 建线/过孔 → 关开文档重建连接图）
	R.emit = await AI.emit(R.model, out, {});
	await new Promise(function (r) { setTimeout(r, 1200); });

	// 编辑器回读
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

	// 可选：路由结果落盘（供 Python 侧对账 / T3 增量判据）
	if (CFG.outDir) {
		try {
			await eda.sys_FileSystem.createDirectoryInFileSystem(CFG.outDir);
			const slim = out.routes.map(function (r) {
				return { net: r.net, w: r.width, segs: r.segs.map(function (s) { return [s.layer, s.x1, s.y1, s.x2, s.y2]; }), vias: r.vias.map(function (v) { return [v.x, v.y]; }), failed: r.failed };
			});
			await eda.sys_FileSystem.saveFileToFileSystem(CFG.outDir + '/routes.json',
				new Blob([JSON.stringify({ routes: slim, stubs: out.stubs })], { type: 'application/json' }), undefined);
			R.saved = true;
		} catch (e) { R.saveErr = String(e && e.message); }
	}
} catch (e) {
	R.fatal = { msg: String(e && e.message), stack: String(e && e.stack || '').slice(0, 600) };
}

return { data: JSON.stringify({
	model: R.modelStats, route: R.route, fanout: R.fanout, failedNets: R.failedNets,
	selfCheck: R.selfCheck && R.selfCheck.counts, selfTop: R.selfCheck && R.selfCheck.top,
	emit: R.emit, board: R.board, ratlines: R.ratlines, saved: R.saved, fatal: R.fatal
}) };