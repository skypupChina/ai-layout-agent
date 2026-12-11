// ai_04_astar.js - 多源 A*（8 邻域 + 过孔换层 + 方向记忆用于拐弯惩罚）
AI.A = { g: null, from: null, state: null, dir: null, heap: null, goal: null, expanded: 0 };

AI.A.init = function () {
	const N = AI.G.N;
	AI.A.g = new Float32Array(N);
	AI.A.from = new Int32Array(N);
	AI.A.state = new Uint8Array(N);
	AI.A.dir = new Int8Array(N);
	AI.A.goal = new Uint8Array(N);
	AI.A.heap = { n: 0, cap: 1 << 16, idx: new Int32Array(1 << 16), key: new Float32Array(1 << 16) };
};

// 二叉堆
AI.A.push = function (idx, key) {
	const H = AI.A.heap;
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

AI.A.pop = function () {
	const H = AI.A.heap;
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

// 方向索引：0..7，-1 = 起点/换层
AI.A.DX = [1, 1, 0, -1, -1, -1, 0, 1];
AI.A.DY = [0, 1, 1, 1, 0, -1, -1, -1];
AI.A.DC = [1, 1.41421356, 1, 1.41421356, 1, 1.41421356, 1, 1.41421356];

// 多源 A*：sources = 起点格数组；goalMask 已填 1 的格为目标
AI.A.search = function (netId, variantKey, sources, budget, viaCost, bendPenalty) {
	const NX = AI.G.NX, NY = AI.G.NY, N = AI.G.N;
	const g = AI.A.g, from = AI.A.from, st = AI.A.state, dir = AI.A.dir, goal = AI.A.goal;
	g.fill(1e9); from.fill(-1); st.fill(0); dir.fill(-1);
	const H = AI.A.heap; H.n = 0;
	AI.A.expanded = 0;

	// 目标包围盒（估算启发值）
	let gx0 = 1e9, gx1 = -1, gy0 = 1e9, gy1 = -1;
	for (let li = 0; li < 6; li++) {
		for (let c = li * NX * NY; c < (li + 1) * NX * NY; c++) {
			if (goal[c]) {
				const ix = c % NX, iy = ((c / NX) | 0) % NY;
				if (ix < gx0) gx0 = ix; if (ix > gx1) gx1 = ix;
				if (iy < gy0) gy0 = iy; if (iy > gy1) gy1 = iy;
			}
		}
	}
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
		if (g[c] > 0) { g[c] = 0; st[c] = 1; AI.A.push(c, hval(c)); }
	}

	const VC = (viaCost === undefined) ? 25 : viaCost;
	const BP = (bendPenalty === undefined) ? 0.15 : bendPenalty;

	while (H.n > 0) {
		const c = AI.A.pop();
		if (st[c] === 2) continue;
		st[c] = 2;
		if (goal[c]) { return AI.A.reconstruct(c); }
		if (++AI.A.expanded > budget) return null;

		const li = Math.floor(c / (NX * NY));
		const ix = c % NX, iy = ((c / NX) | 0) % NY;
		const d0 = dir[c];
		const gc = g[c];

		// 同层 8 邻域
		for (let d = 0; d < 8; d++) {
			const nx = ix + AI.A.DX[d], ny = iy + AI.A.DY[d];
			if (nx < 1 || ny < 1 || nx >= NX - 1 || ny >= NY - 1) continue;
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
			if (cost < g[nc]) {
				g[nc] = cost; from[nc] = c; dir[nc] = d; st[nc] = 1;
				AI.A.push(nc, cost + hval(nc));
			}
		}

		// 过孔换层
		if (AI.G.viaOk(c, netId)) {
			for (let l2 = 0; l2 < 6; l2++) {
				if (l2 === li) continue;
				const nc = (l2 * NY + iy) * NX + ix;
				if (st[nc] === 2) continue;
				if (!AI.G.passable(nc, netId)) continue;
				const cost = gc + VC;
				if (cost < g[nc]) {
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
