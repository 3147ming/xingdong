/**
 * 碰撞世界：轴对齐包围盒（AABB）集合 + 均匀网格空间哈希
 *
 * - 角色移动采用"分轴移动 + 推出"的简化方案（FPS 常用且稳定）
 * - 射线检测使用 slab 算法，供射击、AI 视线判断复用
 * - 空间哈希：地图切成 4m 网格，查询只遍历附近格子，
 *   把每帧 AABB 检测从 O(所有盒子) 降到 O(附近盒子)
 * - 查询结果走栈式缓冲池，避免每帧临时数组分配
 */
import * as THREE from 'three';

/** 网格单元尺寸（米）。地图 56×44m ≈ 14×11 格 */
const CELL_SIZE = 4;

export class CollisionWorld {
  constructor() {
    this.boxes = []; // { min: Vector3, max: Vector3, tag: string }
    this.cellSize = CELL_SIZE;
    this._grid = new Map();   // "cx,cz" -> box[]
    this._dirty = true;       // 增删后需要重建网格
    this._minX = 0;
    this._minZ = 0;
    this._maxCX = 0;
    this._maxCZ = 0;
    // 查询缓冲池（栈式，支持嵌套查询）
    this._bufPool = [];
    this._bufStack = [];
    this._mark = 0;
    this._scratchNormal = new THREE.Vector3();
    this._scratchDir = new THREE.Vector3();
    this._probe = new THREE.Vector3();
  }

  /** 清空全部碰撞盒（切换地图时重建世界） */
  clear() {
    this.boxes.length = 0;
    this._grid.clear();
    this._dirty = true;
  }

  /** 以中心点 + 尺寸添加碰撞盒 */
  addBox(cx, cy, cz, sx, sy, sz, tag = 'wall') {
    const box = {
      min: new THREE.Vector3(cx - sx / 2, cy - sy / 2, cz - sz / 2),
      max: new THREE.Vector3(cx + sx / 2, cy + sy / 2, cz + sz / 2),
      tag,
      _mark: 0,
    };
    this.boxes.push(box);
    this._dirty = true;
    return box;
  }

  /** 移除碰撞盒（沙袋路障等动态物体） */
  removeBox(box) {
    const i = this.boxes.indexOf(box);
    if (i >= 0) {
      this.boxes.splice(i, 1);
      this._dirty = true;
    }
  }

  // ---------------- 空间哈希 ----------------
  /** 重建网格：只在增删后第一次查询时执行 */
  _rebuild() {
    this._grid.clear();
    this._dirty = false;
    if (!this.boxes.length) return;

    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const b of this.boxes) {
      if (b.min.x < minX) minX = b.min.x;
      if (b.min.z < minZ) minZ = b.min.z;
      if (b.max.x > maxX) maxX = b.max.x;
      if (b.max.z > maxZ) maxZ = b.max.z;
    }
    this._minX = minX;
    this._minZ = minZ;
    const cs = this.cellSize;
    this._maxCX = Math.floor((maxX - minX) / cs) + 1;
    this._maxCZ = Math.floor((maxZ - minZ) / cs) + 1;

    for (const b of this.boxes) {
      const x0 = Math.floor((b.min.x - minX) / cs);
      const x1 = Math.floor((b.max.x - minX) / cs);
      const z0 = Math.floor((b.min.z - minZ) / cs);
      const z1 = Math.floor((b.max.z - minZ) / cs);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cx + ',' + cz;
          let bucket = this._grid.get(key);
          if (!bucket) {
            bucket = [];
            this._grid.set(key, bucket);
          }
          bucket.push(b);
        }
      }
    }
  }

  _cellOf(v, min) {
    return Math.floor((v - min) / this.cellSize);
  }

  _pushBuf() {
    const b = this._bufPool.pop() || [];
    b.length = 0;
    this._bufStack.push(b);
    return b;
  }

  _popBuf() {
    const b = this._bufStack.pop();
    if (b) {
      b.length = 0;
      this._bufPool.push(b);
    }
  }

  /** 把某格子的盒子去重后写入 out */
  _collectCell(cx, cz, out, mark) {
    const bucket = this._grid.get(cx + ',' + cz);
    if (!bucket) return;
    for (let i = 0; i < bucket.length; i++) {
      const b = bucket[i];
      if (b._mark === mark) continue;
      b._mark = mark;
      out.push(b);
    }
  }

  /** 收集与 2D 矩形区域可能相交的盒子（写入调用方提供的缓冲） */
  _queryRect(minX, minZ, maxX, maxZ, out) {
    if (this._dirty) this._rebuild();
    const mark = ++this._mark;
    const x0 = Math.max(0, this._cellOf(minX, this._minX));
    const x1 = Math.min(this._maxCX, this._cellOf(maxX, this._minX));
    const z0 = Math.max(0, this._cellOf(minZ, this._minZ));
    const z1 = Math.min(this._maxCZ, this._cellOf(maxZ, this._minZ));
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) this._collectCell(cx, cz, out, mark);
    }
    return out;
  }

  /**
   * 2D DDA 遍历射线经过的格子，收集候选盒子。
   * 网格是 2D 的，盒子按 2D 投影注册，命中它的射线必然经过其所在格子。
   */
  _queryRay(origin, dir, maxDist, out) {
    if (this._dirty) this._rebuild();
    const mark = ++this._mark;
    const cs = this.cellSize;
    const dx = dir.x;
    const dz = dir.z;

    let cx = this._cellOf(origin.x, this._minX);
    let cz = this._cellOf(origin.z, this._minZ);

    // 射线接近垂直（只沿 Y 运动）：退化为起点所在格
    if (Math.abs(dx) < 1e-8 && Math.abs(dz) < 1e-8) {
      this._collectCell(cx, cz, out, mark);
      return out;
    }

    const stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
    const stepZ = dz > 0 ? 1 : (dz < 0 ? -1 : 0);
    const nextX = this._minX + (cx + (stepX > 0 ? 1 : 0)) * cs;
    const nextZ = this._minZ + (cz + (stepZ > 0 ? 1 : 0)) * cs;
    let tMaxX = stepX === 0 ? Infinity : (nextX - origin.x) / dx;
    let tMaxZ = stepZ === 0 ? Infinity : (nextZ - origin.z) / dz;
    const tDeltaX = stepX === 0 ? Infinity : Math.abs(cs / dx);
    const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(cs / dz);
    if (tMaxX < 0) tMaxX = 0;
    if (tMaxZ < 0) tMaxZ = 0;

    // 最多跨 maxDist/cellSize + 4 格
    const maxSteps = Math.min(512, Math.ceil(maxDist / cs) + 4);
    for (let step = 0; step < maxSteps; step++) {
      this._collectCell(cx, cz, out, mark);
      if (Math.min(tMaxX, tMaxZ) > maxDist) break;
      if (tMaxX < tMaxZ) {
        cx += stepX;
        tMaxX += tDeltaX;
      } else {
        cz += stepZ;
        tMaxZ += tDeltaZ;
      }
    }
    return out;
  }

  // ---------------- 角色移动 ----------------
  /**
   * 角色移动（脚底中心点坐标）
   * @param {THREE.Vector3} pos 脚底位置（会被原地修改）
   * @param {THREE.Vector3} vel 速度（会被修改）
   * @param {number} dt 帧时间
   * @param {number} radius 水平半径
   * @param {number} height 碰撞体高度
   * @returns {{grounded:boolean, hitWall:boolean}}
   */
  moveCharacter(pos, vel, dt, radius, height) {
    let grounded = false;
    let hitWall = false;

    // 本帧位移包络：只查这条扫掠范围内的格子
    const endX = pos.x + vel.x * dt;
    const endZ = pos.z + vel.z * dt;
    const near = this._pushBuf();
    this._queryRect(
      Math.min(pos.x, endX) - radius - 0.1,
      Math.min(pos.z, endZ) - radius - 0.1,
      Math.max(pos.x, endX) + radius + 0.1,
      Math.max(pos.z, endZ) + radius + 0.1,
      near
    );

    // ---- X 轴 ----
    pos.x += vel.x * dt;
    for (let i = 0; i < near.length; i++) {
      const b = near[i];
      if (this._overlaps(pos, radius, height, b)) {
        if (vel.x > 0) pos.x = b.min.x - radius - 0.001;
        else if (vel.x < 0) pos.x = b.max.x + radius + 0.001;
        vel.x = 0;
        hitWall = true;
      }
    }

    // ---- Z 轴 ----
    pos.z += vel.z * dt;
    for (let i = 0; i < near.length; i++) {
      const b = near[i];
      if (this._overlaps(pos, radius, height, b)) {
        if (vel.z > 0) pos.z = b.min.z - radius - 0.001;
        else if (vel.z < 0) pos.z = b.max.z + radius + 0.001;
        vel.z = 0;
        hitWall = true;
      }
    }

    // ---- Y 轴 ----
    pos.y += vel.y * dt;
    for (let i = 0; i < near.length; i++) {
      const b = near[i];
      if (this._overlaps(pos, radius, height, b)) {
        if (vel.y <= 0) {
          // 下落：站到盒子顶部
          pos.y = b.max.y + 0.001;
          grounded = true;
        } else {
          // 上升：顶到盒子底部
          pos.y = b.min.y - height - 0.001;
        }
        vel.y = 0;
      }
    }
    this._popBuf();

    // 地图地面（y = 0）
    if (pos.y <= 0) {
      pos.y = 0;
      if (vel.y < 0) vel.y = 0;
      grounded = true;
    }

    // 站立检测（轻微向下探测，保证走下平台后能立即恢复重力）
    if (!grounded && vel.y <= 0.01) {
      const feet = this._pushBuf();
      this._queryRect(
        pos.x - radius, pos.z - radius,
        pos.x + radius, pos.z + radius,
        feet
      );
      for (let i = 0; i < feet.length; i++) {
        if (this._overlapsAt(pos.x, pos.y - 0.06, pos.z, radius, height, feet[i])) {
          grounded = true;
          break;
        }
      }
      this._popBuf();
    }

    return { grounded, hitWall };
  }

  /** 角色 AABB 与碰撞盒是否重叠（脚底向上抬 2cm，避免贴地误判） */
  _overlaps(pos, radius, height, b) {
    return this._overlapsAt(pos.x, pos.y, pos.z, radius, height, b);
  }

  _overlapsAt(px, py, pz, radius, height, b) {
    const minY = py + 0.02;
    return (
      px + radius > b.min.x &&
      px - radius < b.max.x &&
      minY < b.max.y &&
      py + height > b.min.y &&
      pz + radius > b.min.z &&
      pz - radius < b.max.z
    );
  }

  /**
   * 射线检测（返回最近命中）
   * @returns {null|{distance:number, point:THREE.Vector3, normal:THREE.Vector3, tag:string}}
   */
  raycast(origin, dir, maxDist = Infinity) {
    const near = this._pushBuf();
    this._queryRay(origin, dir, maxDist, near);
    let best = null;
    for (let i = 0; i < near.length; i++) {
      const b = near[i];
      const hit = this._rayBox(origin, dir, b, maxDist);
      if (hit && (!best || hit.distance < best.distance)) {
        best = {
          distance: hit.distance,
          point: origin.clone().addScaledVector(dir, hit.distance),
          // 每次胜出都克隆法线：共享变量会被后续测试覆盖
          normal: hit.normal.clone(),
          tag: b.tag,
          box: b,
        };
      }
    }
    this._popBuf();
    return best;
  }

  /** slab 算法：射线与 AABB 求交（法线写入复用向量） */
  _rayBox(origin, dir, b, maxDist) {
    let tmin = 0;
    let tmax = maxDist;
    let normalAxis = -1;
    let sign = 0;

    for (let i = 0; i < 3; i++) {
      const axis = i === 0 ? 'x' : (i === 1 ? 'y' : 'z');
      const o = origin[axis];
      const d = dir[axis];
      const lo = b.min[axis];
      const hi = b.max[axis];

      if (Math.abs(d) < 1e-8) {
        if (o < lo || o > hi) return null;
        continue;
      }

      let t1 = (lo - o) / d;
      let t2 = (hi - o) / d;
      let s = -1;
      if (t1 > t2) {
        const tmp = t1; t1 = t2; t2 = tmp;
        s = 1;
      }
      if (t1 > tmin) {
        tmin = t1;
        normalAxis = i;
        sign = s;
      }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }

    if (normalAxis === -1) return null;

    const normal = this._scratchNormal;
    normal.set(0, 0, 0);
    if (normalAxis === 0) normal.x = sign;
    else if (normalAxis === 1) normal.y = sign;
    else normal.z = sign;
    return { distance: tmin, normal };
  }

  /** 两点之间是否被遮挡（AI 视线判断） */
  lineOfSight(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist < 0.001) return true;
    const inv = 1 / dist;
    this._scratchDir.set(dx * inv, dy * inv, dz * inv);
    const hit = this.raycast(from, this._scratchDir, dist - 0.2);
    return !hit;
  }

  /**
   * 第三轮：指定位置能否容纳给定高度的角色（蹲伏起身检测）
   * 用于防止松开蹲伏时头顶被矮掩体卡住
   */
  canFit(pos, radius, height) {
    const near = this._pushBuf();
    this._queryRect(
      pos.x - radius, pos.z - radius,
      pos.x + radius, pos.z + radius,
      near
    );
    let fits = true;
    for (let i = 0; i < near.length; i++) {
      if (this._overlaps(pos, radius, height, near[i])) {
        fits = false;
        break;
      }
    }
    this._popBuf();
    return fits;
  }

  /**
   * 跳跃翻越探测：正前方是否有可以站上去的矮障碍（箱体 / 矮墙 / 集装箱）
   * @param {THREE.Vector3} pos 脚底位置
   * @param {number} dirX 朝向 X（无需归一化）
   * @param {number} dirZ 朝向 Z
   * @param {number} radius 角色半径
   * @param {number} height 碰撞体高度
   * @param {number} maxRise 最大可翻越高度差
   * @returns {number|null} 可落脚顶面高度
   */
  findVaultTop(pos, dirX, dirZ, radius, height, maxRise = 2.65) {
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return null;
    // 探针点落在角色前方一个身位，要求落在盒顶内侧
    const px = pos.x + (dirX / len) * (radius + 0.4);
    const pz = pos.z + (dirZ / len) * (radius + 0.4);
    const near = this._pushBuf();
    this._queryRect(px, pz, px, pz, near);
    let top = null;
    for (let i = 0; i < near.length; i++) {
      const b = near[i];
      if (b.tag === 'floor') continue;
      const rise = b.max.y - pos.y;
      if (rise < 0.25 || rise > maxRise) continue;
      if (px <= b.min.x + 0.05 || px >= b.max.x - 0.05 ||
          pz <= b.min.z + 0.05 || pz >= b.max.z - 0.05) continue;
      // 顶面必须站得下（避免翻越后头顶卡进堆叠物）
      this._probe.set(px, b.max.y + 0.002, pz);
      if (!this.canFit(this._probe, radius, height)) continue;
      if (top == null || b.max.y < top) top = b.max.y;
    }
    this._popBuf();
    return top;
  }
}
