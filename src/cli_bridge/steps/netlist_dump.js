// netlist_dump.js - 导出原理图侧 + PCB 侧 Protel2 网表（供 Python 做文本 diff）
// 两侧都导 Protel2 再 diff，避免用编辑器内置对比造成假差异。
//
// ==CFG== （编排层按工程改写此块）
const CFG = {
	pcbUuid: '49c6dad971ed56f2',   // Demo 基线板
	outDir: 'D:/AILayout/Demo/netlists',
	prefix: 'Demo'                 // 产物：<prefix>-PCB.net / <prefix>-SCH.net
};
// ==/CFG==

const out = {};
try { out.mkdir = await eda.sys_FileSystem.createDirectoryInFileSystem(CFG.outDir); } catch (e) { out.errors = String(e && e.message); }

// --- PCB 侧网表 ---
const tabP = await eda.dmt_EditorControl.openDocument(CFG.pcbUuid);
out.pcbReady = await eda.dmt_EditorControl.waitForDocumentReady(tabP);
try {
	const f = await eda.pcb_ManufactureData.getNetlistFile(CFG.prefix + '-PCB', 'Protel2');
	if (f) {
		out.pcb = { name: CFG.prefix + '-PCB.net', size: f.size, saved: await eda.sys_FileSystem.saveFileToFileSystem(CFG.outDir + '/' + CFG.prefix + '-PCB.net', f, undefined) };
	} else out.pcb = null;
} catch (e) { out.pcbErr = String(e && e.message); }

// --- 原理图侧网表（网表是工程级的，从任一页导出即可） ---
try {
	const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
	out.pages = (pages || []).length;
	if (pages && pages.length) {
		const tabS = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
		out.schReady = await eda.dmt_EditorControl.waitForDocumentReady(tabS);
		const f2 = await eda.sch_ManufactureData.getNetlistFile(CFG.prefix + '-SCH', 'Protel2');
		if (f2) {
			out.sch = { name: CFG.prefix + '-SCH.net', size: f2.size, saved: await eda.sys_FileSystem.saveFileToFileSystem(CFG.outDir + '/' + CFG.prefix + '-SCH.net', f2, undefined) };
		} else out.sch = null;
	}
} catch (e) { out.schErr = String(e && e.message); }

return { data: JSON.stringify(out) };