import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { RemoteConnection, type ConnectionState } from "../extensions/pi-remote/connection.ts";
import { closeServer, Inbox, localServer, ticketPub, testHttps, hostEndpoint } from "./helpers.ts";

test("connection handles text and binary frames, reconnects with a fresh key, and closes on stop", async () => {
  const { server, sockets } = await localServer();
  const states = new Inbox<ConnectionState>();
  const input = new Inbox<string>();
  let binaries = 0;
  const keys: string[] = [];
  server.on("connection", (_socket, request) => {
    keys.push(ticketPub(request.headers.authorization!.slice(7)));
    assert.equal(request.url, "/agent/ws");
  });
  const connection = new RemoteConnection({
    onOpen() {}, onMessage: (raw) => input.push(raw),
    onBinary: () => { binaries++; }, onState: (state) => states.push(state),
  }, { reconnectDelays: [20] });
  try {
    connection.start();
    const first = await sockets.next(); await states.next((state) => state === "connected");
    first.send("hello"); assert.equal(await input.next(), "hello");
    first.send(Buffer.from("binary")); first.send("after binary");
    assert.equal(await input.next(), "after binary"); assert.equal(binaries, 1);
    first.terminate(); await states.next((state) => state === "disconnected");
    const second = await sockets.next(); await states.next((state) => state === "connected");
    assert.notEqual(keys[0], keys[1]);
    const closed = once(second, "close", { signal: AbortSignal.timeout(3000) });
    connection.stop();
    await closed;
  } finally { connection.stop(); await closeServer(server); }
});

test("unexpected first frame and missing proof acknowledgement never enable session traffic", async () => {
  for (const first of [{ type: "auth.ok" }, { type: "auth.challenge", challenge: "A".repeat(43) }]) {
    const { server, sockets } = await localServer(false);
    const states = new Inbox<ConnectionState>();
    let callbacks = 0;
    const connection = new RemoteConnection({
      onOpen() { callbacks++; }, onMessage() { callbacks++; }, onBinary() { callbacks++; }, onState: state => states.push(state),
    }, { proofTimeoutMs: 250 });
    try {
      connection.start();
      const socket = await sockets.next();
      assert.equal(connection.send({ version: 1, type: "session.status", session_id: "id", status: "idle" }), false);
      socket.send(JSON.stringify(first));
      if (first.challenge) {
        const [proof] = await once(socket, "message");
        assert.equal(JSON.parse(proof.toString()).type, "auth.proof");
      }
      await states.next(s => s === "auth_failed");
      assert.equal(callbacks, 0);
    } finally { connection.stop(); await closeServer(server); }
  }
});

test("HTTP 401 is reported as an authentication failure", async () => {
  const server = testHttps();
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const states = new Inbox<ConnectionState>();
  hostEndpoint(`wss://127.0.0.1:${address.port}/agent/ws`);
  const connection = new RemoteConnection({
    onOpen() {}, onMessage() {}, onBinary() {}, onState: (state) => states.push(state),
  });
  try {
    connection.start(); await states.next((state) => state === "auth_failed");
  } finally { connection.stop(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
