/**
 * 导航网格：从碰撞盒烘焙 2D 可行走网格 + A* 寻路
 *
 * 解决的问题：丧尸直线逼近时会被 L 形货架 / 集装箱卡住，只能原地蹭墙。
 * 做法：
 *  - 以 1m 为格，把"挡路且高于台阶高度"的碰撞盒投影到网格上，按敌人半径外扩；
 *  - A* 八向搜索（禁止贴角穿越），路径用 2D 视线做拉直（string pulling）；
 *  - 所有数组复用，寻路结果按敌人节流，避免每帧重算。
 *
 * 纯手写、零依赖；网格规模约 60×45 格，单次寻路开销可忽略。
 */

/** 敌人碰撞半径（与 ENEMY.radius 对齐） */
const AGENT_RADIUS = 0.4;
/** 低于此高度的障碍视为可跨过（不阻挡寻路） */
const STEP_HEIGHT = 0.45;
/** 网格边长（米） */
const CELL = 1.0;

const SQRT2 = Math.SQRT2;

/** 简易二叉堆（按 f 值取最小），避免每次寻路分配数组 */
class MinHeap {
  constructor() {
    this.items = new Int32Array(1024);
    this.size = 0;
    this.score = null;
  }

  reset(score) {
    this.size = 0;
    this.score = score;
  }

  _grow() {
    const next = new Int32Array(this.items.length * 2);
    next.set(this.items);
    this.items = next;
  }

  push(idx) {
    if (this.size >= this.items.length) this._grow();
    const items = this.items;
    const score = this.score;
    let i = this.size++;
    items[i] = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (score[items[parent]] <= score[idx]) break;
      items[i] = items[parent];
      items[parent] = idx;
      i = parent;
    }
  }

  pop() {
    const items = this.items;
    const score = this.score;
    const top = items[0];
    const last = items[--this.size];
    if (this.size > 0) {
      let i = 0;
      items[0] = last;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let small = i;
        if (l < this.size && score[items[l]] < score[items[small]]) small = l;
        if (r < this.size && score[items[r]] < score[items[small]]) small = r;
        if (small === i) break;
        const tmp = items[i];
        items[i] = items[small];
        items[small] = tmp;
        i = small;
      }
    }
    return top;
  }
}

export class NavGrid {
  constructor(cellSize = CELL) {
    this.cell = cellSize;
    this.cols = 0;
    this.rows = 0;
    this.minX = 0;
    this.minZ = 0;
    this.blocked = null;
    this.version = 0;

    // 寻路复用缓冲
    this._g = null;
    this._f = null;
    this._from = null;
    this._state = null;   // 0=未访问 1=开启 2=关闭
    this._heap = new MinHeap();
    this._path = [];
    this._tmpPath = [];
  }

  /** 从碰撞世界烘焙导航网格（换图 / 地图变动后调用） */
  build(collision, opts = {}) {
    const boxes = collision.boxes;
    const padding = 2;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const b of boxes) {
      if (b.tag === 'floor') continue;
      if (b.min.x < minX) minX = b.min.x;
      if (b.min.z < minZ) minZ = b.min.z;
      if (b.max.x > maxX) maxX = b.max.x;
      if (b.max.z > maxZ) maxZ = b.max.z;
    }
    if (!isFinite(minX)) {
      minX = -padding; minZ = -padding; maxX = padding; maxZ = padding;
    }
    const radius = opts.agentRadius ?? AGENT_RADIUS;
    const step = opts.stepHeight ?? STEP_HEIGHT;

    this.minX = minX - padding;
    this.minZ = minZ - padding;
    this.cols = Math.max(1, Math.ceil((maxX + padding - this.minX) / this.cell));
    this.rows = Math.max(1, Math.ceil((maxZ + padding - this.minZ) / this.cell));

    const n = this.cols * this.rows;
    this.blocked = new Uint8Array(n);
    this._g = new Float32Array(n);
    this._f = new Float32Array(n);
    this._from = new Int32Array(n);
    this._state = new Uint8Array(n);

    // 障碍投影：按敌人半径外扩后覆盖到的格子全部标记为阻挡
    for (const b of boxes) {
      if (b.tag === 'floor') continue;
      if (b.max.y <= step) continue;              // 矮于台阶高度，可跨过
      if (b.min.y >= step + 1.6) continue;        // 悬空高处（头顶横梁）不阻挡行走
      const x0 = Math.floor((b.min.x - radius - this.minX) / this.cell);
      const x1 = Math.floor((b.max.x + radius - this.minX) / this.cell);
      const z0 = Math.floor((b.min.z - radius - this.minZ) / this.cell);
      const z1 = Math.floor((b.max.z + radius - this.minZ) / this.cell);
      for (let cz = Math.max(0, z0); cz <= Math.min(this.rows - 1, z1); cz++) {
        for (let cx = Math.max(0, x0); cx <= Math.min(this.cols - 1, x1); cx++) {
          this.blocked[cz * this.cols + cx] = 1;
        }
      }
    }
    this.version += 1;
    return this;
  }

  // ---------------- 坐标换算 ----------------
  cellX(x) { return Math.floor((x - this.minX) / this.cell); }
  cellZ(z) { return Math.floor((z - this.minZ) / this.cell); }
  worldX(cx) { return this.minX + (cx + 0.5) * this.cell; }
  worldZ(cz) { return this.minZ + (cz + 0.5) * this.cell; }

  inBounds(cx, cz) {
    return cx >= 0 && cz >= 0 && cx < this.cols && cz < this.rows;
  }

  isBlockedCell(cx, cz) {
    if (!this.inBounds(cx, cz)) return true;
    return this.blocked[cz * this.cols + cx] === 1;
  }

  isWalkable(x, z) {
    return !this.isBlockedCell(this.cellX(x), this.cellZ(z));
  }

  /** 找离指定世界坐标最近的可走格子（目标卡在障碍里时用） */
  nearestWalkable(x, z, maxRing = 6) {
    const cx = this.cellX(x);
    const cz = this.cellZ(z);
    if (!this.isBlockedCell(cx, cz)) return { cx, cz };
    for (let ring = 1; ring <= maxRing; ring++) {
      for (let dz = -ring; dz <= ring; dz++) {
        for (let dx = -ring; dx <= ring; dx++) {
          if (Math.abs(dx) !== ring && Math.abs(dz) !== ring) continue;
          const nx = cx + dx;
          const nz = cz + dz;
          if (!this.isBlockedCell(nx, nz)) return { cx: nx, cz: nz };
        }
      }
    }
    return null;
  }

  /**
   * 2D 视线：两点连线是否不穿过任何阻挡格（超覆盖网格遍历）
   * 用于路径拉直与"能否直接冲过去"判断
   */
  hasLine(ax, az, bx, bz) {
    let cx = this.cellX(ax);
    let cz = this.cellZ(az);
    const ex = this.cellX(bx);
    const ez = this.cellZ(bz);
    if (this.isBlockedCell(cx, cz) || this.isBlockedCell(ex, ez)) return false;
    if (cx === ex && cz === ez) return true;

    const dx = bx - ax;
    const dz = bz - az;
    const stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
    const stepZ = dz > 0 ? 1 : (dz < 0 ? -1 : 0);
    const cs = this.cell;
    const nextX = this.minX + (cx + (stepX > 0 ? 1 : 0)) * cs;
    const nextZ = this.minZ + (cz + (stepZ > 0 ? 1 : 0)) * cs;
    let tMaxX = stepX === 0 ? Infinity : (nextX - ax) / dx;
    let tMaxZ = stepZ === 0 ? Infinity : (nextZ - az) / dz;
    const tDeltaX = stepX === 0 ? Infinity : Math.abs(cs / dx);
    const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(cs / dz);
    if (tMaxX < 0) tMaxX = 0;
    if (tMaxZ < 0) tMaxZ = 0;

    const maxSteps = this.cols + this.rows + 4;
    for (let guard = 0; guard < maxSteps; guard++) {
      if (cx === ex && cz === ez) return true;
      if (tMaxX < tMaxZ) {
        // 斜穿时同时检查侧邻格，避免擦角
        if (Math.abs(tMaxX - tMaxZ) < 1e-6 && this.isBlockedCell(cx + stepX, cz)) return false;
        cx += stepX;
        tMaxX += tDeltaX;
      } else {
        if (Math.abs(tMaxX - tMaxZ) < 1e-6 && this.isBlockedCell(cx, cz + stepZ)) return false;
        cz += stepZ;
        tMaxZ += tDeltaZ;
      }
      if (this.isBlockedCell(cx, cz)) return false;
    }
    return true;
  }

  /**
   * A* 寻路
   * @returns {Array<{x:number,z:number}>|null} 世界坐标路径（不含起点，末点为终点）
   */
  findPath(sx, sz, tx, tz) {
    if (!this.blocked) return null;
    const start = this.nearestWalkable(sx, sz);
    const goal = this.nearestWalkable(tx, tz);
    if (!start || !goal) return null;
    if (start.cx === goal.cx && start.cz === goal.cz) return null;
    if (this.hasLine(sx, sz, tx, tz)) {
      this._path.length = 0;
      this._path.push({ x: tx, z: tz });
      // 返回副本：多个敌人各自持有自己的路径
      return this._path.slice();
    }

    const cols = this.cols;
    const g = this._g;
    const f = this._f;
    const from = this._from;
    const state = this._state;
    g.fill(Infinity);
    state.fill(0);

    const startIdx = start.cz * cols + start.cx;
    const goalIdx = goal.cz * cols + goal.cx;

    const heuristic = (cx, cz) => {
      const dx = Math.abs(cx - goal.cx);
      const dz = Math.abs(cz - goal.cz);
      // 八向距离
      return (dx + dz) + (SQRT2 - 2) * Math.min(dx, dz);
    };

    g[startIdx] = 0;
    f[startIdx] = heuristic(start.cx, start.cz);
    from[startIdx] = -1;
    state[startIdx] = 1;
    this._heap.reset(f);
    this._heap.push(startIdx);

    let found = false;
    let guard = 0;
    const maxIter = cols * this.rows;

    while (this._heap.size > 0 && guard++ < maxIter) {
      const cur = this._heap.pop();
      if (state[cur] === 2) continue;
      state[cur] = 2;
      if (cur === goalIdx) { found = true; break; }

      const cx = cur % cols;
      const cz = (cur - cx) / cols;

      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dz === 0) continue;
          const nx = cx + dx;
          const nz = cz + dz;
          if (this.isBlockedCell(nx, nz)) continue;
          // 斜向必须两侧都通，避免穿墙角
          if (dx !== 0 && dz !== 0) {
            if (this.isBlockedCell(cx + dx, cz) || this.isBlockedCell(cx, cz + dz)) continue;
          }
          const ni = nz * cols + nx;
          if (state[ni] === 2) continue;
          const cost = g[cur] + (dx !== 0 && dz !== 0 ? SQRT2 : 1);
          if (cost < g[ni]) {
            g[ni] = cost;
            from[ni] = cur;
            f[ni] = cost + heuristic(nx, nz);
            state[ni] = 1;
            this._heap.push(ni);
          }
        }
      }
    }

    if (!found) return null;

    // 回溯
    this._tmpPath.length = 0;
    let node = goalIdx;
    let backGuard = 0;
    while (node !== -1 && backGuard++ < maxIter) {
      const cx = node % cols;
      const cz = (node - cx) / cols;
      this._tmpPath.push({ x: this.worldX(cx), z: this.worldZ(cz) });
      node = from[node];
    }
    this._tmpPath.reverse();
    // 末点用真实目标位置，落点更自然
    if (this._tmpPath.length) {
      this._tmpPath[this._tmpPath.length - 1].x = tx;
      this._tmpPath[this._tmpPath.length - 1].z = tz;
    }

    return this._smooth(this._tmpPath, sx, sz).slice();
  }

  /** 路径拉直：能直线到达的中间点全部删掉 */
  _smooth(points, sx, sz) {
    if (points.length <= 1) return points;
    const out = this._path;
    out.length = 0;
    let anchorX = sx;
    let anchorZ = sz;
    let i = 0;
    while (i < points.length) {
      // 从最远点往回找第一个能直线到达的
      let best = i;
      for (let j = points.length - 1; j > i; j--) {
        if (this.hasLine(anchorX, anchorZ, points[j].x, points[j].z)) {
          best = j;
          break;
        }
      }
      out.push(points[best]);
      anchorX = points[best].x;
      anchorZ = points[best].z;
      i = best + 1;
    }
    return out;
  }
}
