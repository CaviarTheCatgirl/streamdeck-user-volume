import streamDeck, {
    action,
    type DialAction,
    type DialDownEvent,
    type DialRotateEvent,
    type DialUpEvent,
    type DidReceiveSettingsEvent,
    type KeyAction,
    type KeyDownEvent,
    type KeyUpEvent,
    type PropertyInspectorDidAppearEvent,
    type SendToPluginEvent,
    SingletonAction,
    type TouchTapEvent,
    type WillAppearEvent,
    type WillDisappearEvent
} from "@elgato/streamdeck";

import { bridge, BridgeError, type Context, type ViewEvent, type ViewState, type VolumeResult } from "../bridge";
import { loadingImage, offlineImage, pickUserImage } from "../fallback";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue; };

// ── settings ────────────────────────────────────────────────────────────────

type PressAction = "mute" | "reset" | "none";

export type Person = { id: string; name?: string; avatar?: string; username?: string; };

export type Settings = {
    /** The first person (kept for older settings and older Vencord plugins). */
    userId?: string;
    /** Everyone on this button, in priority order (1.2.0). Discord shows whoever is in your call. */
    userIds?: string[];
    /** Names / avatars for the settings page (written by it, not used here). */
    people?: Person[];
    /** cached for the offline image */
    userName?: string;
    context?: Context;
    showName?: boolean;

    // key
    tapAction?: PressAction;
    doubleTapAction?: PressAction;
    /** %/s when a hold starts */
    rampStart?: number;
    /** %/s after rampAccel seconds */
    rampTop?: number;
    rampAccel?: number;
    holdDelay?: number;
    doubleTapWindow?: number;
    keyDetent?: boolean;

    // dial
    dialStep?: number;
    dialAccel?: "off" | "low" | "normal" | "high";
    dialPressedStep?: number;
    dialPress?: PressAction;
    dialLongPress?: PressAction;
    touchTap?: PressAction;
    touchHold?: PressAction;
    dialDetent?: boolean;
};

const DEFAULTS: Required<Omit<Settings, "userId" | "userIds" | "people" | "userName">> = {
    context: "default",
    showName: false,
    tapAction: "mute",
    doubleTapAction: "reset",
    rampStart: 5,
    rampTop: 40,
    rampAccel: 2.5,
    holdDelay: 300,
    doubleTapWindow: 300,
    keyDetent: true,
    dialStep: 1,
    dialAccel: "normal",
    dialPressedStep: 10,
    dialPress: "mute",
    dialLongPress: "reset",
    touchTap: "mute",
    touchHold: "reset",
    dialDetent: true
};

const num = (v: unknown, lo: number, hi: number, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? v as T : d);
const PRESS = ["mute", "reset", "none"] as const;
const ID_RE = /^\d{15,22}$/;
const MAX_PEOPLE = 8;

function idsOf(s: Settings): string[] {
    const raw = Array.isArray(s.userIds) && s.userIds.length ? s.userIds : [s.userId];
    return [...new Set(raw.filter((v): v is string => typeof v === "string" && ID_RE.test(v)))].slice(0, MAX_PEOPLE);
}

function resolve(s: Settings) {
    const userIds = idsOf(s);
    return {
        userIds,
        userId: userIds[0] ?? null,
        userName: typeof s.userName === "string" ? s.userName : undefined,
        context: pick(s.context, ["default", "stream"] as const, DEFAULTS.context),
        showName: typeof s.showName === "boolean" ? s.showName : DEFAULTS.showName,
        tapAction: pick(s.tapAction, PRESS, DEFAULTS.tapAction),
        doubleTapAction: pick(s.doubleTapAction, PRESS, DEFAULTS.doubleTapAction),
        rampStart: num(s.rampStart, 1, 200, DEFAULTS.rampStart),
        rampTop: num(s.rampTop, 1, 400, DEFAULTS.rampTop),
        rampAccel: num(s.rampAccel, 0, 10, DEFAULTS.rampAccel),
        holdDelay: num(s.holdDelay, 120, 1000, DEFAULTS.holdDelay),
        doubleTapWindow: num(s.doubleTapWindow, 120, 800, DEFAULTS.doubleTapWindow),
        keyDetent: typeof s.keyDetent === "boolean" ? s.keyDetent : DEFAULTS.keyDetent,
        dialStep: num(s.dialStep, 0.5, 20, DEFAULTS.dialStep),
        dialAccel: pick(s.dialAccel, ["off", "low", "normal", "high"] as const, DEFAULTS.dialAccel),
        dialPressedStep: num(s.dialPressedStep, 1, 50, DEFAULTS.dialPressedStep),
        dialPress: pick(s.dialPress, PRESS, DEFAULTS.dialPress),
        dialLongPress: pick(s.dialLongPress, PRESS, DEFAULTS.dialLongPress),
        touchTap: pick(s.touchTap, PRESS, DEFAULTS.touchTap),
        touchHold: pick(s.touchHold, PRESS, DEFAULTS.touchHold),
        dialDetent: typeof s.dialDetent === "boolean" ? s.dialDetent : DEFAULTS.dialDetent
    };
}
type Resolved = ReturnType<typeof resolve>;

// ── tuning ──────────────────────────────────────────────────────────────────

/** The 100 % "detent": holds and dials stop there briefly. */
const DETENT = 100;
const RAMP_TICK_MS = 30;
const RAMP_DETENT_PAUSE_MS = 500;
const DIAL_DETENT_LOCK_MS = 350;
const DIAL_LONG_PRESS_MS = 600;
const DIAL_RATE_WINDOW_MS = 300;
const DIAL_MAX_MULT = 10;
const ACCEL_K = { off: 0, low: 0.5, normal: 1, high: 2 } as const;
const MIN_DRAW_MS = 40;
/** Remembered pictures (see `last`), most recent kept. */
const LAST_MAX = 200;

// ── per-instance state ──────────────────────────────────────────────────────

interface Ramp {
    dir: 1 | -1;
    t0: number;
    last: number;
    pauseUntil: number;
    timer: NodeJS.Timeout;
}

interface Inst {
    id: string;
    action: KeyAction<Settings> | DialAction<Settings>;
    dial: boolean;
    raw: Settings;
    s: Resolved;

    state: ViewState | null;
    image: string | null;
    drawn: string | null;
    drawTimer: NodeJS.Timeout | null;
    lastDraw: number;

    // adjust queue: one request in flight, deltas pile up meanwhile
    pending: number;
    inflight: boolean;
    detent: boolean;

    // key gestures
    phase: "idle" | "first" | "wait" | "second";
    holdTimer: NodeJS.Timeout | null;
    tapTimer: NodeJS.Timeout | null;
    holdFired: boolean;
    ramp: Ramp | null;

    // dial
    ticks: { t: number; n: number; }[];
    lastDir: number;
    detentLockUntil: number;
    detentDir: number;
    longTimer: NodeJS.Timeout | null;
    longFired: boolean;
    rotatedWhilePressed: boolean;
}

@action({ UUID: "com.caviarthecatgirl.user-volume.volume" })
export class UserVolumeAction extends SingletonAction<Settings> {
    private insts = new Map<string, Inst>();
    /**
     * The last picture of every action, kept when it disappears (page / profile switch).
     * Coming back, Stream Deck creates the action anew: without this it drew "Loading…" until
     * Discord sent the picture again a moment later — the short flash on every return.
     * Now the remembered picture is drawn at once; Discord's fresh one replaces it if different.
     * Only reused for the same user, context, look and controller (`lastKey`).
     */
    private last = new Map<string, { key: string; image: string; state: ViewState | null; }>();

    constructor() {
        super();
        bridge.on("view", (ev: ViewEvent) => {
            const inst = this.insts.get(ev.id);
            if (!inst) return;
            inst.state = ev.state;
            if (ev.image) inst.image = ev.image;
            // Remember the name for the offline image (the first person's; with several people the
            // shown one changes with your call, and that shouldn't rewrite the settings each time).
            if (ev.state?.known && ev.state.name && ev.state.userId === inst.s.userId && ev.state.name !== inst.s.userName) {
                inst.raw = { ...inst.raw, userName: ev.state.name };
                inst.s = resolve(inst.raw);
                inst.action.setSettings(inst.raw).catch(() => { });
            }
            this.draw(inst);
        });
        bridge.on("status", () => {
            for (const inst of this.insts.values()) {
                if (bridge.status === "offline") this.stopGestures(inst);
                this.draw(inst);
            }
        });
    }

    // ── lifecycle ───────────────────────────────────────────────────────────

    override onWillAppear(ev: WillAppearEvent<Settings>): void {
        const raw = ev.payload.settings ?? {};
        const inst: Inst = {
            id: ev.action.id,
            action: ev.action as KeyAction<Settings> | DialAction<Settings>,
            dial: ev.action.isDial(),
            raw,
            s: resolve(raw),
            state: null,
            image: null,
            drawn: null,
            drawTimer: null,
            lastDraw: 0,
            pending: 0,
            inflight: false,
            detent: false,
            phase: "idle",
            holdTimer: null,
            tapTimer: null,
            holdFired: false,
            ramp: null,
            ticks: [],
            lastDir: 0,
            detentLockUntil: 0,
            detentDir: 0,
            longTimer: null,
            longFired: false,
            rotatedWhilePressed: false
        };
        this.insts.set(inst.id, inst);
        const prev = this.last.get(inst.id);
        if (prev && prev.key === this.lastKey(inst)) {
            inst.image = prev.image;
            inst.state = prev.state;
        }
        // Drawn right away (not on the next timer tick): the key shows its picture as early as
        // possible after Stream Deck put it on screen.
        this.applySettings(inst, true);
    }

    private lastKey(inst: Inst): string {
        return `${inst.s.userIds.join(",")}|${inst.s.context}|${inst.s.showName}|${inst.dial ? "dial" : "key"}`;
    }

    private remember(inst: Inst): void {
        if (!inst.image || !inst.s.userId) return;
        this.last.delete(inst.id); // re-insert = most recent
        this.last.set(inst.id, { key: this.lastKey(inst), image: inst.image, state: inst.state });
        while (this.last.size > LAST_MAX) this.last.delete(this.last.keys().next().value!);
    }

    override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        this.stopGestures(inst);
        if (inst.drawTimer) clearTimeout(inst.drawTimer);
        this.remember(inst);
        bridge.removeView(inst.id);
        this.insts.delete(inst.id);
    }

    override onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        const before = inst.s.userIds.join(",");
        inst.raw = ev.payload.settings ?? {};
        inst.s = resolve(inst.raw);
        const userChanged = inst.s.userIds.join(",") !== before;
        if (userChanged) {
            inst.state = null;
            inst.image = null;
        }
        this.applySettings(inst);
    }

    private applySettings(inst: Inst, now = false): void {
        const s = inst.s;
        if (s.userId) {
            bridge.setView({ id: inst.id, userId: s.userId, userIds: s.userIds, context: s.context, kind: inst.dial ? "strip" : "key", look: { showName: s.showName } });
        } else {
            bridge.removeView(inst.id);
        }
        if (inst.dial) {
            const label = (a: PressAction) => (a === "mute" ? "Mute" : a === "reset" ? "100 %" : "–");
            (inst.action as DialAction<Settings>).setTriggerDescription({
                rotate: "Volume (faster = bigger steps)",
                push: `${label(s.dialPress)} · hold: ${label(s.dialLongPress)}`,
                touch: `${label(s.touchTap)} · hold: ${label(s.touchHold)}`,
                longTouch: label(s.touchHold)
            }).catch(() => { });
        }
        this.draw(inst, now);
    }

    // ── drawing ─────────────────────────────────────────────────────────────

    private imageFor(inst: Inst): string {
        if (!inst.s.userId) return pickUserImage(inst.dial);
        if (bridge.status !== "online") return offlineImage(inst.state?.name ?? inst.s.userName, inst.dial);
        return inst.image ?? loadingImage(inst.s.userName, inst.dial);
    }

    /** Coalesced: at most one image per MIN_DRAW_MS, always the newest. `now`: draw at once
     *  (the first picture after the action appeared). */
    private draw(inst: Inst, now = false): void {
        const paint = () => {
            inst.drawTimer = null;
            if (!this.insts.has(inst.id)) return;
            const img = this.imageFor(inst);
            if (img === inst.drawn) return;
            inst.drawn = img;
            inst.lastDraw = Date.now();
            const p = inst.action.isKey()
                ? inst.action.setImage(img)
                : (inst.action as DialAction<Settings>).setFeedback({ canvas: img });
            p.catch(e => streamDeck.logger.warn(`Drawing failed: ${e?.message ?? e}`));
        };
        if (now) {
            if (inst.drawTimer) clearTimeout(inst.drawTimer);
            paint();
            return;
        }
        if (inst.drawTimer) return;
        const wait = Math.max(0, inst.lastDraw + MIN_DRAW_MS - Date.now());
        inst.drawTimer = setTimeout(paint, wait);
    }

    // ── commands ────────────────────────────────────────────────────────────

    /** The person the button shows right now (several people: whoever Discord picked). */
    private target(inst: Inst): string | null {
        const shown = inst.state?.userId;
        return shown && inst.s.userIds.includes(shown) ? shown : inst.s.userId;
    }

    private usable(inst: Inst): boolean {
        if (!inst.s.userId || bridge.status !== "online") {
            inst.action.showAlert().catch(() => { });
            return false;
        }
        return true;
    }

    private fail(inst: Inst, e: unknown): void {
        streamDeck.logger.warn(`Command failed: ${(e as Error)?.message ?? e}`);
        inst.action.showAlert().catch(() => { });
        if (e instanceof BridgeError && e.offline) bridge.reconnectNow();
    }

    private async press(inst: Inst, what: PressAction): Promise<void> {
        if (what === "none" || !this.usable(inst)) return;
        const { userIds, context } = inst.s;
        const userId = this.target(inst)!;
        try {
            if (what === "mute") await bridge.mute(userId, context, "toggle", userIds);
            else await bridge.set(userId, context, 100, userIds);
        } catch (e) {
            this.fail(inst, e);
        }
    }

    private queueAdjust(inst: Inst, delta: number, detent: boolean): void {
        if (!inst.s.userId) return;
        inst.pending += delta;
        inst.detent = detent;
        void this.flush(inst);
    }

    private async flush(inst: Inst): Promise<void> {
        if (inst.inflight || Math.abs(inst.pending) < 0.01 || !inst.s.userId) return;
        const delta = inst.pending;
        inst.pending = 0;
        inst.inflight = true;
        let r: VolumeResult | null = null;
        try {
            r = await bridge.adjust(this.target(inst)!, inst.s.context, delta, inst.detent ? DETENT : undefined, inst.s.userIds);
        } catch (e) {
            inst.pending = 0;
            this.stopRamp(inst);
            this.fail(inst, e);
        } finally {
            inst.inflight = false;
        }
        if (r) {
            if (r.hitDetent) {
                inst.pending = 0;
                this.onDetent(inst, Math.sign(delta));
            } else if (r.atLimit && inst.ramp) {
                this.stopRamp(inst);
            }
        }
        if (Math.abs(inst.pending) >= 0.01) void this.flush(inst);
    }

    private onDetent(inst: Inst, dir: number): void {
        const now = Date.now();
        if (inst.ramp) {
            // Rest at 100 %, then start gently again.
            inst.ramp.pauseUntil = now + RAMP_DETENT_PAUSE_MS;
            inst.ramp.t0 = inst.ramp.pauseUntil;
            inst.ramp.last = inst.ramp.pauseUntil;
        } else {
            inst.detentLockUntil = now + DIAL_DETENT_LOCK_MS;
            inst.detentDir = dir;
        }
    }

    // ── key: tap / double tap / hold / double-tap-and-hold ───────────────────

    override onKeyDown(ev: KeyDownEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst || !this.usable(inst)) return;
        if (inst.tapTimer) {
            clearTimeout(inst.tapTimer);
            inst.tapTimer = null;
        }
        if (inst.holdTimer) clearTimeout(inst.holdTimer);
        inst.holdFired = false;

        const second = inst.phase === "wait";
        inst.phase = second ? "second" : "first";
        inst.holdTimer = setTimeout(() => {
            inst.holdTimer = null;
            inst.holdFired = true;
            this.startRamp(inst, second ? -1 : 1);
        }, inst.s.holdDelay);
    }

    override onKeyUp(ev: KeyUpEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        if (inst.holdTimer) {
            clearTimeout(inst.holdTimer);
            inst.holdTimer = null;
        }
        if (inst.holdFired || inst.ramp) {
            this.stopRamp(inst);
            inst.holdFired = false;
            inst.phase = "idle";
            return;
        }
        if (inst.phase === "first") {
            inst.phase = "wait";
            inst.tapTimer = setTimeout(() => {
                inst.tapTimer = null;
                inst.phase = "idle";
                void this.press(inst, inst.s.tapAction);
            }, inst.s.doubleTapWindow);
        } else if (inst.phase === "second") {
            inst.phase = "idle";
            void this.press(inst, inst.s.doubleTapAction);
        } else {
            inst.phase = "idle";
        }
    }

    private startRamp(inst: Inst, dir: 1 | -1): void {
        this.stopRamp(inst);
        const now = Date.now();
        inst.ramp = { dir, t0: now, last: now, pauseUntil: 0, timer: setInterval(() => this.rampTick(inst), RAMP_TICK_MS) };
    }

    private rampTick(inst: Inst): void {
        const r = inst.ramp;
        if (!r) return;
        const now = Date.now();
        if (now < r.pauseUntil) {
            r.last = now;
            return;
        }
        const { rampStart, rampAccel } = inst.s;
        const top = Math.max(rampStart, inst.s.rampTop);
        const x = rampAccel > 0 ? Math.min(1, Math.max(0, (now - r.t0) / (rampAccel * 1000))) : 1;
        const ease = x * x * (3 - 2 * x); // smoothstep: soft start, soft arrival at top speed
        const speed = rampStart + (top - rampStart) * ease;
        const dt = Math.min(200, now - r.last);
        r.last = now;
        if (dt <= 0) return;
        this.queueAdjust(inst, r.dir * speed * dt / 1000, inst.s.keyDetent);
    }

    private stopRamp(inst: Inst): void {
        if (!inst.ramp) return;
        clearInterval(inst.ramp.timer);
        inst.ramp = null;
    }

    private stopGestures(inst: Inst): void {
        this.stopRamp(inst);
        for (const t of [inst.holdTimer, inst.tapTimer, inst.longTimer]) if (t) clearTimeout(t);
        inst.holdTimer = inst.tapTimer = inst.longTimer = null;
        inst.phase = "idle";
        inst.holdFired = false;
        inst.pending = 0;
    }

    // ── dial ────────────────────────────────────────────────────────────────

    override onDialRotate(ev: DialRotateEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst || !inst.s.userId || bridge.status !== "online") return;
        const { ticks, pressed } = ev.payload;
        if (!ticks) return;
        const now = Date.now();
        const dir = Math.sign(ticks);

        let delta: number;
        if (pressed) {
            // Pressed + turn: coarse jumps, no acceleration, no long-press.
            inst.rotatedWhilePressed = true;
            if (inst.longTimer) {
                clearTimeout(inst.longTimer);
                inst.longTimer = null;
            }
            delta = ticks * inst.s.dialPressedStep;
        } else {
            // Speed = ticks per second over the last 300 ms, same direction only.
            if (dir !== inst.lastDir) inst.ticks = [];
            inst.lastDir = dir;
            inst.ticks.push({ t: now, n: Math.abs(ticks) });
            inst.ticks = inst.ticks.filter(x => now - x.t <= DIAL_RATE_WINDOW_MS);
            const count = inst.ticks.reduce((a, x) => a + x.n, 0);
            const rate = count / (DIAL_RATE_WINDOW_MS / 1000);
            const k = ACCEL_K[inst.s.dialAccel];
            const mult = Math.min(DIAL_MAX_MULT, 1 + k * Math.pow(rate / 10, 1.5));
            delta = ticks * inst.s.dialStep * mult;
        }

        if (now < inst.detentLockUntil && dir === inst.detentDir) return;
        this.queueAdjust(inst, delta, inst.s.dialDetent && !pressed);
    }

    override onDialDown(ev: DialDownEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        inst.rotatedWhilePressed = false;
        inst.longFired = false;
        if (inst.longTimer) clearTimeout(inst.longTimer);
        inst.longTimer = setTimeout(() => {
            inst.longTimer = null;
            inst.longFired = true;
            void this.press(inst, inst.s.dialLongPress);
        }, DIAL_LONG_PRESS_MS);
    }

    override onDialUp(ev: DialUpEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        if (inst.longTimer) {
            clearTimeout(inst.longTimer);
            inst.longTimer = null;
        }
        if (!inst.longFired && !inst.rotatedWhilePressed) void this.press(inst, inst.s.dialPress);
        inst.longFired = false;
        inst.rotatedWhilePressed = false;
    }

    override onTouchTap(ev: TouchTapEvent<Settings>): void {
        const inst = this.insts.get(ev.action.id);
        if (!inst) return;
        void this.press(inst, ev.payload.hold ? inst.s.touchHold : inst.s.touchTap);
    }

    // ── property inspector ──────────────────────────────────────────────────

    override onPropertyInspectorDidAppear(ev: PropertyInspectorDidAppearEvent<Settings>): void {
        void this.sendStatus(ev.action.id);
    }

    /** `active`: who this button shows right now (the settings page marks them "Now"). */
    private async sendStatus(actionId?: string): Promise<void> {
        const inst = actionId ? this.insts.get(actionId) : undefined;
        await streamDeck.ui.sendToPropertyInspector({
            type: "status",
            status: bridge.status,
            port: bridge.port,
            info: (bridge.info ?? null) as JsonValue,
            active: inst ? this.target(inst) : null
        });
    }

    override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, Settings>): Promise<void> {
        const msg = (ev.payload ?? {}) as { type?: string; id?: string; ids?: unknown; port?: number; };
        const reply = (p: Record<string, JsonValue>) => streamDeck.ui.sendToPropertyInspector(p);
        try {
            switch (msg.type) {
                case "status":
                    return await this.sendStatus(ev.action.id);
                case "suggestions": {
                    const data = await bridge.request("GET", "/suggestions");
                    return await reply({ type: "suggestions", ok: true, data });
                }
                case "lookup": {
                    const id = String(msg.id ?? "");
                    const data = await bridge.request("GET", `/user?id=${encodeURIComponent(id)}`, undefined, 8000);
                    return await reply({ type: "lookup", ok: true, data });
                }
                case "adjusted": {
                    const data = await bridge.request("GET", "/adjusted", undefined, 8000);
                    return await reply({ type: "adjusted", ok: true, data });
                }
                case "forget": {
                    const ids = Array.isArray(msg.ids) ? msg.ids.map(String).slice(0, 1000) : [];
                    const data = await bridge.request("POST", "/forget", { ids }, 8000);
                    await reply({ type: "forget", ok: true, data, ids });
                    // The lists changed: send fresh ones right away.
                    const [suggestions, adjusted] = await Promise.allSettled([
                        bridge.request("GET", "/suggestions"),
                        bridge.request("GET", "/adjusted", undefined, 8000)
                    ]);
                    if (suggestions.status === "fulfilled") await reply({ type: "suggestions", ok: true, data: suggestions.value });
                    if (adjusted.status === "fulfilled") await reply({ type: "adjusted", ok: true, data: adjusted.value });
                    return;
                }
                case "setPort": {
                    const port = Number(msg.port);
                    const g = await streamDeck.settings.getGlobalSettings<{ port?: number; }>();
                    await streamDeck.settings.setGlobalSettings({ ...g, port });
                    bridge.setPort(port);
                    return await this.sendStatus(ev.action.id);
                }
                case "reconnect":
                    bridge.reconnectNow();
                    return await this.sendStatus(ev.action.id);
            }
        } catch (e) {
            await reply({ type: msg.type ?? "error", ok: false, error: String((e as Error)?.message ?? e) });
        }
    }
}
