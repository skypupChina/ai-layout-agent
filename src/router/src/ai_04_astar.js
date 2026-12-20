// ai_04_astar.js - 多源 A*（8 邻域 + 过孔换层 + 方向记忆用于拐弯惩罚）
AI.A = { g: null, from: null, state: null, dir: null, heap: null, goal: null, expanded: 0 };

AI.A.init = function () {
	const N = AI.G.N;
	AI.A.g = new Float32Array(N);
	AI.A.g.fill(1e9);                     // Float32Array 初值是 0；不填满会把“源点 g=0”误判为已访问
	AI.A.from = new Int32Array(N);
	AI.A.state = new Uint8Array(N);
	AI.A.dir = new Int8Array(N);
	AI.A.goal = new Uint16Array(N);       // 代际标记（不 fill，避免每次 search 扫全网格）
	AI.A.goalGen = 0;
	AI.A.touched = [];                    // 本次 search 改过的格，下一次只重置这些
	AI.A.heap = { n: 0, cap: 1 << 16, idx: new Int32Array(1 << 16), key: new Float32Array(1 << 16) };
};

// 目标集用代际标记：只写目标格，不 fill 整张网格（6 层板上这是主要提速点）
AI.A.setGoal = function (cells) {
	AI.A.goalGen++;
	const gen = AI.A.goalGen;
	for (let i = 0; i < cells.length; i++) AI.A.goal[cells[i]] = gen;
	return gen;
};

// 二叉堆（通用版：双向 A* 要两个独立的堆，所以 push/pop 带 heap 参数）
AI.A.hpush = function (H, idx, key) {
	if (H.n >= H.cap) {
		H.cap *= 2;
		const ni = new Int32Array(H.cap); ni.set(H.idx); H.idx = ni;
		const nk = new Float32Array(H.cap); nk.set(H.key); H.key = nk;
	}
	let i = H.n++;
	H.idx[i] = idx; H.key[i] = key;
	while (i > 0) {
		const p = (i - 1) >> 1;
		if (H.key[p] <= H.key[i]) break;
		const ti = H.idx[p], tk = H.key[p];
		H.idx[p] = H.idx[i]; H.key[p] = H.key[i];
		H.idx[i] = ti; H.key[i] = tk;
		i = p;
	}
};

AI.A.hpop = function (H) {
	if (H.n === 0) return -1;
	const top = H.idx[0];
	H.n--;
	if (H.n > 0) {
		H.idx[0] = H.idx[H.n]; H.key[0] = H.key[H.n];
		let i = 0;
		for (;;) {
			const l = 2 * i + 1, r = l + 1;
			let m = i;
			if (l < H.n && H.key[l] < H.key[m]) m = l;
			if (r < H.n && H.key[r] < H.key[m]) m = r;
			if (m === i) break;
			const ti = H.idx[m], tk = H.key[m];
			H.idx[m] = H.idx[i]; H.key[m] = H.key[i];
			H.idx[i] = ti; H.key[i] = tk;
			i = m;
		}
	}
	return top;
};

AI.A.push = function (idx, key) { AI.A.hpush(AI.A.heap, idx, key); };
AI.A.pop = function () { return AI.A.hpop(AI.A.heap); };

// 方向索引：0..7，-1 = 起点/换层
AI.A.DX = [1, 1, 0, -1, -1, -1, 0, 1];
AI.A.DY = [0, 1, 1, 1, 0, -1, -1, -1];
AI.A.DC = [1, 1.41421356, 1, 1.41421356, 1, 1.41421356, 1, 1.41421356];

// ---- pair-aware 钩子 ----
// 代价表按「格」预编译成 Float32Array（长度 N），而不是每次展开都调函数：
// Demo2 一个网要展开 10 万级格×8 邻居，函数回调会把 A* 拖成 10 倍慢。
AI.A.penArr = null;                       // null = 无额外代价
AI.A.layerLock = null;                    // 物理层 id；非空时禁止换层（晶振锁 L1）
AI.A.setPenalty = function (arr) { AI.A.penArr = arr || null; };
// ---- v1.7：45° 约束 + 桩端方向提示（2026-12-19）----
// angle45：只允许 0° / ±45° 转向；要拐 90° 必须用两段 45°（中间夹一小段）过渡。
//   （原来 8 邻域只按 bendPenalty=0.15 罚"有转弯"，不罚 90°，所以 A* 会直接走直角。）
// srcDirs / goalDirs：cell -> 方向索引（0..7，同 DX/DY 序）。
//   短桩端点是走线的起/终点：从桩端向外走时初方向取桩方向，到达桩端时末方向取"朝焊盘"，±45° 内。
//   否则桩和走线的接头会留下 90° 拐角（实测会留下 90° 拐角）。
AI.A.angle45 = false;
AI.A.srcDirs = null;
AI.A.goalDirs = null;
// 通用钩子（调试/慢路径用）：返回某格的额外代价；正式布线走 penArr
AI.A.cellPenalty = function (c) { return AI.A.penArr ? AI.A.penArr[c] : 0; };


// 多源 A*：sources = 起点格数组；goalMask 已填 1 的格为目标
AI.A.search = function (netId, variantKey, sources, budget, viaCost, bendPenalty, goalCells, box) {
	const NX = AI.G.NX, NY = AI.G.NY, N = AI.G.N;
	const g = AI.A.g, from = AI.A.from, st = AI.A.state, dir = AI.A.dir, goal = AI.A.goal;
	const gen = AI.A.goalGen;
	const ANG45 = !!AI.A.angle45;
	const SD = AI.A.srcDirs || null;
	const GD = AI.A.goalDirs || null;
	// 只重置上一次 search 碰过的格；6 层 1.78M 格全量 fill 是旧版的主要耗时。
	// （原先按 profile 判断「2 层板格子少」——但 Demo 是 6 层 1.78M，全量 fill 每次搜索都要
	//  写 4×1.78M，300+ 次搜索就是分钟级；touched 在 demo2 上已验证，这里统一启用。）
	const touched = AI.A.touched;
	for (let i = 0; i < touched.length; i++) {
		const c = touched[i]; g[c] = 1e9; from[c] = -1; st[c] = 0; dir[c] = -1;
	}
	touched.length = 0;
	const H = AI.A.heap; H.n = 0;
	AI.A.expanded = 0;

	// 目标包围盒（估算启发值）：只看目标格，不扫全网格
	let gx0 = 1e9, gx1 = -1, gy0 = 1e9, gy1 = -1;
	const gl = goalCells || [];
	for (let i = 0; i < gl.length; i++) {
		const c = gl[i];
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		if (ix < gx0) gx0 = ix; if (ix > gx1) gx1 = ix;
		if (iy < gy0) gy0 = iy; if (iy > gy1) gy1 = iy;
	}
	AI.A.lastDebug = { sources: sources.length, goals: gl.length, gx0: gx0, gx1: gx1, gy0: gy0, gy1: gy1, gen: gen, goalGen: AI.A.goalGen, heap: H.n };
	if (gx1 < 0) return null;

	function hval(c) {
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		let dx = 0, dy = 0;
		if (ix < gx0) dx = gx0 - ix; else if (ix > gx1) dx = ix - gx1;
		if (iy < gy0) dy = gy0 - iy; else if (iy > gy1) dy = iy - gy1;
		return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy);
	}

	for (let i = 0; i < sources.length; i++) {
		const c = sources[i];
		// v1.7：禁区格不能当源点（否则树里的焊盘格/走线格会把"禁区"当跳板钻出去）
		if (AI.G.koCells && AI.G.koCells[c]) continue;
		// 【必须】起点的 from 要显式置 -1：from 是 Int32Array（默认 0），
		// 不置 -1 时回溯到起点会顺着 0 号格继续走，路径里就多出一段「从 (0,0) 跳过来」的假线段
		// （实测每个网一条、长 500–3000 mil，还会被当成真铜写进栅格把整块板堵死）。
		// v1.7：桩端点给初方向（srcDirs），从桩端出发时首段只能与桩同向或 ±45°。
		if (g[c] > 0) {
			g[c] = 0; st[c] = 1; from[c] = -1;
			dir[c] = (SD && SD[c] !== undefined) ? SD[c] : -1;
			touched.push(c); AI.A.push(c, hval(c));
		}
	}
	AI.A.lastDebug.heapAfterSources = H.n;
	AI.A.lastDebug.g0 = sources.length ? g[sources[0]] : null;
	AI.A.lastDebug.src0 = sources.length ? sources[0] : null;
	AI.A.lastDebug.goal0 = gl.length ? goal[gl[0]] : null;

	const VC = (viaCost === undefined) ? 25 : viaCost;
	const BP = (bendPenalty === undefined) ? 0.15 : bendPenalty;
	const PEN = AI.A.penArr || null;          // pair-aware：B 网朝 A 网靠近的额外代价
	const LOCK = AI.A.layerLock;
	const LOCLI = (LOCK === null || LOCK === undefined) ? -1 : AI.G.li[LOCK];

	// 口袋早停：扩展了很多格，但活动范围一直缩在 <200 mil 的小盒子里 → 这是被封死的口袋，
	// 不可能有通路。不早停的话会一直烧到 budget（实测 U1.9/U2.9 各烧 1.2M 次扩展 ≈ 几分钟）。
	let ex0 = 1e9, ex1 = -1, ey0 = 1e9, ey1 = -1;
	while (H.n > 0) {
		const c = AI.A.pop();
		if (st[c] === 2) continue;
		st[c] = 2;
		if (goal[c] === gen) {
			// v1.7：目标是桩端点时，要求到达方向与「朝焊盘方向」差 ≤45°（否则与桩形成 90° 接头）。
			// 源点格（from=-1，树里本来就有）不检查——v1.6 的"已连通"判定依赖它直接命中。
			let okGoal = true;
			if (GD && GD[c] !== undefined && dir[c] >= 0 && from[c] !== -1) {
				const dd = ((dir[c] - GD[c] + 8) % 8 + 8) % 8;
				okGoal = (dd === 0 || dd === 1 || dd === 7);
			}
			if (okGoal) return AI.A.reconstruct(c);
		}
		if (++AI.A.expanded > budget) return null;
		// 墙钟上限（v1.0）：布不通的网会一直烧预算（实测 60 万次扩展 ≈ 几分钟），
		// 这期间编辑器单线程被占满 → 界面看起来像假死。每 1024 次扩展查一次时钟，
		// 超时就当"没布通"返回，让调用方回到逐网的 await 环里，界面才能重绘。
		if ((AI.A.expanded & 1023) === 0 && AI.A.deadlineAt && Date.now() > AI.A.deadlineAt) return null;

		const li = Math.floor(c / (NX * NY));
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		if (ix < ex0) ex0 = ix; if (ix > ex1) ex1 = ix;
		if (iy < ey0) ey0 = iy; if (iy > ey1) ey1 = iy;
		if (AI.A.expanded > 60000 && (AI.A.expanded & 2047) === 0 && (ex1 - ex0) < 60 && (ey1 - ey0) < 60) {
			AI.A.pocketAbort = (AI.A.pocketAbort || 0) + 1;
			return null;
		}
		const d0 = dir[c];
		const gc = g[c];

		// 同层 8 邻域
		for (let d = 0; d < 8; d++) {
			// v1.7：45° 约束——只允许同向或 ±45° 转向（0/1/7）；90°/135°/掉头禁止
			if (ANG45 && d0 >= 0) {
				const diff = ((d - d0) % 8 + 8) % 8;
				if (diff !== 0 && diff !== 1 && diff !== 7) continue;
			}
			const nx = ix + AI.A.DX[d], ny = iy + AI.A.DY[d];
			if (nx < 1 || ny < 1 || nx >= NX - 1 || ny >= NY - 1) continue;
			// 局部搜索：绝大多数连接都在小范围里，限制在「两端点包围盒 + 余量」能省掉大量扩展；
			// 找不到路时由 routeNet 逐级放大盒子（120 → 300 → 全板）重试，不会漏解。
			if (box && (nx < box.ix0 || nx > box.ix1 || ny < box.iy0 || ny > box.iy1)) continue;
			const nc = (li * NY + ny) * NX + nx;
			if (st[nc] === 2) continue;
			if (!AI.G.passable(nc, netId)) continue;
			// 对角移动禁止切角：两个正交邻格都必须可走
			if (AI.A.DX[d] !== 0 && AI.A.DY[d] !== 0) {
				if (!AI.G.passable((li * NY + iy) * NX + nx, netId)) continue;
				if (!AI.G.passable((li * NY + ny) * NX + ix, netId)) continue;
			}
			let cost = gc + AI.A.DC[d];
			if (d0 >= 0 && d0 !== d) cost += BP;
			if (PEN !== null) cost += PEN[nc];
			if (cost < g[nc]) {
				if (g[nc] === 1e9) touched.push(nc);
				g[nc] = cost; from[nc] = c; dir[nc] = d; st[nc] = 1;
				AI.A.push(nc, cost + hval(nc));
			}
		}

		// 过孔换层（layerLock 时完全禁止：晶振/时钟网锁单层）
		if (LOCLI < 0 && AI.G.viaOk(c, netId)) {
			for (let l2 = 0; l2 < AI.G.layers.length; l2++) {
				if (l2 === li) continue;
				const nc = (l2 * NY + iy) * NX + ix;
				if (st[nc] === 2) continue;
				if (!AI.G.passable(nc, netId)) continue;
				let cost = gc + VC;
				if (PEN !== null) cost += PEN[nc];
				if (cost < g[nc]) {
					if (g[nc] === 1e9) touched.push(nc);
					g[nc] = cost; from[nc] = c; dir[nc] = -1; st[nc] = 1;
					AI.A.push(nc, cost + hval(nc));
				}
			}
		}
	}
	return null;
};

AI.A.reconstruct = function (c) {
	const out = [];
	let cur = c, guard = 0;
	while (cur >= 0 && guard++ < 200000) {
		out.push(cur);
		cur = AI.A.from[cur];
	}
	out.reverse();
	return out;
};

// ---- 双向 A*（v0.9）----
// 动机：Demo 是 6 层 1.78M 格，89 网 ≈ 300+ 次搜索；单向 A* 的扩展数随「树↔焊盘」距离近似指数增长，
// 双向两个前沿各走一半，同一条连接的扩展数实测约 1/2–1/4（终点的 h 只有一个 bbox，单向时要扩到
// 半个板面才收得住）。代价模型与单向版**完全同一把尺子**：passable / 对角禁切角 / viaOk /
// layerLock / penArr / box / 拐弯惩罚；只在「两侧都已有 g」的格上取合并点，路径按 from 指针拼接。
// 与单向版唯一的差别：合并点的拐弯惩罚不跨接（会少算一次弯），只影响代价微调，不影响几何合法性。
AI.A.deadlineAt = 0;                              // 单个网的墙钟上限（ms 时间戳）；0 = 不限
AI.A.bi = false;                                  // 开关：先 A/B 验证，再默认打开
AI.A.biStats = { calls: 0, hits: 0, expanded: 0 };

AI.A._side = function (N) {
	return {
		g: new Float32Array(N), from: new Int32Array(N), st: new Uint8Array(N), dir: new Int8Array(N),
		touched: [], heap: { n: 0, cap: 1 << 14, idx: new Int32Array(1 << 14), key: new Float32Array(1 << 14) }
	};
};

AI.A.searchBi = function (netId, sources, goalCells, budget, viaCost, bendPenalty, box) {
	const NX = AI.G.NX, NY = AI.G.NY, N = AI.G.N;
	AI.A.biStats.calls++;
	if (!sources || !sources.length || !goalCells || !goalCells.length) return null;
	if (!AI.A._f) {
		AI.A._f = AI.A._side(N); AI.A._b = AI.A._side(N);
		AI.A._f.g.fill(1e9); AI.A._b.g.fill(1e9);
	}
	const F = AI.A._f, B = AI.A._b;
	// 只重置上一次碰过的格（与单向版同一套增量重置）
	for (let s = 0; s < 2; s++) {
		const S = s ? B : F;
		const t = S.touched;
		for (let i = 0; i < t.length; i++) { const c = t[i]; S.g[c] = 1e9; S.from[c] = -1; S.st[c] = 0; S.dir[c] = -1; }
		t.length = 0; S.heap.n = 0;
	}
	function bboxOf(cells) {
		let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
		for (let i = 0; i < cells.length; i++) {
			const c = cells[i];
			const ix = c % NX, iy = ((c / NX) | 0) % NY;
			if (ix < x0) x0 = ix; if (ix > x1) x1 = ix;
			if (iy < y0) y0 = iy; if (iy > y1) y1 = iy;
		}
		return { x0: x0, x1: x1, y0: y0, y1: y1, ok: x1 >= 0 };
	}
	const bG = bboxOf(goalCells), bS = bboxOf(sources);
	if (!bG.ok) return null;

	function hval(c, bb) {
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		let dx = 0, dy = 0;
		if (ix < bb.x0) dx = bb.x0 - ix; else if (ix > bb.x1) dx = ix - bb.x1;
		if (iy < bb.y0) dy = bb.y0 - iy; else if (iy > bb.y1) dy = iy - bb.y1;
		return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy);
	}

	const VC = (viaCost === undefined) ? 25 : viaCost;
	const BP = (bendPenalty === undefined) ? 0.15 : bendPenalty;
	const PEN = AI.A.penArr || null;
	const LOCK = AI.A.layerLock;
	const LOCLI = (LOCK === null || LOCK === undefined) ? -1 : AI.G.li[LOCK];
	const BX = box || null;
	const ANG45b = !!AI.A.angle45;
	const SDb = AI.A.srcDirs || null;

	// 两个方向的初始前沿：F 从 sources 出发朝 goals，B 从 goals 出发朝 sources
	for (let i = 0; i < sources.length; i++) {
		const c = sources[i];
		if (AI.G.koCells && AI.G.koCells[c]) continue;
		if (F.g[c] < 1e9) continue;
		F.g[c] = 0; F.st[c] = 1; F.from[c] = -1; F.dir[c] = (SDb && SDb[c] !== undefined) ? SDb[c] : -1; F.touched.push(c);   // from=-1：与单向版同一个坑
		AI.A.hpush(F.heap, c, hval(c, bG));
	}
	for (let i = 0; i < goalCells.length; i++) {
		const c = goalCells[i];
		if (AI.G.koCells && AI.G.koCells[c]) continue;
		if (B.g[c] < 1e9) continue;
		B.g[c] = 0; B.st[c] = 1; B.from[c] = -1; B.dir[c] = (SDb && SDb[c] !== undefined) ? SDb[c] : -1; B.touched.push(c);   // from=-1：与单向版同一个坑
		AI.A.hpush(B.heap, c, hval(c, bS));
	}

	let best = Infinity, bestC = -1, expanded = 0;
	// 口袋早停（与单向版同一判据）：扩了很多格、活动范围一直缩在 <300 mil 的小盒子里 → 封死的口袋
	let ex0 = 1e9, ex1 = -1, ey0 = 1e9, ey1 = -1;
	while (F.heap.n > 0 && B.heap.n > 0) {
		// 终止判据：两侧堆顶 key（g+h，h 可采纳）之和已不可能改进 best
		if (F.heap.key[0] + B.heap.key[0] >= best) break;
		const useF = (F.heap.key[0] <= B.heap.key[0]);
		const S = useF ? F : B, O = useF ? B : F;
		const c = AI.A.hpop(S.heap);
		if (c < 0) break;
		if (S.st[c] === 2) continue;
		S.st[c] = 2;
		if (++expanded > budget) { AI.A.expanded = expanded; return null; }
		if ((expanded & 1023) === 0 && AI.A.deadlineAt && Date.now() > AI.A.deadlineAt) { AI.A.expanded = expanded; return null; }
		if (O.g[c] < 1e9) {
			const tot = S.g[c] + O.g[c];
			if (tot < best) { best = tot; bestC = c; }
		}
		const li = Math.floor(c / (NX * NY));
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		if (ix < ex0) ex0 = ix; if (ix > ex1) ex1 = ix;
		if (iy < ey0) ey0 = iy; if (iy > ey1) ey1 = iy;
		if (expanded > 60000 && (expanded & 2047) === 0 && (ex1 - ex0) < 60 && (ey1 - ey0) < 60) {
			AI.A.pocketAbort = (AI.A.pocketAbort || 0) + 1;
			AI.A.expanded = expanded;
			return null;
		}
		const d0 = S.dir[c], gc = S.g[c];

		for (let d = 0; d < 8; d++) {
			// v1.7：45° 约束（与单向版同一把尺子）
			if (ANG45b && d0 >= 0) {
				const diff = ((d - d0) % 8 + 8) % 8;
				if (diff !== 0 && diff !== 1 && diff !== 7) continue;
			}
			const nx = ix + AI.A.DX[d], ny = iy + AI.A.DY[d];
			if (nx < 1 || ny < 1 || nx >= NX - 1 || ny >= NY - 1) continue;
			if (BX && (nx < BX.ix0 || nx > BX.ix1 || ny < BX.iy0 || ny > BX.iy1)) continue;
			const nc = (li * NY + ny) * NX + nx;
			if (S.st[nc] === 2) continue;
			if (!AI.G.passable(nc, netId)) continue;
			if (AI.A.DX[d] !== 0 && AI.A.DY[d] !== 0) {
				if (!AI.G.passable((li * NY + iy) * NX + nx, netId)) continue;
				if (!AI.G.passable((li * NY + ny) * NX + ix, netId)) continue;
			}
			let cost = gc + AI.A.DC[d];
			if (d0 >= 0 && d0 !== d) cost += BP;
			if (PEN !== null) cost += PEN[nc];
			if (cost < S.g[nc]) {
				if (S.g[nc] === 1e9) S.touched.push(nc);
				S.g[nc] = cost; S.from[nc] = c; S.dir[nc] = d; S.st[nc] = 1;
				AI.A.hpush(S.heap, nc, cost + hval(nc, useF ? bG : bS));
			}
			// 合并候选：这一格在对面也已探到
			if (O.g[nc] < 1e9) {
				const tot = S.g[nc] + O.g[nc];
				if (tot < best) { best = tot; bestC = nc; }
			}
		}

		if (LOCLI < 0 && AI.G.viaOk(c, netId)) {
			for (let l2 = 0; l2 < AI.G.layers.length; l2++) {
				if (l2 === li) continue;
				const nc = (l2 * NY + iy) * NX + ix;
				if (S.st[nc] === 2) continue;
				if (!AI.G.passable(nc, netId)) continue;
				let cost = gc + VC;
				if (PEN !== null) cost += PEN[nc];
				if (cost < S.g[nc]) {
					if (S.g[nc] === 1e9) S.touched.push(nc);
					S.g[nc] = cost; S.from[nc] = c; S.dir[nc] = -1; S.st[nc] = 1;
					AI.A.hpush(S.heap, nc, cost + hval(nc, useF ? bG : bS));
				}
				if (O.g[nc] < 1e9) {
					const tot = S.g[nc] + O.g[nc];
					if (tot < best) { best = tot; bestC = nc; }
				}
			}
		}
	}
	AI.A.expanded = expanded;
	if (bestC < 0) return null;
	// 拼路径：F 半边 source→bestC，B 半边 bestC→goal
	const head = [];
	let cur = bestC, g1 = 0;
	while (cur >= 0 && g1++ < 300000) { head.push(cur); cur = F.from[cur]; }
	head.reverse();
	const tail = [];
	cur = B.from[bestC]; g1 = 0;
	while (cur >= 0 && g1++ < 300000) { tail.push(cur); cur = B.from[cur]; }
	AI.A.biStats.hits++;
	AI.A.biStats.expanded += expanded;
	return head.concat(tail);
};
