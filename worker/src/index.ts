import { RoomSignal, parseSid, type Env } from "./room";

export { RoomSignal };

const ROOM_ID_RE = /^[a-z0-9]{4}$/i;
const ROOM_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const TURN_CREDENTIAL_TTL_SECONDS = 3600;
const FALLBACK_ICE_SERVERS = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];
const NO_STORE = { "Cache-Control": "no-store" };

function randomRoomId(): string {
  let id = "";
  for (let i = 0; i < 4; i++) {
    id += ROOM_ID_ALPHABET[Math.floor(Math.random() * ROOM_ID_ALPHABET.length)];
  }
  return id;
}

function corsHeaders(origin: string | null): HeadersInit {
  return {
    "Access-Control-Allow-Origin": origin ?? "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body: unknown, origin: string | null, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin), ...extra },
  });
}

function text(body: string, origin: string | null, status: number): Response {
  return new Response(body, { status, headers: corsHeaders(origin) });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(origin) });
    }

    if (url.pathname === "/new-room" && request.method === "GET") {
      for (let attempt = 0; attempt < 10; attempt++) {
        const candidate = randomRoomId();
        const stub = env.ROOM.get(env.ROOM.idFromName(candidate));
        const reserved = await stub.reserve().catch(() => false);
        if (reserved) return json({ roomId: candidate }, origin);
      }
      return json({ error: "could not allocate room" }, origin, 503);
    }

    if (url.pathname === "/turn-credentials" && request.method === "GET") {
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
        return json({ iceServers: FALLBACK_ICE_SERVERS }, origin, 200, NO_STORE);
      }
      try {
        const turnRes = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
          },
        );
        if (!turnRes.ok) {
          return json({ error: "turn credential request failed" }, origin, 502);
        }
        const data = await turnRes.json();
        return json(data, origin, 200, NO_STORE);
      } catch {
        return json({ error: "turn credential request failed" }, origin, 502);
      }
    }

    const statusMatch = url.pathname.match(/^\/room-status\/([^/]+)$/);
    if (statusMatch && request.method === "GET") {
      const roomId = statusMatch[1];
      if (!ROOM_ID_RE.test(roomId)) return text("invalid room id", origin, 400);
      const stub = env.ROOM.get(env.ROOM.idFromName(roomId.toLowerCase()));
      const count = await stub.getWebSocketCount(parseSid(url.searchParams.get("sid")));
      return json({ count }, origin);
    }

    const match = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (match) {
      const roomId = match[1];
      if (!ROOM_ID_RE.test(roomId)) return text("invalid room id", origin, 400);
      const id = env.ROOM.idFromName(roomId.toLowerCase());
      const stub = env.ROOM.get(id);
      return stub.fetch(request);
    }

    return text("not found", origin, 404);
  },
} satisfies ExportedHandler<Env>;
