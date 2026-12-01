import { mat4Multiply, mat4RotationZ, mat4Translation } from '../engine/mat4';
import type { GpuMesh } from '../engine/renderer';
import type { Game } from '../game/game';
import { WatchUi, type TvViewModel } from '../ui/watchUi';
import type { ChannelView, WorldClient } from '../net/worldClient';
import type { Racer } from '../game/race';
import { buildCrewMember } from '../world/pitCrew';
import { FOODS, furnitureDef, tvTier } from './catalog';
import { blockedAt } from './layout';
import { onFloor } from './plan';
import { tickBnb } from './bnb';
import { LIVE_BLOCKERS, LIVE_BOUNDS, LIVE_POIS, LIVE_SPAWN, PLAYER_COLOR, POI_REACH, buildFurniture, buildHomeShell, buildLiveExtras, homeSpawn, liveFloor, liveFrame, liveMatrix, liveToWorld, tvPose, type Poi } from './scenes';
import { Wallet } from './save';
import { VendorShift, ITEMS } from './vendor';
import { Walker } from './walker';
import { contactName, type TakeoutOrder } from '../ui/phone';
import { MIN_STAKE } from './odds';

export type WatchState = 'off' | 'menu' | 'live' | 'home';

const EYE = 1.6;
const TV_REACH = 2.4;

/**
 * Watch mode: a bot-only race programme you can watch live from the stands or at home on a TV, bet on, and earn money around.
 * Owns the wallet, the walker, the two scenes and the Watch UI; the Game lends it the renderer and the circuit drawing.
 */
export class WatchMode {
  state: WatchState = 'off';
  readonly wallet: Wallet;
  readonly ui: WatchUi;
  /** The race channel the player is attending (Live) or has on the TV. */
  channelId = '';
  tvChannelId = ''; // '' = follow the live channel; 'bc' = auto-director broadcast
  bettingChannelId = '';
  readonly world: WorldClient;
  private shownFor = '';
  readonly walker = new Walker();
  vendor: VendorShift | null = null;
  tvOn = false;
  private focusIndex = -1; // -1: director's choice
  private viewIndex = 0;
  private voice = false;
  private keys = new Set<string>();
  private meshes: { liveExtras: GpuMesh; person: GpuMesh } | null = null;
  private bnbTimer = 0;
  private takeout: Array<TakeoutOrder & { food: string; mood: number }> = [];
  private homeMeshes: { key: string; shell: GpuMesh; ceiling: GpuMesh } | null = null;
  private furnitureMesh: { key: string; mesh: GpuMesh } | null = null;
  private camCue = { s: -1000 };
  private lastLine = -1;
  private saveTimer = 0;
  /** Prompt text shown for the nearest interaction. */
  prompt = '';
  private savedEnv: { fog: [number, number, number]; sky: [number, number, number]; ground: [number, number, number]; density: number } | null = null;
  onExit: () => void = () => {};

  constructor(private readonly game: Game) {
    this.world = game.world;
    this.wallet = new Wallet();
    this.ui = new WatchUi();
    const ui = this.ui;
    ui.wallet = this.wallet;
    this.world.onBetOk = () => this.wallet.save();
    this.world.onBetErr = (stake, err) => {
      this.wallet.add(stake);
      ui.toast(err);
    };
    this.world.onSettled = (r) => {
      if (r.credit > 0) this.wallet.add(r.credit);
      for (const b of r.bets) {
        if (b.result === 'won') this.wallet.data.stats.betWon += b.payout - b.stake;
        else if (b.result === 'lost') this.wallet.data.stats.betLost += b.stake;
      }
      this.wallet.save();
      const won = r.bets.reduce((n, b) => n + (b.result === 'won' ? b.payout : 0), 0);
      ui.toast(r.winner === '' ? 'Race cancelled: stakes refunded' : won > 0 ? `Bet won! +$${won}` : `${r.winner} won. Bet lost.`);
    };
    const ph = ui.phone;
    const applyIdentity = () => {
      ph.setIdentity(this.world.phone, this.world.address, this.world.you.name);
      ph.setInbox(this.world.inbox);
    };
    this.world.onWelcome = applyIdentity;
    applyIdentity();
    this.world.onSms = (m) => {
      ph.addSms(m);
      if (m.from !== this.world.phone && !(ph.isOpen && ph.current === 'thread')) ui.toast(`New message from ${contactName(m.from)}: ${m.body.slice(0, 40)}`, 3500);
    };
    this.world.onSmsErr = (e) => ph.showSmsError(e);
    ph.onSend = (to, body) => this.world.sendText(to, body);
    ph.onOrder = (id) => this.orderTakeout(id);
    ui.onBack = () => this.exit();
    ui.onChannelPick = (id) => {
      this.channelId = id;
      this.bettingChannelId = id;
    };
    ui.betting.onChannel = (id) => (this.bettingChannelId = id);
    ui.phoneBetting.onChannel = (id) => (this.bettingChannelId = id);
    ui.onLive = () => this.enter('live');
    ui.onHome = () => this.enter('home');
    ui.onBuyFood = (id) => this.buyFood(id);
    ui.onVendorItem = (i) => this.vendor?.add(i);
    ui.onVendorServe = () => this.serve();
    ui.onVendorClear = () => this.vendor?.clearTray();
    ui.onVendorClose = () => this.endShift();
    ui.onEditorChange = () => {
      this.furnitureMesh = null;
    };
    ui.onEditorClose = () => this.closeEditor();
    ui.onPhoneClose = () => ui.showPhone(false);
    ui.onCloseModal = () => this.closeModals();
    ui.betting.onBet = (id, stake) => this.bet(id, stake);
    ui.phoneBetting.onBet = (id, stake) => this.bet(id, stake);
    window.addEventListener('keydown', (e) => this.keydown(e));
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  get active(): boolean {
    return this.state !== 'off';
  }

  // ------------------------------------------------------------------ lifecycle
  open(): void {
    this.state = 'menu';
    this.ui.showMenu(this.wallet);
    void this.world.connect().then(() => this.ui.showMenu(this.wallet));
  }

  exit(): void {
    this.restoreEnv();
    this.closeModals();
    this.ui.hideAll();
    this.state = 'off';
    this.tvOn = false;
    this.vendor = null;
    this.world.setSubs(new Set());
    this.game.extraScale = 1;
    this.onExit();
  }

  // ------------------------------------------------------------------ channels
  /** Race channel ids the TV can show: every channel, plus the auto-director on a 4K TV. */
  tvChannelList(): string[] {
    const ids = this.world.list().map((v) => v.meta.id);
    if (this.wallet.tvTier >= 2) ids.push('bc');
    return ids;
  }

  viewOf(id: string): ChannelView | null {
    if (id === 'bc') return this.world.bc ? (this.world.channels.get(this.world.bc.ch) ?? null) : null;
    return this.world.channels.get(id) ?? null;
  }

  /** The race being attended in person (Live) or the default for betting. */
  attended(): ChannelView | null {
    return this.world.channels.get(this.channelId) ?? null;
  }

  private defaultChannel(): string {
    const list = this.world.list();
    return (this.world.bc && this.world.channels.has(this.world.bc.ch) ? this.world.bc.ch : list[0]?.meta.id) ?? '';
  }

  /** Make the game draw this channel's mirrored race (circuit meshes, cars) and return the race. */
  private sync(view: ChannelView): void {
    const g = this.game;
    const race = view.ensureMirror((id) => g.ensureCircuit(id).track);
    const key = `${view.meta.id}:${view.meta.rn}`;
    if (g.race !== race || this.shownFor !== key) {
      g.race = race;
      g.loadCircuit(view.meta.circuit);
      this.shownFor = key;
      this.camCue.s = -1000;
      this.lastLine = -1;
    }
    g.alpha = view.alpha(performance.now());
  }

  enter(mode: 'live' | 'home'): void {
    if (!this.world.live) this.world.useLocal();
    if (!this.world.channels.has(this.channelId)) this.channelId = this.defaultChannel();
    this.bettingChannelId = this.channelId;
    this.state = mode;
    this.tvOn = false;
    this.vendor = null;
    this.keys.clear();
    this.ui.hideAll();
    this.ui.showHud(mode === 'live' ? 'LIVE · in the stands' : `HOME · ${this.wallet.here.name}`, this.helpText(mode));
    this.ui.root.classList.remove('hidden');
    if (mode === 'live') {
      this.restoreEnv();
      this.walker.x = LIVE_SPAWN.x;
      this.walker.y = LIVE_SPAWN.y;
      this.walker.yaw = LIVE_SPAWN.yaw;
      this.walker.z = liveFloor(this.walker.x, this.walker.y);
    } else {
      const sp = homeSpawn(this.wallet.plan);
      this.walker.x = sp.x;
      this.walker.y = sp.y;
      this.walker.yaw = sp.yaw;
      this.walker.z = 0;
      this.setIndoorEnv();
    }
  }

  private helpText(mode: 'live' | 'home'): string {
    return mode === 'live'
      ? 'W/S walk · A/D strafe · ←/→ turn · Shift run · E interact · B bet · P phone · Esc menu'
      : 'W/S walk · A/D strafe · ←/→ turn · E use TV / editor · P phone · Tab home editor · Esc menu';
  }

  private setIndoorEnv(): void {
    const e = this.game.renderer.env;
    if (!this.savedEnv) this.savedEnv = { fog: [...e.fogColor], sky: [...e.skyAmbient], ground: [...e.groundAmbient], density: e.fogDensity };
    e.fogColor = [0.08, 0.09, 0.12];
    e.skyAmbient = [0.62, 0.6, 0.56];
    e.groundAmbient = [0.4, 0.37, 0.33];
    e.fogDensity = 0.004;
  }

  private restoreEnv(): void {
    if (!this.savedEnv) return;
    const e = this.game.renderer.env;
    e.fogColor = this.savedEnv.fog;
    e.skyAmbient = this.savedEnv.sky;
    e.groundAmbient = this.savedEnv.ground;
    e.fogDensity = this.savedEnv.density;
    this.savedEnv = null;
  }

  // ------------------------------------------------------------------ economy actions
  /** Place a bet on the race channel shown in the betting panel. Money is taken now and refunded if the server refuses. */
  bet(runnerId: number, stake: number): string | null {
    const v = this.viewOf(this.bettingChannelId || this.channelId);
    if (!v) return 'No race.';
    stake = Math.floor(stake);
    if (!Number.isFinite(stake) || stake < MIN_STAKE) return `Minimum bet is $${MIN_STAKE}`;
    if (stake > this.wallet.money) return 'Not enough money';
    if (!v.open) return 'Betting is closed';
    const balance = this.wallet.money;
    this.wallet.add(-stake);
    this.world.bet(v.meta.id, runnerId, stake, balance);
    return null;
  }

  /** Order takeout on the phone: you pay now, it arrives after a short delivery and then you eat it. */
  private orderTakeout(id: string): string {
    const f = FOODS.find((x) => x.id === id);
    if (!f) return '';
    if (!this.wallet.add(-f.price)) return 'Not enough money.';
    const now = Date.now();
    const wait = 12_000 + Math.floor(Math.random() * 8000);
    this.takeout.push({ name: f.name, food: f.id, mood: f.mood, placedAt: now, readyAt: now + wait });
    return `Ordered ${f.name}. Arriving in about ${Math.round(wait / 1000)} s.`;
  }

  private tickTakeout(): void {
    const now = Date.now();
    for (const o of [...this.takeout]) {
      if (o.readyAt > now) continue;
      this.takeout.splice(this.takeout.indexOf(o), 1);
      this.wallet.eat(o.mood);
      this.ui.toast(`Your ${o.name} arrived. Mood +${o.mood}.`, 3000);
    }
    if (this.ui.phoneOpen) this.ui.phone.setTakeout(FOODS, this.wallet.money, this.takeout, now);
  }

  private buyFood(id: string): string {
    const f = FOODS.find((x) => x.id === id);
    if (!f) return '';
    if (!this.wallet.add(-f.price)) return 'Not enough money.';
    this.wallet.eat(f.mood);
    return `You enjoy the ${f.name}. Mood +${f.mood}.`;
  }

  private startShift(): void {
    this.vendor = new VendorShift((Date.now() & 0xffff) + 1);
    this.ui.showVendor(true);
    this.ui.renderVendor(this.vendor);
  }

  private serve(): void {
    const v = this.vendor;
    if (!v) return;
    const pay = v.serve();
    if (pay > 0) this.ui.toast(`+$${pay}`);
    else if (v.orders.length) this.ui.toast('Wrong order!');
  }

  private endShift(): void {
    const v = this.vendor;
    if (v) {
      if (v.earned > 0) this.wallet.add(v.earned);
      this.wallet.data.stats.vendorEarned += v.earned;
      this.wallet.data.stats.shifts++;
      this.wallet.save();
      this.ui.toast(`Shift paid: $${v.earned}`);
    }
    this.vendor = null;
    this.ui.showVendor(false);
  }

  // ------------------------------------------------------------------ input
  private closeModals(): void {
    if (this.vendor && !this.vendor.done) this.endShift(); // quitting a shift early still pays what was earned
    this.ui.showBetting(false);
    this.ui.showFood(false, this.wallet);
    this.ui.showVendor(false);
    this.ui.showPhone(false);
    if (this.ui.editorOpen) this.ui.showEditor(false, this.wallet);
    this.ui.showTv(false);
    this.tvOn = false;
  }

  private closeEditor(): void {
    this.ui.showEditor(false, this.wallet);
    this.furnitureMesh = null;
    // After building or switching property the player may be standing inside a new wall or off the floor.
    const plan = this.wallet.plan;
    if (this.state === 'home' && (!onFloor(plan, this.walker.x, this.walker.y) || blockedAt(plan, this.wallet.items, this.walker.x, this.walker.y, 0.28))) {
      const sp = homeSpawn(plan);
      this.walker.x = sp.x;
      this.walker.y = sp.y;
      this.walker.yaw = sp.yaw;
    }
  }

  private keydown(e: KeyboardEvent): void {
    if (!this.active) return;
    const t = e.target as HTMLElement | null;
    if (t && t.tagName === 'INPUT') return;
    if (this.state === 'menu') {
      if (e.code === 'Escape') this.exit();
      return;
    }
    e.stopPropagation();
    this.keys.add(e.code);
    if (e.repeat) return;
    const ui = this.ui;
    if (ui.editorOpen) {
      if (ui.editorKey(e.code)) e.preventDefault();
      return;
    }
    if (ui.phoneOpen) {
      if (e.code === 'Escape' || e.code === 'KeyP') {
        if (this.tvOn) ui.showPhone(false);
        else this.closeModals();
      }
      return;
    }
    if (this.tvOn) return this.tvKey(e);
    if (ui.vendorOpen) return this.vendorKey(e);
    if (ui.bettingOpen || ui.foodOpen) {
      if (e.code === 'Escape' || e.code === 'KeyE' || e.code === 'KeyB') this.closeModals();
      return;
    }
    switch (e.code) {
      case 'Escape':
        this.restoreEnv();
        this.state = 'menu';
        this.ui.showMenu(this.wallet);
        break;
      case 'KeyE':
        this.interact();
        break;
      case 'KeyB':
        if (this.state === 'live') ui.showBetting(true);
        break;
      case 'KeyP':
        ui.showPhone(true);
        break;
      case 'Tab':
        e.preventDefault();
        if (this.state === 'home') ui.showEditor(true, this.wallet);
        break;
    }
  }

  private vendorKey(e: KeyboardEvent): void {
    const v = this.vendor;
    if (!v) return;
    if (e.code === 'Escape') return this.closeModals();
    const n = Number(e.code.replace('Digit', ''));
    if (n >= 1 && n <= ITEMS.length) v.add(ITEMS[n - 1]);
    else if (e.code === 'Enter') this.serve();
    else if (e.code === 'Backspace') v.clearTray();
  }

  private tvKey(e: KeyboardEvent): void {
    const tier = tvTier(this.wallet.tvTier);
    const chans = this.tvChannelList();
    const at = Math.max(0, chans.indexOf(this.tvChannelId));
    const setChannel = (i: number) => {
      this.tvChannelId = chans[(i + chans.length) % chans.length];
      this.focusIndex = -1;
      this.ui.flickChannel();
    };
    switch (e.code) {
      case 'Escape':
        this.ui.showTv(false);
        this.tvOn = false;
        break;
      case 'KeyP':
        this.ui.showPhone(true);
        break;
      case 'ArrowUp':
        setChannel(at + 1);
        break;
      case 'ArrowDown':
        setChannel(at - 1);
        break;
      case 'KeyC':
        this.viewIndex = (this.viewIndex + 1) % tier.channels.length;
        this.ui.flickChannel();
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const v = this.viewOf(this.tvChannelId);
        if (!v?.mirror) break;
        const st = v.mirror.standings();
        const cur = this.focusIndex < 0 ? Math.max(0, st.indexOf(v.director.current ?? st[0])) : this.focusIndex;
        this.focusIndex = (cur + (e.code === 'ArrowRight' ? 1 : st.length - 1)) % st.length;
        break;
      }
      case 'KeyV':
        this.voice = !this.voice;
        break;
      default: {
        const d = Number(e.code.replace('Digit', ''));
        if (d >= 1 && d <= chans.length) setChannel(d - 1);
      }
    }
  }

  // ------------------------------------------------------------------ interaction
  private nearestPoi(): Poi | null {
    let best: Poi | null = null;
    let bd = POI_REACH;
    for (const p of LIVE_POIS) {
      const d = Math.hypot(p.x - this.walker.x, p.y - this.walker.y);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  private nearestTv() {
    for (const it of this.wallet.items) {
      const def = furnitureDef(it.kind);
      if (def?.tv === undefined) continue;
      const p = tvPose(it);
      const dx = this.walker.x - p.x;
      const dy = this.walker.y - p.y;
      const d = Math.hypot(dx, dy);
      // In front of the screen (the side it faces).
      if (d < TV_REACH && dx * p.faceX + dy * p.faceY > -0.3) return it;
    }
    return null;
  }

  private interact(): void {
    if (this.state === 'live') {
      const p = this.nearestPoi();
      if (!p) return;
      if (p.kind === 'bet') this.ui.showBetting(true);
      else if (p.kind === 'food') this.ui.showFood(true, this.wallet);
      else this.startShift();
    } else if (this.state === 'home') {
      if (this.nearestTv()) {
        this.tvOn = true;
        this.viewIndex = Math.min(this.viewIndex, tvTier(this.wallet.tvTier).channels.length - 1);
        this.focusIndex = -1;
        const chans = this.tvChannelList();
        if (!chans.includes(this.tvChannelId)) this.tvChannelId = chans.includes('bc') ? 'bc' : this.channelId;
        this.ui.showTv(true);
        this.ui.flickChannel();
      } else this.ui.toast(this.wallet.tvTier < 0 ? 'You need a TV: buy one in the home editor (Tab).' : 'Walk up to the TV and press E.');
    }
  }

  // ------------------------------------------------------------------ per frame
  update(dt: number): void {
    const ui = this.ui;
    this.world.tick(dt);
    if (!this.world.channels.has(this.channelId)) this.channelId = this.defaultChannel();
    if (!this.world.channels.has(this.bettingChannelId)) this.bettingChannelId = this.channelId;
    const subs = new Set<string>();
    if (this.channelId) subs.add(this.channelId);
    if (ui.bettingOpen || ui.phoneOpen) subs.add(this.bettingChannelId);
    if (this.tvOn) subs.add(this.tvChannelId || this.channelId);
    this.world.setSubs(subs);
    if (this.state === 'menu') {
      ui.refreshMenu(this.wallet, this.world, this.channelId);
      return;
    }
    this.tickTakeout();
    this.bnbTimer += dt;
    if (this.bnbTimer > 1) {
      this.bnbTimer = 0;
      const got = tickBnb(this.wallet);
      if (got > 0) ui.toast(`Earth B&B: a guest paid $${Math.floor(got).toLocaleString('en-US')}. Collect it in the editor (Tab → Properties).`);
    }
    this.saveTimer += dt;
    if (this.saveTimer > 5) {
      this.saveTimer = 0;
      this.wallet.save();
    }
    if (this.vendor) {
      this.vendor.tick(dt);
      ui.renderVendor(this.vendor);
    }
    const blockedUi = ui.modalOpen;
    const k = this.keys;
    const inp = {
      forward: blockedUi ? 0 : (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0),
      strafe: blockedUi ? 0 : (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0),
      turn: blockedUi ? 0 : (k.has('ArrowRight') ? 1 : 0) - (k.has('ArrowLeft') ? 1 : 0),
      run: k.has('ShiftLeft') || k.has('ShiftRight'),
    };
    // Arrow up/down walk, so they only walk when no TV is open (guarded by blockedUi).
    if (this.state === 'live') {
      this.walker.step(dt, inp, (x, y) => this.liveBlocked(x, y));
      const target = liveFloor(this.walker.x, this.walker.y);
      this.walker.z += (target - this.walker.z) * Math.min(1, dt * 12);
      const p = this.nearestPoi();
      this.prompt = p ? `E · ${p.label}` : this.walker.y > 20 ? 'Walk to a stall (E)  ·  B opens the betting list' : '';
    } else {
      const plan = this.wallet.plan;
      const items = this.wallet.items;
      this.walker.step(dt, inp, (x, y) => blockedAt(plan, items, x, y, 0.28));
      const tv = this.nearestTv();
      this.prompt = tv ? `E · watch TV (${tvTier(this.wallet.tvTier).name})` : '';
    }
    ui.setPrompt(blockedUi ? '' : this.prompt);
    const here = this.attended();
    if (here) ui.updateHud(this.wallet, here);
    const bv = this.viewOf(this.bettingChannelId);
    if (ui.bettingOpen) ui.betting.update(bv, this.wallet, this.world.list(), this.bettingChannelId);
    if (ui.phoneOpen) ui.phoneBetting.update(bv, this.wallet, this.world.list(), this.bettingChannelId);
    if (ui.editorOpen) {
      const bal = document.getElementById('w-ed-balance');
      if (bal) bal.textContent = `Balance $${Math.floor(this.wallet.money).toLocaleString('en-US')}  ·  ${this.wallet.here.name}`;
    }
  }

  private liveBlocked(x: number, y: number): boolean {
    if (x < LIVE_BOUNDS.x0 || x > LIVE_BOUNDS.x1 || y < LIVE_BOUNDS.y0 || y > LIVE_BOUNDS.y1) return true;
    for (const b of LIVE_BLOCKERS) if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1) return true;
    return false;
  }

  // ------------------------------------------------------------------ rendering
  private ensureMeshes(): { liveExtras: GpuMesh; person: GpuMesh } {
    if (!this.meshes) {
      const r = this.game.renderer;
      this.meshes = { liveExtras: r.createMesh(buildLiveExtras()), person: r.createMesh(buildCrewMember(PLAYER_COLOR)) };
    }
    return this.meshes;
  }

  render(dt: number): void {
    const g = this.game;
    g.extraScale = this.tvOn ? tvTier(this.wallet.tvTier).scale : 1;
    if (this.state === 'live' || this.state === 'menu') this.renderLive(dt);
    else if (this.tvOn) this.renderBroadcast(dt);
    else this.renderHome();
  }

  private renderLive(dt: number): void {
    const g = this.game;
    const r = g.renderer;
    const view = this.attended();
    if (view) {
      this.sync(view);
      if (view.mirror) view.director.update(view.mirror, dt);
    }
    const f = liveFrame(g.track);
    const m = this.ensureMeshes();
    const yaw = this.walker.yaw + f.heading;
    const here = liveToWorld(f, this.walker.x, this.walker.y);
    const ez = f.baseZ + this.walker.z;
    let eye: [number, number, number];
    let target: [number, number, number];
    if (this.state === 'menu') {
      const a = Date.now() / 6000;
      const c = liveToWorld(f, Math.sin(a) * 18, 14);
      eye = [c.x, c.y, f.baseZ + 6];
      const t = view?.mirror?.standings()[0];
      target = t ? [t.curr.x, t.curr.y, t.curr.z + 1] : [f.ox, f.oy, f.baseZ];
    } else {
      // Third person: behind and above the character; the track side (-y local) is where the action is.
      const back = 3.2;
      eye = [here.x - Math.cos(yaw) * back, here.y - Math.sin(yaw) * back, ez + 2.2];
      target = [here.x + Math.cos(yaw) * 4, here.y + Math.sin(yaw) * 4, ez + 1.3];
    }
    g.beginView(eye, target, 62, 0.3);
    g.drawWorld(eye);
    const L = liveMatrix(f);
    r.draw(m.liveExtras, L, { doubleSided: true });
    if (this.state === 'live') {
      const bob = this.walker.moving ? Math.abs(Math.sin(this.walker.stride * 2.4)) * 0.05 : 0;
      r.draw(m.person, mat4Multiply(mat4Translation(here.x, here.y, ez + bob), mat4RotationZ(yaw)), { spec: 0.1 });
    }
  }

  private roomMeshes(): { shell: GpuMesh; ceiling: GpuMesh; furniture: GpuMesh } {
    const r = this.game.renderer;
    const plan = this.wallet.plan;
    const planKey = this.wallet.here.pid + JSON.stringify(plan);
    if (!this.homeMeshes || this.homeMeshes.key !== planKey) {
      const hm = buildHomeShell(plan);
      this.homeMeshes = { key: planKey, shell: r.createMesh(hm.shell), ceiling: r.createMesh(hm.ceiling) };
      this.furnitureMesh = null;
    }
    const tvIsOn = this.tvOn;
    const key = JSON.stringify(this.wallet.items) + tvIsOn;
    if (!this.furnitureMesh || this.furnitureMesh.key !== key) {
      this.furnitureMesh = { key, mesh: r.createMesh(buildFurniture(this.wallet.items, tvIsOn)) };
    }
    return { shell: this.homeMeshes.shell, ceiling: this.homeMeshes.ceiling, furniture: this.furnitureMesh.mesh };
  }

  private renderHome(): void {
    const g = this.game;
    const r = g.renderer;
    const plan = this.wallet.plan;
    const W = plan.plotW;
    const D = plan.plotD;
    const m = this.roomMeshes();
    let eye: [number, number, number];
    let target: [number, number, number];
    let fov = 72;
    const editing = this.ui.editorOpen;
    if (editing) {
      eye = [W / 2, D / 2 - 0.01, Math.max(W, D) * 0.9];
      target = [W / 2, D / 2, 0];
      fov = 55;
    } else {
      const bob = this.walker.moving ? Math.sin(this.walker.stride * 2.4) * 0.03 : 0;
      eye = [this.walker.x, this.walker.y, EYE + bob];
      target = [this.walker.x + Math.cos(this.walker.yaw), this.walker.y + Math.sin(this.walker.yaw), EYE + bob - 0.35];
    }
    g.beginView(eye, target, fov, 0.1);
    const id = mat4Translation(0, 0, 0);
    r.draw(m.shell, id, { doubleSided: true });
    r.draw(m.furniture, id, { doubleSided: true, spec: 0.1 });
    if (!editing) r.draw(m.ceiling, id, { doubleSided: true });
  }

  private pickFocus(view: ChannelView): Racer {
    const st = view.mirror!.standings();
    if (this.focusIndex >= 0 && this.focusIndex < st.length) return st[this.focusIndex];
    return view.director.current ?? st[0];
  }

  private renderBroadcast(dt: number): void {
    const g = this.game;
    const tier = tvTier(this.wallet.tvTier);
    const isBc = this.tvChannelId === 'bc';
    const view = this.viewOf(this.tvChannelId || this.channelId);
    if (!view) {
      g.beginView([0, 0, 5], [0, 10, 5], 50, 0.3);
      return;
    }
    this.sync(view);
    const race = view.mirror!;
    const track = race.track;
    view.director.update(race, dt);
    // The auto-director channel is told which camera and car are best; other channels use the viewer's camera choice.
    let camKind: string = tier.channels[Math.min(this.viewIndex, tier.channels.length - 1)].camera;
    let focus = this.pickFocus(view);
    if (isBc && this.world.bc) {
      camKind = this.world.bc.cam;
      focus = race.racers[this.world.bc.focus] ?? focus;
    } else if (camKind === 'pit') {
      const pitting = race.standings().find((q) => q.plan.pitPhase !== 'none' && !q.retired);
      if (pitting && this.focusIndex < 0) focus = pitting;
    }
    const c = focus.curr;
    const len = track.length;
    let eye: [number, number, number];
    let target: [number, number, number] = [c.x, c.y, c.z + 0.6];
    let fov = 45;
    let near = 0.3;
    switch (camKind) {
      case 'onboard':
        eye = [c.x + Math.cos(c.heading) * 0.2, c.y + Math.sin(c.heading) * 0.2, c.z + 1.05];
        target = [c.x + Math.cos(c.heading) * 30, c.y + Math.sin(c.heading) * 30, c.z + 0.9];
        fov = 80;
        near = 0.1;
        break;
      case 'heli': {
        eye = [c.x - Math.cos(c.heading) * 40, c.y - Math.sin(c.heading) * 40, c.z + 55];
        fov = 50;
        break;
      }
      case 'pit': {
        const p = track.pointAt(track.pit.startS + track.pit.length * 0.5, track.pit.outer + 4);
        eye = [p.x, p.y, p.height + 4];
        fov = 40;
        break;
      }
      case 'telemetry':
        eye = [c.x - Math.cos(c.heading) * 7, c.y - Math.sin(c.heading) * 7, c.z + 2.6];
        break;
      default: {
        // Trackside broadcast camera: fixed ahead of the car, panning with it; hops ahead once the car has passed.
        const ahead = (this.camCue.s - focus.s + len * 2) % len;
        if (this.camCue.s < 0 || ahead > 140 || ahead < 6) this.camCue.s = (focus.s + 75) % len;
        const p = track.pointAt(this.camCue.s, -(track.wallOffset - 3));
        eye = [p.x, p.y, p.height + 2.6];
        fov = 38 - Math.min(14, ((140 - Math.max(0, ahead)) / 140) * 6);
      }
    }
    g.beginView(eye, target, fov, near);
    g.drawWorld(eye);
    const lines = view.linesFor(tier.tier);
    const line = lines[lines.length - 1] ?? null;
    if (line && line.id !== this.lastLine) {
      this.lastLine = line.id;
      if (this.voice) this.speak(line.text, line.who);
    }
    const chans = this.tvChannelList();
    const vm: TvViewModel = {
      channelLabel: `CH ${Math.max(0, chans.indexOf(this.tvChannelId)) + 1}/${chans.length}  ${isBc ? 'BROADCAST · auto director' : view.meta.title}`,
      viewName: tier.channels.find((c) => c.camera === camKind)?.name ?? camKind.toUpperCase(),
      kind: camKind as TvViewModel['kind'],
      graphics: tier.graphics,
      crt: tier.crt,
      tierName: tier.name,
      focus,
      race,
      circuit: track.def.name,
      line,
      voice: this.voice,
    };
    this.ui.renderTv(vm, dt);
  }

  private speak(text: string, who: string): void {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return;
      const u = new SpeechSynthesisUtterance(text);
      u.pitch = who.startsWith('Maya') ? 1.3 : who.startsWith('Theo') ? 0.8 : 1;
      u.rate = 1.1;
      synth.cancel();
      synth.speak(u);
    } catch {
      /* speech is optional */
    }
  }

  /** Debug/test hook. */
  debug() {
    const v = this.attended();
    return {
      state: this.state,
      money: this.wallet.money,
      tvOn: this.tvOn,
      channel: this.tvChannelId,
      attended: this.channelId,
      phase: v?.ph,
      raceNo: v?.meta.rn,
      world: this.world.status,
      channels: this.world.list().map((c) => c.meta.id),
      walker: { x: this.walker.x, y: this.walker.y, yaw: this.walker.yaw },
      propertyId: this.wallet.data.here,
      props: this.wallet.data.props.length,
      rooms: this.wallet.plan.rooms.length,
      items: this.wallet.items.length,
      tvTier: this.wallet.tvTier,
      prompt: this.prompt,
    };
  }
}

