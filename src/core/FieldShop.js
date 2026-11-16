/**
 * 战地军需商店（局内，闯关 / 无尽）
 *
 * 从 Game.js 抽出的独立模块：商品列表生成、购买结算、UI 回写。
 * 只通过构造时注入的 game 引用读写局内状态（runGold / gun / player / trapSystem / defenseUI / hud），
 * 不持有任何跨局数据，避免和局外经济耦合。
 */
import { WEAPON_UNLOCKED } from '../config/weapon.js';
import { FIELD } from '../config/economy.js';

export class FieldShop {
  constructor(game) {
    this.game = game;
  }

  /** 商品列表（带可买状态与提示） */
  items() {
    const g = this.game;
    const h = g.player.health;
    return FIELD.order.map((id) => {
      const it = FIELD.items[id];
      let disabled = false;
      let tip = '局内补给';
      if (it.kind === 'ammo') {
        const cur = g.gun.reserveOf(it.weapon);
        const cap = g.gun.reserveCap(it.weapon);
        tip = `备弹 ${Math.round(cur)}/${cap}`;
        if (cur >= cap) { disabled = true; tip = '备弹已满'; }
      } else if (it.kind === 'armor') {
        tip = `护甲 ${Math.round(h.armor)}/${Math.round(h.maxArmor)}`;
        if (h.armor >= h.maxArmor - 0.01) { disabled = true; tip = '护甲已满'; }
      } else if (it.kind === 'heal') {
        tip = `生命 ${Math.round(h.health)}/${Math.round(h.maxHealth)}`;
        if (h.health >= h.maxHealth - 0.01) { disabled = true; tip = '生命已满'; }
      } else if (it.kind === 'trap') {
        tip = g.trapSystem.blueprint === it.trap ? '已持有该蓝图' : '购买后按 F 放置';
      }
      return {
        id,
        name: it.name,
        desc: it.desc,
        costLabel: `${it.cost} 金币`,
        tip,
        affordable: g.runGold >= it.cost,
        disabled,
      };
    });
  }

  /** 结算面板状态 */
  state() {
    return { gold: this.game.runGold, items: this.items() };
  }

  /** 购买一件商品；会直接更新商店面板与 HUD 提示 */
  buy(id) {
    const g = this.game;
    const it = FIELD.items[id];
    if (!it || !g.defenseUI) return;

    if (g.runGold < it.cost) {
      g.defenseUI.updateShop(this.state(), '局内金币不足');
      return;
    }

    let applied = 0;
    const h = g.player.health;
    if (it.kind === 'ammo') {
      applied = g.gun.addSupplyFor(it.weapon, it.amount);
    } else if (it.kind === 'armor') {
      const before = h.armor;
      h.addArmor(it.amount);
      applied = h.armor - before;
    } else if (it.kind === 'heal') {
      applied = h.heal(it.amount);
    } else if (it.kind === 'full') {
      for (const w of WEAPON_UNLOCKED) applied += g.gun.addSupplyFor(w, 9999);
      const beforeArmor = h.armor;
      h.addArmor(9999);
      applied += h.armor - beforeArmor;
      const beforeHp = h.health;
      h.heal(9999);
      applied += h.health - beforeHp;
    } else if (it.kind === 'trap') {
      applied = g.trapSystem.setBlueprint(it.trap) ? 1 : 0;
    }

    if (applied <= 0) {
      g.defenseUI.updateShop(this.state(), '该项已满，未扣除金币');
      return;
    }

    g.runGold -= it.cost;
    g.defenseUI.setRunGold(g.runGold);
    g.defenseUI.updateShop(this.state(), `${it.name} 补给完成`);
    g.hud.showSupplyToast(it.name, it.desc);

    // 装置购买后立刻收起商店，方便玩家走到位置按 F 放置
    if (it.kind === 'trap') {
      g._closeShop();
      g.hud.showSupplyToast('蓝图已就绪', `走到位置按 F 放置${it.name}（B 取消）`);
    }
  }
}
