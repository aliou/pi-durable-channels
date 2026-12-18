import { once } from "node:events";
import type { Socket } from "node:net";
import { afterEach } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";

export type PeerOptions = { hello?: boolean; dropAfterMs?: number };
const servers = new Set<WebSocketServer>();
afterEach(async () => {
  for (const server of servers) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.clear();
});

function dropLikeSlack(socket: WsSocket, afterMs: number): void {
  const raw = (socket as unknown as { _socket: Socket })._socket;
  socket.close = () => {
    const timer = setTimeout(() => raw.destroy(), afterMs);
    raw.once("close", () => clearTimeout(timer));
  };
}

function observe(sockets: WebSocketServer, options: PeerOptions) {
  const log: string[] = [];
  const clients: WsSocket[] = [];
  sockets.on("connection", (socket) => {
    clients.push(socket);
    log.push("connected");
    if (options.dropAfterMs !== undefined)
      dropLikeSlack(socket, options.dropAfterMs);
    if (options.hello ?? true) socket.send(JSON.stringify({ type: "hello" }));
    socket.on("message", (data) => {
      log.push(`ack ${JSON.parse(String(data)).envelope_id}`);
    });
    socket.on("close", () => log.push("closed"));
  });
  return {
    log,
    send: (frame: unknown, connection = clients.length - 1) =>
      clients[connection]?.send(JSON.stringify(frame)),
    close: () => clients.at(-1)?.close(),
  };
}

export async function socketPeer(options: PeerOptions) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.add(server);
  const peer = observe(server, options);
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("No socket peer address");
  return { peer, url: `ws://127.0.0.1:${address.port}` };
}
