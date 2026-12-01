import type { Send } from './world';
import { newPlan } from '../watch/catalog';
import { sanitizePlan, type HomeSnapshot as PlanHomeSnapshot, type PlanSnapshotItem } from '../watch/plan';

const defaultHome = (): PlanHomeSnapshot => ({ typeId: 'studio', name: 'Studio apartment', plan: newPlan('studio'), items: [] });

/** Where accounts are kept between server restarts (the server passes a file; tests and the in-page world pass nothing). */
export interface AccountStorage {
  load(): string | null;
  save(text: string): void;
}

export type HomeItem = PlanSnapshotItem;
export type HomeSnapshot = PlanHomeSnapshot;
export interface Sms {
  from: string;
  to: string;
  body: string;
  t: number;
}
export interface Account {
  cid: string;
  name: string;
  phone: string;
  address: string;
  home: HomeSnapshot;
  inbox: Sms[];
}

interface Conn {
  id: number;
  cid: string;
  name: string;
  account: Account | null;
  place: string;
  pos: { x: number; y: number; z: number; yaw: number; pose: string } | null;
}

const STREETS = ['Apex Road', 'Pit Lane', 'Chicane Close', 'Paddock Way', 'Hairpin Court', 'Podium Street', 'Slipstream Avenue', 'Grid Row', 'Kerb Lane', 'Checkered Terrace'];
export const BOT_PHONE = '555-0100';
const MAX_ITEMS = 80;
const MAX_INBOX = 200;
const HOME_KINDS = new Set(['bed', 'sofa', 'armchair', 'table', 'chair', 'shelf', 'plant', 'lamp', 'rug', 'desk', 'fridge', 'tv_tube', 'tv_hd', 'tv_4k', 'toilet', 'bath', 'sink', 'stove', 'wardrobe', 'pingpong', 'pool']);

/**
 * People in the world: identity (phone number, home address), text messages, who is where (stands of a race, someone's home),
 * home layouts that others can visit, and the shared TV in each home (watch parties).
 */
export class Social {
  private readonly conns = new Map<number, Conn>();
  private readonly accounts = new Map<string, Account>(); // by cid
  private readonly byPhone = new Map<string, Account>();
  private readonly byAddress = new Map<string, Account>();
  private readonly tv = new Map<string, { ch: string; watchers: Set<number> }>(); // by place
  private crowdClock = 0;
  private dirty = false;
  private saveClock = 0;

  constructor(
    private readonly send: Send,
    private readonly storage?: AccountStorage,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.load();
  }

  // ---------------------------------------------------------------- persistence
  private load(): void {
    try {
      const text = this.storage?.load();
      if (!text) return;
      const raw = JSON.parse(text) as { accounts?: Account[] };
      for (const a of raw.accounts ?? []) {
        if (typeof a.cid !== 'string' || typeof a.phone !== 'string' || typeof a.address !== 'string') continue;
        a.inbox = Array.isArray(a.inbox) ? a.inbox.slice(-MAX_INBOX) : [];
        a.home = this.cleanHome(a.home) ?? defaultHome();
        this.accounts.set(a.cid, a);
        this.byPhone.set(a.phone, a);
        this.byAddress.set(a.address, a);
      }
    } catch {
      /* a corrupt data file just starts fresh */
    }
  }

  save(): void {
    if (!this.storage || !this.dirty) return;
    this.dirty = false;
    try {
      this.storage.save(JSON.stringify({ accounts: [...this.accounts.values()] }));
    } catch {
      /* best effort */
    }
  }

  // ---------------------------------------------------------------- identity
  private account(cid: string, name: string): Account {
    let a = this.accounts.get(cid);
    if (!a) {
      const n = this.accounts.size;
      let phone = '';
      for (let k = n; !phone; k++) {
        const p = `555-${String(101 + ((k * 37) % 898)).padStart(4, '0')}`;
        if (!this.byPhone.has(p) && p !== BOT_PHONE) phone = p;
      }
      let address = '';
      for (let k = n; !address; k++) {
        const ad = `${100 + ((k * 53) % 880)} ${STREETS[k % STREETS.length]}`;
        if (!this.byAddress.has(ad)) address = ad;
      }
      a = { cid, name, phone, address, home: defaultHome(), inbox: [] };
      this.accounts.set(cid, a);
      this.byPhone.set(phone, a);
      this.byAddress.set(address, a);
      this.dirty = true;
    }
    return a;
  }

  connect(id: number, name: string): void {
    this.conns.set(id, { id, cid: '', name, account: null, place: '', pos: null });
  }

  hello(id: number, name: string, cid: unknown): { phone: string; address: string; inbox: Sms[] } {
    const c = this.conns.get(id)!;
    const key = typeof cid === 'string' && /^[\w-]{6,64}$/.test(cid) ? cid : `anon-${id}-${this.now()}`;
    if (!c.account || c.cid !== key) {
      c.cid = key;
      c.account = this.account(key, name);
    }
    if (c.account.name !== name) {
      c.account.name = name;
      this.dirty = true;
    }
    c.name = name;
    return { phone: c.account.phone, address: c.account.address, inbox: c.account.inbox.slice(-100) };
  }

  disconnect(id: number): void {
    const c = this.conns.get(id);
    this.conns.delete(id);
    if (c) this.leavePlace(c);
    this.save();
  }

  // ---------------------------------------------------------------- places and avatars
  private leavePlace(c: Conn): void {
    const t = this.tv.get(c.place);
    if (t?.watchers.delete(c.id)) this.pushTv(c.place);
    c.pos = null;
  }

  setPlace(id: number, place: unknown): void {
    const c = this.conns.get(id);
    if (!c || typeof place !== 'string' || place.length > 80) return;
    if (c.place === place) return;
    this.leavePlace(c);
    c.place = place;
    const t = this.tv.get(place);
    if (t) this.send(id, { type: 'tv', place, ch: t.ch, watchers: t.watchers.size });
  }

  setPos(id: number, m: Record<string, unknown>): void {
    const c = this.conns.get(id);
    if (!c || !c.place) return;
    const n = (k: string) => (typeof m[k] === 'number' && Number.isFinite(m[k] as number) ? Math.round((m[k] as number) * 100) / 100 : null);
    const x = n('x'), y = n('y'), z = n('z'), yaw = n('yaw');
    if (x === null || y === null || z === null || yaw === null || Math.abs(x) > 5000 || Math.abs(y) > 5000) return;
    c.pos = { x, y, z, yaw, pose: m.pose === 'sit' || m.pose === 'lie' ? m.pose : 'stand' };
  }

  /** Who is in a place (for tests and the directory). */
  members(place: string): Conn[] {
    return [...this.conns.values()].filter((c) => c.place === place);
  }

  tick(dt: number): void {
    this.crowdClock += dt;
    this.saveClock += dt;
    if (this.saveClock > 30) {
      this.saveClock = 0;
      this.save();
    }
    if (this.crowdClock < 0.12) return;
    this.crowdClock = 0;
    const places = new Map<string, Conn[]>();
    for (const c of this.conns.values()) if (c.place && c.pos) (places.get(c.place) ?? places.set(c.place, []).get(c.place)!).push(c);
    for (const [place, list] of places) {
      if (list.length < 2) continue;
      for (const c of this.members(place)) {
        const people = list.filter((o) => o.id !== c.id).map((o) => ({ id: o.id, name: o.name, ...o.pos! }));
        this.send(c.id, { type: 'crowd', place, people });
      }
    }
    // Someone who is alone still needs to learn that everybody left.
    for (const c of this.conns.values()) if (c.place && !places.has(c.place)) this.send(c.id, { type: 'crowd', place: c.place, people: [] });
  }

  // ---------------------------------------------------------------- homes
  private cleanHome(h: unknown): HomeSnapshot | null {
    const o = h as { typeId?: unknown; name?: unknown; plan?: unknown; items?: unknown } | null;
    if (!o || !Array.isArray(o.items)) return null;
    const plan = sanitizePlan(o.plan);
    if (!plan) return null;
    const items: HomeItem[] = [];
    for (const it of o.items.slice(0, MAX_ITEMS) as Array<Record<string, unknown>>) {
      if (typeof it?.kind !== 'string' || !HOME_KINDS.has(it.kind)) continue;
      const { x, y, rot } = it as { x: unknown; y: unknown; rot: unknown };
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(rot) || (rot as number) < 0 || (rot as number) > 3) continue;
      items.push({ kind: it.kind, x: x as number, y: y as number, rot: rot as number });
    }
    const name = typeof o.name === 'string' ? o.name.replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 30) || 'Home' : 'Home';
    return { typeId: typeof o.typeId === 'string' ? o.typeId.slice(0, 20) : 'studio', name, plan, items };
  }

  publishHome(id: number, home: unknown): void {
    const c = this.conns.get(id);
    const h = this.cleanHome(home);
    if (!c?.account || !h) return;
    c.account.home = h;
    this.dirty = true;
  }

  visit(id: number, address: unknown): void {
    const c = this.conns.get(id);
    if (!c) return;
    const a = typeof address === 'string' ? this.byAddress.get(address.trim()) : undefined;
    if (!a) return void this.send(id, { type: 'visitErr', error: 'No home at that address' });
    this.send(id, { type: 'homeInfo', address: a.address, owner: a.name, home: a.home, own: a === c.account });
  }

  directory(id: number): void {
    const homes = [...this.accounts.values()].map((a) => ({ address: a.address, owner: a.name, homeName: a.home.name, rooms: a.home.plan.rooms.length, visitors: this.members(`home:${a.address}`).length, online: [...this.conns.values()].some((c) => c.account === a) }));
    homes.sort((a, b) => Number(b.online) - Number(a.online) || b.visitors - a.visitors);
    this.send(id, { type: 'dir', homes: homes.slice(0, 30) });
  }

  // ---------------------------------------------------------------- watch-party TV
  tvMessage(id: number, m: Record<string, unknown>): void {
    const c = this.conns.get(id);
    if (!c || !c.place.startsWith('home:')) return;
    const t = this.tv.get(c.place) ?? { ch: typeof m.ch === 'string' ? m.ch.slice(0, 40) : '', watchers: new Set<number>() };
    if (typeof m.ch === 'string') t.ch = m.ch.slice(0, 40);
    if (m.watching === true) t.watchers.add(id);
    if (m.watching === false) t.watchers.delete(id);
    this.tv.set(c.place, t);
    this.pushTv(c.place);
  }

  private pushTv(place: string): void {
    const t = this.tv.get(place);
    if (!t) return;
    for (const c of this.members(place)) this.send(c.id, { type: 'tv', place, ch: t.ch, watchers: t.watchers.size });
    if (t.watchers.size === 0) this.tv.delete(place);
  }

  // ---------------------------------------------------------------- texting
  text(id: number, m: Record<string, unknown>): void {
    const c = this.conns.get(id);
    if (!c?.account) return;
    const body = typeof m.body === 'string' ? m.body.trim().slice(0, 300) : '';
    const to = typeof m.to === 'string' ? m.to.trim() : '';
    if (!body) return;
    if (to === BOT_PHONE) {
      const msg: Sms = { from: c.account.phone, to, body, t: this.now() };
      this.deliver(c.account, msg);
      this.deliver(c.account, { from: BOT_PHONE, to: c.account.phone, body: this.botReply(body), t: this.now() });
      return;
    }
    const target = this.byPhone.get(to);
    if (!target) return void this.send(id, { type: 'smsErr', to, error: 'That number is not in service' });
    const msg: Sms = { from: c.account.phone, to: target.phone, body, t: this.now() };
    this.deliver(c.account, msg);
    if (target !== c.account) this.deliver(target, msg);
  }

  private deliver(a: Account, msg: Sms): void {
    a.inbox.push(msg);
    if (a.inbox.length > MAX_INBOX) a.inbox.shift();
    this.dirty = true;
    for (const c of this.conns.values()) if (c.account === a) this.send(c.id, { type: 'sms', msg });
  }

  /** "Race Control" answers any text so a lone player can try the phone. */
  protected botReply(body: string): string {
    const b = body.toLowerCase();
    if (b.includes('help')) return 'Race Control: text me anything. Your own number is in Settings. Visit friends with their address in Maps.';
    if (b.includes('odds') || b.includes('bet')) return 'Race Control: open the Bets app on your phone for live odds on every channel.';
    return 'Race Control: message received. Tune the BROADCAST channel on a 4K TV for the best view of the action.';
  }
}
