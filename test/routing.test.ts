import { describe, expect, test } from "bun:test";
import { agentHostHeader, harness, register } from "./helpers.ts";

const event = (type: string, data: object = {}) => ({ version: 1, type, session_id: "s1", ...data });

describe("real Go HTTP / WebSocket gateway", () => {
  test("agent route is private; host identity comes from enrollment and browser Origin is required", async () => {
    const h = await harness("https://pi.example");
    try {
      expect((await fetch(`${h.base}/agent/ws`, { headers: { [agentHostHeader]: "laptop" } })).status).toBe(404);
      expect((await h.agentHTTP("/ws")).status).toBe(404);
      expect((await h.agentHTTP("/agent/ws?unexpected=1")).status).toBe(400);
      expect((await h.agentHTTP("/agent/ws")).status).toBe(401);
      expect((await fetch(`${h.base}/ws`)).status).toBe(403);
      expect((await fetch(`${h.base}/ws`, { headers: { Origin: "https://evil" } })).status).toBe(403);
      expect((await fetch(`${h.base}/ws`, { headers: { Origin: "https://pi.example" } })).status).toBe(426);
      const browser = await h.browser();
      register(await h.agent());
      expect((await browser.take("session.added")).session.host_id).toBe(h.hostID("laptop"));
    } finally { h.stop(); }
  });

  test("register/status/name/unregister updates HTML and all browsers", async () => {
    const h = await harness();
    try {
      const a = await h.agent(); const b = await h.browser(); const observer = await h.browser();
      register(a, { name: '<img src=x onerror="alert(1)">' });
      const added = await b.take("session.added");
      await observer.take("session.added");
      const id = added.session.registration_id;
      expect((await h.sessions()).filter(s => s.host_id === h.hostID("laptop"))).toHaveLength(1);
      const list = await (await fetch(`${h.base}/ui/sessions`)).text();
      expect(list).toContain("&lt;img"); expect(list).not.toContain("<img");
      const detail = await (await fetch(`${h.base}/ui/sessions/${id}`)).text();
      expect(detail).toContain(`data-registration-id="${id}"`);
      expect(detail).not.toContain("<img");
      for (const html of [list, detail]) {
        expect(html).toContain("laptop");
        expect(html).toContain("PID 123");
        expect(html).not.toContain(h.hostID("laptop")!);
      }
      expect(await (await fetch(`${h.base}/?session=${id}`)).text()).toContain('id="compose"');
      a.send(event("session.status", { status: "working" }));
      expect((await b.take("session.status")).status).toBe("working");
      expect((await h.sessions()).find(s => s.registration_id === id)?.status).toBe("working");
      a.send(event("session.updated", { name: null }));
      expect((await b.take("session.updated")).session.name).toBeNull();
      register(a);
      expect((await b.take("session.updated")).reset).toBe(true);
      expect(await h.sessions()).toHaveLength(1);
      expect((await h.sessions())[0]?.registration_id).toBe(id);
      a.send(event("session.unregister", { reason: "quit" }));
      expect((await b.take("session.removed")).registration_id).toBe(id);
      expect(await h.sessions()).toHaveLength(0);
      expect((await fetch(`${h.base}/ui/sessions/${id}`)).status).toBe(404);
    } finally { h.stop(); }
  });

  test("routes exact message.send to intended live process despite identical Pi IDs", async () => {
    const h = await harness();
    try {
      const a1 = await h.agent(); const a2 = await h.agent(); const a3 = await h.agent("gpu01"); const b = await h.browser();
      register(a1); const r1 = (await b.take("session.added")).session.registration_id;
      register(a2, { pid: 456 }); const r2 = (await b.take("session.added")).session.registration_id;
      register(a3, { host_id: "laptop", host_name: "laptop" });
      const third = (await b.take("session.added")).session;
      expect(third.host_id).toBe(h.hostID("gpu01"));
      expect(third.host_name).toBe("gpu01");
      const r3 = third.registration_id;
      expect(new Set([r1, r2, r3]).size).toBe(3);
      expect((await h.sessions()).filter(s => s.host_id === h.hostID("laptop"))).toHaveLength(2);
      b.send({ version: 1, type: "message.send", registration_id: r2, session_id: "s1", text: "  hello\n", delivery: "followUp", request_id: "request1" });
      expect(await a2.take("message.send")).toEqual({ version: 1, type: "message.send", session_id: "s1", text: "  hello\n", delivery: "followUp" });
      expect(a1.events).toHaveLength(0); expect(a3.events).toHaveLength(0);
      for (const delivery of ["steer", "followUp"]) {
        b.send({ version: 1, type: "message.send", registration_id: r2, session_id: "s1", text: "chosen mode", delivery });
        expect(await a2.take("message.send")).toEqual({ version: 1, type: "message.send", session_id: "s1", text: "chosen mode", delivery });
      }
      b.send({ version: 1, type: "message.send", registration_id: r2, session_id: "s1", text: "bad mode", delivery: "abort" });
      expect((await b.take("gateway.error")).code).toBe("invalid_message");
      expect(a2.events).toHaveLength(0);
      a2.send(event("message.delta", { delta: "look " }));
      expect(await b.take("message.delta")).toEqual(event("message.delta", { delta: "look ", registration_id: r2, sequence: 1 }));
      a2.send(event("message.completed", { role: "assistant", content: "Final content" }));
      expect((await b.take("message.completed")).content).toBe("Final content");
      a2.send(event("activity.started", { activity: { kind: "tool", tool_call_id: "c1", tool: "bash", args: { command: "bun test" } } }));
      expect((await b.take("activity.started")).activity.args.command).toBe("bun test");
      a2.send(event("activity.completed", { activity: { kind: "tool", tool_call_id: "c1", tool: "bash", is_error: false } }));
      expect((await b.take("activity.completed")).activity.is_error).toBe(false);
      a2.send(event("error", { code: "injection_failed", message: "Could not inject." }));
      expect((await b.take("error")).code).toBe("injection_failed");
      b.send({ version: 1, type: "message.send", registration_id: r1, session_id: "wrong", text: "bad", delivery: "steer" });
      expect((await b.take("gateway.error")).code).toBe("wrong_session");
      b.send({ version: 1, type: "message.send", registration_id: "gone", session_id: "s1", text: "bad", delivery: "followUp", request_id: "request2" });
      expect(await b.take("gateway.error")).toMatchObject({ code: "unknown_session", request_id: "request2" });
      b.send("{"); expect((await b.take("gateway.error")).code).toBe("invalid_json");
      // Invalid browser messages do not disconnect Pi or poison routing.
      b.send({ version: 1, type: "message.send", registration_id: r3, session_id: "s1", text: "still works", delivery: "followUp" });
      expect((await a3.take("message.send")).text).toBe("still works");
    } finally { h.stop(); }
  });

  test("disconnect removes only that connection; reconnect/register restores without replay", async () => {
    const h = await harness();
    try {
      const a = await h.agent(); const other = await h.agent(); const b = await h.browser();
      register(a); const oldId = (await b.take("session.added")).session.registration_id;
      register(other, { pid: 456 }); const otherId = (await b.take("session.added")).session.registration_id;
      a.socket.close(); await a.closed;
      expect((await b.take("session.removed")).registration_id).toBe(oldId);
      expect((await h.sessions()).some(s => s.registration_id === otherId)).toBe(true);
      b.send({ version: 1, type: "message.send", registration_id: oldId, session_id: "s1", text: "gone", delivery: "followUp" });
      expect((await b.take("gateway.error")).code).toBe("unknown_session");
      const reconnected = await h.agent(); register(reconnected);
      const newId = (await b.take("session.added")).session.registration_id;
      expect(newId).not.toBe(oldId);
      expect(await h.sessions()).toHaveLength(2);
      const observer = await h.browser();
      expect(observer.events.some(event => event.type.startsWith("message."))).toBe(false);
      observer.socket.close(); await observer.closed;
    } finally { h.stop(); }
  });

  test("wrong ownership and malformed agent messages are rejected", async () => {
    const h = await harness();
    try {
      const b = await h.browser();
      const a = await h.agent(); register(a);
      const id = (await b.take("session.added")).session.registration_id;
      const intruder = await h.agent();
      intruder.send(event("session.status", { status: "working" })); await intruder.closed;
      expect((await h.sessions()).find(s => s.registration_id === id)?.status).toBeNull();
      a.send("{"); await a.closed; await b.take("session.removed");
      expect(await h.sessions()).toHaveLength(0);
      for (const payload of [event("unknown"), event("session.status", { version: 2, status: "idle" }), event("session.status", { session_id: "wrong", status: "idle" })]) {
        const client = await h.agent(); register(client); await b.take("session.added");
        client.send(payload); await client.closed; await b.take("session.removed");
      }
      expect(await h.sessions()).toHaveLength(0);
    } finally { h.stop(); }
  });

  test("binary frames are rejected and oversized agent frames clean up sessions", async () => {
    const h = await harness();
    try {
      const b = await h.browser(); const a = await h.agent();
      b.socket.send(Buffer.from("{}"));
      expect((await b.take("gateway.error")).code).toBe("invalid_message");
      register(a); await b.take("session.added");
      a.socket.send(Buffer.from("{}")); await a.closed; await b.take("session.removed");
      const replacement = await h.agent(); register(replacement); await b.take("session.added");
      replacement.send("x".repeat(1024 * 1024 + 1));
      await replacement.closed; await b.take("session.removed");
      expect(await h.sessions()).toHaveLength(0);
      expect((await fetch(h.base)).status).toBe(200);
    } finally { h.stop(); }
  });

  test("static whitelist, server rendered pages, response headers", async () => {
    const h = await harness();
    try {
      const response = await fetch(h.base);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-security-policy")).toContain("https://cdn.jsdelivr.net");
      expect(await response.text()).toContain("https://cdn.jsdelivr.net/npm/htmx.org@2.0.11/dist/htmx.min.js");
      const js = await fetch(`${h.base}/public/app.js`);
      expect(js.status).toBe(200); expect(js.headers.get("content-type")).toContain("javascript");
      expect((await fetch(`${h.base}/public/htmx.min.js`)).status).toBe(404);
      const favicon = await fetch(`${h.base}/favicon.svg`);
      expect(favicon.status).toBe(200);
      expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
      expect(await favicon.text()).toContain("<svg");
      expect((await fetch(`${h.base}/public/auth.ts`)).status).toBe(404);
      expect((await fetch(`${h.base}/api/credentials`)).status).toBe(404);
      expect((await fetch(h.base, { method: "POST" })).status).toBe(405);
    } finally { h.stop(); }
  });
});
