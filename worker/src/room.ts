import { DurableObject } from "cloudflare:workers";

const DROP_THRESHOLD_MS = 2_000;
const IDLE_CLEANUP_MS = 15_000;
const FAST_SWEEP_MS = 500;
const NORMAL_SWEEP_MS = 2_000;
const STALE_CLOSE_CODE = 4000;
const REPLACED_CLOSE_CODE = 4001;
const RESERVATION_TTL_MS = 60_000;
const RESERVED_AT_KEY = "reservedAt";
const PAIR_SEQ_KEY = "pairSeq";
const PAIR_STATE_KEY = "pairState";
const SID_RE = /^[a-z0-9-]{8,64}$/i;
const PAIR_ID_RE = /^[0-9]{1,12}$/;
const PING = JSON.stringify({ type: "ping" });
const PONG = JSON.stringify({ type: "pong" });
const PROBE = JSON.stringify({ type: "probe" });

type SocketRole = "active" | "standby";

interface SocketAttachment {
  id: string;
  sid: string | null;
  role: SocketRole;
  joinedAt: number;
  lastPingMs: number;
  evicted?: boolean;
}

interface PairMember {
  socketId: string;
  sid: string | null;
  droppedAt: number | null;
}

interface PairState {
  pairId: string;
  members: PairMember[];
}

export function parseSid(raw: string | null): string | null {
  return raw && SID_RE.test(raw) ? raw : null;
}

function parsePairId(raw: string | null): string | null {
  return raw && PAIR_ID_RE.test(raw) ? raw : null;
}

export interface Env {
  ROOM: DurableObjectNamespace<RoomSignal>;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

export class RoomSignal extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  async getWebSocketCount(sid: string | null = null): Promise<number> {
    const now = Date.now();
    return this.activeSockets().filter((s) => {
      const a = this.readAttachment(s);
      return !(sid !== null && a?.sid === sid) && now - this.lastSeen(s, now) < DROP_THRESHOLD_MS;
    }).length;
  }

  async reserve(): Promise<boolean> {
    if (this.liveSockets().length > 0 || (await this.loadPairState()) !== null) return false;
    const reservedAt = await this.ctx.storage.get<number>(RESERVED_AT_KEY);
    const now = Date.now();
    if (reservedAt !== undefined && now - reservedAt < RESERVATION_TTL_MS) return false;
    await this.ctx.storage.put(RESERVED_AT_KEY, now);
    return true;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }

    const now = Date.now();
    const url = new URL(request.url);
    const sid = parseSid(url.searchParams.get("sid"));
    const resumePairId = parsePairId(url.searchParams.get("pairId"));

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    const id = crypto.randomUUID();
    this.writeAttachment(server, {
      id,
      sid,
      role: "standby",
      joinedAt: now,
      lastPingMs: now,
    });
    await this.ctx.storage.delete(RESERVED_AT_KEY);

    let state = await this.loadPairState();

    // Resume an existing WebRTC pair after a brief WebSocket drop without resetting media.
    if (resumePairId && sid && state && state.pairId === resumePairId) {
      const member = state.members.find((m) => m.sid === sid);
      if (member) {
        const old = this.socketById(member.socketId);
        if (old && old !== server) this.evictSocket(old, REPLACED_CLOSE_CODE, "replaced");
        member.socketId = id;
        member.droppedAt = null;
        this.setRole(server, "active");
        await this.savePairState(state);
        await this.reconcile(now);
        return new Response(null, { status: 101, webSocket: client });
      }
    }

    // Same-tab refresh or duplicate tab: immediately replace prior sockets with the same sid.
    if (sid) {
      for (const s of this.liveSockets()) {
        if (s === server) continue;
        const a = this.readAttachment(s);
        if (a?.sid !== sid) continue;
        this.evictSocket(s, REPLACED_CLOSE_CODE, "replaced");
        if (state) {
          state.members = state.members.filter((m) => m.socketId !== a.id);
        }
      }
      if (state) {
        state.members = state.members.filter((m) => m.sid !== sid);
        if (state.members.length < 2) {
          state = null;
          await this.savePairState(null);
        }
      }
    }

    await this.reconcile(now);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const a = this.readAttachment(ws);
    if (!a || a.evicted) return;
    this.touch(ws);

    if (typeof message === "string") {
      const ctrl = this.parseControl(message);
      if (ctrl === "ping") {
        this.safeSend(ws, PONG);
        return;
      }
      if (ctrl === "pong") return;
      if (ctrl === "leave") {
        this.evictSocket(ws, 1000, "leave");
        await this.handlePeerGone(ws, true);
        return;
      }
    }

    if (a.role !== "active") return;
    for (const socket of this.activeSockets()) {
      if (socket !== ws) this.safeSend(socket, message);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
    const a = this.readAttachment(ws);
    if (a?.evicted) return;
    await this.handlePeerGone(ws, false);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const a = this.readAttachment(ws);
    if (a?.evicted) return;
    await this.handlePeerGone(ws, false);
  }

  async alarm(): Promise<void> {
    await this.reconcile(Date.now());
  }

  private async handlePeerGone(ws: WebSocket, explicitLeave: boolean): Promise<void> {
    const now = Date.now();
    const a = this.readAttachment(ws);
    if (!a || a.role !== "active") {
      await this.scheduleNext(now);
      return;
    }

    const state = await this.loadPairState();
    if (state) {
      const member = state.members.find((m) => m.socketId === a.id);
      if (member) {
        if (explicitLeave) {
          state.members = state.members.filter((m) => m.socketId !== a.id);
          await this.savePairState(null);
          const survivor = this.activeSockets().find((s) => s !== ws);
          if (survivor && this.standbySockets().length === 0) {
            this.safeSend(survivor, JSON.stringify({ type: "peer-left" }));
          }
          await this.reconcile(now);
          return;
        }
        member.droppedAt = now;
        await this.savePairState(state);
      }
    }

    await this.reconcile(now);
  }

  private async reconcile(now: number): Promise<void> {
    let state = await this.loadPairState();

    // Drop dead standby sockets first so we only promote live waiting peers.
    for (const s of this.standbySockets()) {
      if (now - this.lastSeen(s, now) >= IDLE_CLEANUP_MS) {
        this.evictSocket(s, STALE_CLOSE_CODE, "idle");
      }
    }

    const standby = this.standbySockets();
    const hasStandby = standby.length > 0;

    if (state) {
      const threshold = hasStandby ? DROP_THRESHOLD_MS : IDLE_CLEANUP_MS;
      const kept: PairMember[] = [];
      let evictedAny = false;

      for (const m of state.members) {
        const sock = this.socketById(m.socketId);
        const age = sock ? now - this.lastSeen(sock, now) : now - (m.droppedAt ?? now);
        if (age >= threshold) {
          if (sock) this.evictSocket(sock, STALE_CLOSE_CODE, "idle");
          evictedAny = true;
        } else {
          kept.push(m);
        }
      }

      if (evictedAny) {
        state = null;
        await this.savePairState(null);
        // If no standby peer is taking over, notify the surviving active peer.
        if (!hasStandby && kept.length === 1) {
          const survivor = this.socketById(kept[0].socketId);
          if (survivor) this.safeSend(survivor, JSON.stringify({ type: "peer-left" }));
        }
      } else if (hasStandby && kept.length === 2) {
        // Both members are within the 2s grace window; probe any socket quiet >= 1s
        // so backgrounded live tabs reply before the 2s handoff triggers.
        for (const m of kept) {
          const sock = this.socketById(m.socketId);
          if (sock && now - this.lastSeen(sock, now) >= 1_000) this.safeSend(sock, PROBE);
        }
        await this.scheduleNext(now);
        return;
      }
    }

    // Also evict any unpaired active socket that has gone completely idle.
    if (!state) {
      const threshold = hasStandby ? DROP_THRESHOLD_MS : IDLE_CLEANUP_MS;
      for (const s of this.activeSockets()) {
        if (now - this.lastSeen(s, now) >= threshold) {
          this.evictSocket(s, STALE_CLOSE_CODE, "idle");
        }
      }
    }

    // Fill active slots up to 2 from standby (FIFO by joinedAt).
    const active = this.activeSockets();
    const queue = this.standbySockets();
    while (active.length < 2 && queue.length > 0) {
      const next = queue.shift()!;
      this.setRole(next, "active");
      active.push(next);
    }

    if (active.length === 2 && !state) {
      const pairId = await this.nextPairId();
      const [first, second] = active;
      const a1 = this.readAttachment(first)!;
      const a2 = this.readAttachment(second)!;
      const nextState: PairState = {
        pairId,
        members: [
          { socketId: a1.id, sid: a1.sid, droppedAt: null },
          { socketId: a2.id, sid: a2.sid, droppedAt: null },
        ],
      };
      await this.savePairState(nextState);
      this.safeSend(first, JSON.stringify({ type: "peer-joined", role: "offerer", pairId }));
      this.safeSend(second, JSON.stringify({ type: "peer-joined", role: "answerer", pairId }));
    }

    await this.scheduleNext(now);
  }

  private async scheduleNext(now: number): Promise<void> {
    const live = this.liveSockets();
    const state = await this.loadPairState();
    if (live.length === 0 && !state) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const interval = this.standbySockets().length > 0 ? FAST_SWEEP_MS : NORMAL_SWEEP_MS;
    await this.ctx.storage.setAlarm(now + interval);
  }

  private async nextPairId(): Promise<string> {
    const seq = ((await this.ctx.storage.get<number>(PAIR_SEQ_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(PAIR_SEQ_KEY, seq);
    return String(seq);
  }

  private async loadPairState(): Promise<PairState | null> {
    return (await this.ctx.storage.get<PairState>(PAIR_STATE_KEY)) ?? null;
  }

  private async savePairState(state: PairState | null): Promise<void> {
    if (state) await this.ctx.storage.put(PAIR_STATE_KEY, state);
    else await this.ctx.storage.delete(PAIR_STATE_KEY);
  }

  private evictSocket(ws: WebSocket, code: number, reason: string): void {
    const a = this.readAttachment(ws);
    try {
      if (a) this.writeAttachment(ws, { ...a, evicted: true });
      ws.close(code, reason);
    } catch {
      // Socket already closed by the runtime.
    }
  }

  private setRole(ws: WebSocket, role: SocketRole): void {
    const a = this.readAttachment(ws);
    if (a) this.writeAttachment(ws, { ...a, role });
  }

  private liveSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((s) => s.readyState === WebSocket.OPEN && !this.readAttachment(s)?.evicted);
  }

  private activeSockets(): WebSocket[] {
    return this.liveSockets()
      .filter((s) => this.readAttachment(s)?.role === "active")
      .sort((a, b) => (this.readAttachment(a)?.joinedAt ?? 0) - (this.readAttachment(b)?.joinedAt ?? 0));
  }

  private standbySockets(): WebSocket[] {
    return this.liveSockets()
      .filter((s) => this.readAttachment(s)?.role === "standby")
      .sort((a, b) => (this.readAttachment(a)?.joinedAt ?? 0) - (this.readAttachment(b)?.joinedAt ?? 0));
  }

  private socketById(id: string): WebSocket | undefined {
    return this.liveSockets().find((s) => this.readAttachment(s)?.id === id);
  }

  private lastSeen(ws: WebSocket, now: number): number {
    const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(this.readAttachment(ws)?.lastPingMs ?? now, auto);
  }

  private readAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      return ws.deserializeAttachment() as SocketAttachment | null;
    } catch {
      return null;
    }
  }

  private writeAttachment(ws: WebSocket, data: SocketAttachment): void {
    try {
      ws.serializeAttachment(data);
    } catch {
      // Socket closed.
    }
  }

  private safeSend(ws: WebSocket, data: string | ArrayBuffer): void {
    try {
      ws.send(data);
    } catch {
      // Peer vanished mid-send.
    }
  }

  private touch(ws: WebSocket): void {
    const prev = this.readAttachment(ws);
    if (!prev) return;
    this.writeAttachment(ws, { ...prev, lastPingMs: Date.now() });
  }

  private parseControl(message: string): "ping" | "pong" | "leave" | null {
    if (message.length > 48) return null;
    try {
      const t = (JSON.parse(message) as { type?: unknown })?.type;
      return t === "ping" || t === "pong" || t === "leave" ? t : null;
    } catch {
      return null;
    }
  }
}
