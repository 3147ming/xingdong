/**
 * NavGrid 单元测试：烘焙 / 可走判定 / A* 绕障 / 视线
 *
 * 用假的碰撞世界（只提供 boxes 数组，元素含 min/max/tag）驱动，
 * 不依赖 three.js，纯 Node 环境可跑。
 *
 * 注意：导航网格的边界由「非 floor 盒」的包围盒 + 2m 内边距决定，
 * 所以每个测试世界都要有一块覆盖测试区域的地面盒（高度低于台阶，不阻挡）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NavGrid } from '../src/world/NavGrid.js';

/** 以 (cx,cz) 为中心、尺寸 sx×sz、高度 0~h 的盒 */
function box(cx, cz, sx, sz, h = 2) {
  return {
    min: { x: cx - sx / 2, y: 0, z: cz - sz / 2 },
    max: { x: cx + sx / 2, y: h, z: cz + sz / 2 },
    tag: 'wall',
  };
}

/** 地面：定义网格范围，但低于台阶高度所以不阻挡 */
function ground(half = 16) {
  return box(0, 0, half * 2, half * 2, 0.05);
}

function world(boxes) {
  return { boxes: [ground(), ...boxes] };
}

test('空地：任意两点都能规划出直线路径', () => {
  const nav = new NavGrid().build(world([]));
  const path = nav.findPath(-8, -8, 8, 8);
  assert.ok(path, '应返回路径');
  assert.equal(path.length, 1, '无障碍时应拉直为单点');
  assert.ok(Math.abs(path[0].x - 8) < 1e-6 && Math.abs(path[0].z - 8) < 1e-6);
});

test('墙：路径绕开门洞且不穿过阻挡格', () => {
  // 一道 0.6m 厚的墙，中间留 4m 门洞（减去半径外扩后仍可通过）
  const nav = new NavGrid().build(world([
    box(0, -6, 0.6, 8, 2),    // z: -10 ~ -2
    box(0, 6, 0.6, 8, 2),     // z: 2 ~ 10
  ]));
  const path = nav.findPath(-6, 0, 6, 0);
  assert.ok(path, '存在门洞时应找到路径');
  for (const p of path) {
    assert.ok(nav.isWalkable(p.x, p.z), `路点 (${p.x},${p.z}) 落在阻挡格`);
  }
  // 正对墙体（非门洞）时不通视
  assert.equal(nav.hasLine(-6, -6, 6, -6), false, '正对墙时不应通视');
  // 穿过门洞时通视
  assert.equal(nav.hasLine(-6, 0, 6, 0), true, '穿过门洞应通视');
});

test('矮障碍不阻挡寻路（台阶高度以下）', () => {
  const nav = new NavGrid().build(world([box(0, 0, 6, 6, 0.3)]));
  assert.equal(nav.isWalkable(0, 0), true, '0.3m 高的箱子应可跨过');
  const path = nav.findPath(-5, 0, 5, 0);
  assert.ok(path);
  assert.equal(path.length, 1, '矮障碍不影响直线路径');
});

test('高障碍阻挡并对路径产生绕行点', () => {
  const nav = new NavGrid().build(world([box(0, 0, 6, 6, 2)]));
  assert.equal(nav.isWalkable(0, 0), false, '2m 高的箱子应阻挡');
  const path = nav.findPath(-5, 0, 5, 0);
  assert.ok(path, '绕行应能找到路径');
  assert.ok(path.length >= 2, `应产生绕行点，实际 ${path.length}`);
});

test('nearestWalkable：从阻挡格找回最近可走格', () => {
  const nav = new NavGrid().build(world([box(0, 0, 4, 4, 2)]));
  assert.equal(nav.isWalkable(0, 0), false, '箱体中心应为阻挡');
  const cell = nav.nearestWalkable(0, 0);
  assert.ok(cell, '应能找到附近可走格');
  assert.equal(nav.isBlockedCell(cell.cx, cell.cz), false);
});

test('全封闭：目标不可达时返回 null', () => {
  // 用四面墙围成一个封闭房间，玩家在房内、目标在房外
  const boxes = [
    box(6, 0, 0.6, 14, 2),
    box(0, 6, 14, 0.6, 2),
    box(0, -6, 14, 0.6, 2),
    box(-6, 0, 0.6, 14, 2),
  ];
  const nav = new NavGrid().build(world(boxes));
  assert.equal(nav.isWalkable(0, 0), true, '房间内部应可走');
  const path = nav.findPath(0, 0, 12, 0);
  assert.equal(path, null, '被完全围住时不应返回路径');
});

test('网格规模与阻挡比例合理', () => {
  const nav = new NavGrid().build(world([
    box(0, 0, 10, 10, 2),
    box(14, 8, 6, 6, 2),
  ]));
  assert.ok(nav.cols > 10 && nav.rows > 10, `网格过小：${nav.cols}×${nav.rows}`);
  let blocked = 0;
  for (let i = 0; i < nav.blocked.length; i++) blocked += nav.blocked[i];
  assert.ok(blocked > 10, '应有阻挡格');
  assert.ok(blocked < nav.blocked.length * 0.9, '不应几乎全阻挡');
});
