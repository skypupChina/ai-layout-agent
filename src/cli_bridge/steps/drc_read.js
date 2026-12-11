// drc_read.js - 终验第 2 步 / 共 2 步：读取 probe_state.js 触发的 DRC 结果
// 触发后等 3–8 s 再跑本脚本（checkDetailed 是编辑器内异步任务）。
return { data: JSON.stringify(globalThis.__drcResult || 'not-fired-yet') };