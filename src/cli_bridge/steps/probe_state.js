// probe_state.js - 板面状态探针（终验第 1 步 / 共 2 步）
// 读：器件/走线段/过孔/铺铜/飞线计数 + GND 缝合孔统计 + 铺铜明细；并触发 DRC（fire-and-forget）。
// DRC 结果由 drc_read.js 在下一个 invoke 读取（checkDetailed 之后不能再 await，否则丢结果通道）。
//
// ==CFG== （编排层按工程改写此块）
const CFG = {
	pcbUuid: '49c6dad971ed56f2'   // Demo 基线板
};
// ==/CFG==

const R = {};
try {
	const tabId = await eda.dmt_EditorControl.openDocument(CFG.pcbUuid);
	R.ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId);

	R.components = ((await eda.pcb_PrimitiveComponent.getAll()) || []).length;
	R.tracks = ((await eda.pcb_PrimitiveLine.getAllPrimitiveId()) || []).length;
	R.vias = ((await eda.pcb_PrimitiveVia.getAllPrimitiveId()) || []).length;
	R.pours = ((await eda.pcb_PrimitivePour.getAllPrimitiveId()) || []).length;
	R.poured = ((await eda.pcb_PrimitivePoured.getAllPrimitiveId()) || []).length;

	// 飞线（分页读全量）
	let total = 0, cursor = undefined, hasMore = true, pages = 0;
	while (hasMore && pages < 60) {
		const r = await eda.pcb_Document.getRatlines({ cursor: cursor, limit: 200 });
		total += (r.items || []).length; cursor = r.nextCursor; hasMore = !!r.hasMore; pages++;
		if (!cursor) break;
	}
	R.ratlines = total;

	// 过孔明细：GND 缝合孔数 + 尺寸分布（直径/孔径）
	const vias = ((await eda.pcb_PrimitiveVia.getAll()) || []);
	R.gndVias = vias.filter(function (v) { return v.getState_Net() === 'GND'; }).length;
	const sizes = {};
	vias.forEach(function (v) { const k = v.getState_Diameter() + '/' + v.getState_HoleDiameter(); sizes[k] = (sizes[k] || 0) + 1; });
	R.viaSizes = sizes;

	// 铺铜明细：层/网络/填充方式/孤岛策略
	const pours = ((await eda.pcb_PrimitivePour.getAll()) || []);
	R.pourInfo = pours.map(function (p) {
		return { layer: p.getState_Layer(), net: p.getState_Net(), fill: p.getState_PourFillMethod(), silos: p.getState_PreserveSilos() };
	});

	// DRC：fire-and-forget（不 await！），结果由 drc_read.js 读取
	globalThis.__drcResult = null;
	eda.pcb_Drc.checkDetailed({ includeGroups: false }).then(function (d) {
		const g = {};
		((d && d.violations) || []).forEach(function (v) { const k = (v.ruleName || '?') + ' <' + (v.obj1Type || '?') + '|' + (v.obj2Type || '-') + '>'; g[k] = (g[k] || 0) + 1; });
		globalThis.__drcResult = { state: d && d.state, total: d && d.totalCount, groups: g };
	}).catch(function (e) { globalThis.__drcResult = { err: String(e && e.message) }; });
	R.drc = 'pending → 跑 drc_read.js';
} catch (e) { R.fatal = String(e && e.message); }
return { data: JSON.stringify(R) };