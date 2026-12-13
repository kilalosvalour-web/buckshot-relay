// Buckshot online relay: one Durable Object per room code, two WebSockets (host + guest).
// It only forwards messages between the two players. It never looks inside them.
import { DurableObject } from "cloudflare:workers";

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // keep-alive: the client sends "ping", Cloudflare answers "pong" without waking the room
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  peers() {
    return this.ctx.getWebSockets().filter((s) => {
      const t = this.ctx.getTags(s);
      return t.includes("host") || t.includes("guest");
    });
  }
  has(role) {
    return this.peers().some((s) => this.ctx.getTags(s).includes(role));
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const role = new URL(request.url).searchParams.get("role") === "host" ? "host" : "guest";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    let err = null;
    if (role === "host" && this.has("host")) err = "taken";
    else if (role === "guest" && !this.has("host")) err = "notfound";
    else if (role === "guest" && this.has("guest")) err = "full";

    if (err) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.send(JSON.stringify({ t: "err", code: err }));
      server.close(1000, err);
      return new Response(null, { status: 101, webSocket: client });
    }

    this.ctx.acceptWebSocket(server, [role]);
    server.send(JSON.stringify({ t: "hello", role }));
    if (role === "guest") {
      // tell both players that the room is complete
      for (const s of this.peers()) s.send(JSON.stringify({ t: "peer_joined" }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    for (const s of this.peers()) {
      if (s !== ws) {
        try { s.send(message); } catch (e) {}
      }
    }
  }

  webSocketClose(ws) {
    if (!this.ctx.getTags(ws).some((t) => t === "host" || t === "guest")) return;
    for (const s of this.peers()) {
      if (s !== ws) {
        try { s.send(JSON.stringify({ t: "peer_left" })); } catch (e) {}
      }
    }
  }
  webSocketError(ws) { this.webSocketClose(ws); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/room\/([A-Za-z]{6})$/);
    if (!m) return new Response("Buckshot relay is running.", { status: 200 });
    // secret word: only game copies that know it may open a room
    if (env.GAME_KEY && url.searchParams.get("k") !== env.GAME_KEY) {
      return new Response("Forbidden", { status: 403 });
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1].toUpperCase()));
    return stub.fetch(request);
  },
};
