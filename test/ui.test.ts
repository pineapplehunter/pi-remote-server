import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { page, selectedSession } from "./fixtures/views.ts";
import { SessionHistory } from "./fixtures/history.ts";
import type { AgentMessage, Session } from "./fixtures/protocol.ts";

const session: Session = { registration_id: "r1", session_id: "s1", host_id: "laptop", cwd: "/work", name: "Chat", pid: 123, status: "idle", connected_at: 0, last_seen: 0 };
const malicious = '<img src=x onerror="window.hacked=true"><script>alert(1)</script>';
const agent = (value: object) => ({ version: 1, session_id: "s1", ...value }) as AgentMessage;

test("server-rendered metadata, history, drafts and activity are escaped", async () => {
  const attack = `\"><img src=x onerror=alert(1)>&'`;
  const bad = { ...session, name: attack, session_id: attack, cwd: attack };
  const history = new SessionHistory();
  history.record({ ...agent({ type: "message.completed", role: "user", content: attack }), session_id: attack });
  history.record({ ...agent({ type: "message.delta", delta: attack }), session_id: attack });
  history.record({ ...agent({ type: "activity.started", activity: { kind: "tool", tool_call_id: attack, tool: "read", args: { path: attack } } }), session_id: attack });
  for (const view of [await page([bad], bad, history), await selectedSession(bad, history)]) {
    const window = new JSDOM().window;
    window.document.body.innerHTML = view;
    expect(window.document.querySelector("img")).toBeNull();
    expect(window.document.querySelector("[onerror]")).toBeNull();
    window.close();
  }
});

test("vendor CDN URLs are pinned and SRI matches installed assets", async () => {
  const window = new JSDOM(await page([])).window;
  try {
    const scripts = window.document.querySelectorAll<HTMLScriptElement>('script[src^="https://cdn.jsdelivr.net/npm/"]');
    expect(scripts).toHaveLength(3);
    for (const script of scripts) {
      const match = /\/npm\/([^@]+)@([^/]+)\/(.+)$/.exec(script.src)!;
      const installed = new URL(`../node_modules/${match[1]}/`, import.meta.url);
      expect((await Bun.file(new URL("package.json", installed)).json()).version).toBe(match[2]);
      const asset = await Bun.file(new URL(match[3]!, installed)).arrayBuffer();
      expect(script.getAttribute("integrity")).toBe(`sha384-${new Bun.CryptoHasher("sha384").update(asset).digest("base64")}`);
      expect(script.crossOrigin).toBe("anonymous");
      expect(script.defer).toBe(true);
    }
  } finally { window.close(); }
});

async function browser(history = new SessionHistory(), toolPreference?: string) {
  const window = new JSDOM(await page([session], session, history), { url: "http://localhost:3000", runScripts: "outside-only" }).window;
  Object.defineProperty(window, "TextEncoder", { value: TextEncoder });
  // jsdom/Bun has no usable Window EventTarget receiver; viewport events are
  // exercised in Chromium. Delegate registration to the fixture's document.
  Object.defineProperty(window, "addEventListener", { value: window.document.addEventListener.bind(window.document) });
  if (toolPreference !== undefined) window.localStorage.setItem("pi-remote.show-tools", toolPreference);
  const style = window.document.createElement("style");
  style.textContent = await Bun.file(new URL("../public/style.css", import.meta.url)).text();
  window.document.head.append(style);
  let ws: MockSocket;
  class MockSocket extends window.EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent: Record<string, unknown>[] = [];
    holdHistory = false;
    constructor(_url: string) { super(); ws = this; }
    send(value: string) {
      const message = JSON.parse(value);
      this.sent.push(message);
      if (message.type === "session.history" && !this.holdHistory) this.receive({ type: "session.history", history: history.snapshot() });
    }
    receive(value: Record<string, unknown>, store = true) {
      const event: Record<string, unknown> = { version: 1, registration_id: "r1", session_id: "s1", ...value };
      if (store && event.registration_id === "r1") {
        if (event.type === "session.updated" && event.reset) history.resetTransient();
        const sequence = history.record(event as unknown as AgentMessage);
        if (sequence !== undefined && event.sequence === undefined) event.sequence = sequence;
      }
      this.dispatchEvent(new window.MessageEvent("message", { data: JSON.stringify(event) }));
    }
  }
  Object.defineProperty(window, "WebSocket", { value: MockSocket });
  Object.defineProperty(window, "htmx", { value: { trigger() {} } });
  for (const file of ["../node_modules/marked/lib/marked.umd.js", "../node_modules/dompurify/dist/purify.min.js", "../public/app.js"]) window.eval(await Bun.file(new URL(file, import.meta.url)).text());
  ws!.dispatchEvent(new window.Event("open"));
  ws!.receive({ type: "sessions.snapshot", sessions: [session] });
  return { window, document: window.document, ws: ws!, history };
}

test("Markdown is sanitized; streaming/final messages and parallel tools share one ordered stream", async () => {
  const { window, document, ws } = await browser();
  try {
    ws.receive({ type: "message.delta", delta: "**Partial** " });
    ws.receive({ type: "message.delta", delta: malicious });
    expect(document.querySelectorAll(".message")).toHaveLength(1);
    expect(document.querySelector(".message-body")!.textContent).toBe("**Partial** " + malicious);
    expect(document.querySelector("img")).toBeNull();
    ws.receive({ type: "activity.started", activity: { kind: "tool", tool_call_id: "c1", tool: "read", args: { path: malicious } } });
    ws.receive({ type: "activity.started", activity: { kind: "tool", tool_call_id: "c2", tool: "bash", args: { command: "bun test" } } });
    ws.receive({ type: "message.completed", role: "assistant", content: "**Final**\n\n```ts\n<img>\n```\n\n[bad](javascript:alert(1))\n" + malicious + '<div class="streaming" id="text" data-call-id="c1" hx-get="/ui/empty">raw HTML</div>' });
    expect(document.querySelectorAll(".message")).toHaveLength(1);
    expect(document.querySelector(".message-body strong")!.textContent).toBe("Final");
    expect(document.querySelector("pre code")!.textContent).toContain("<img>");
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".message-body script")).toBeNull();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(document.querySelector(".streaming")).toBeNull();
    expect([...document.getElementById("messages")!.children].map(item => item.className)).toEqual(["message assistant", "activity running", "activity running"]);
    ws.receive({ type: "activity.completed", activity: { kind: "tool", tool_call_id: "c2", tool: "bash", is_error: true } });
    ws.receive({ type: "activity.completed", activity: { kind: "tool", tool_call_id: "c1", tool: "read", is_error: false } });
    expect(document.querySelectorAll(".activity")).toHaveLength(2);
    expect(document.querySelector(".activity.failed")!.textContent).toContain("bun test");
    expect(document.querySelector(".activity.done")!.textContent).toContain(malicious);
    ws.receive({ type: "error", code: "usage_limit_reached", message: "Usage limit reached " + malicious });
    expect(document.querySelector(".notice")!.textContent).toContain("Usage limit reached");
    expect(document.querySelector(".notice img")).toBeNull();
    ws.receive({ type: "message.delta", registration_id: "different", delta: "WRONG SESSION" });
    expect(document.body.textContent).not.toContain("WRONG SESSION");
    const text = document.querySelector<HTMLTextAreaElement>("#text")!;
    text.value = "  hello\n";
    document.querySelector("#compose")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    const sent = ws.sent.find(message => message.type === "message.send")!;
    expect(sent).toMatchObject({ registration_id: "r1", session_id: "s1", text: "  hello\n" });
    ws.receive({ type: "gateway.error", message: "Gone", request_id: sent.request_id });
    expect(text.value).toBe("  hello\n");
    ws.receive({ type: "session.removed" });
    expect(document.querySelector<HTMLButtonElement>("#compose button")!.disabled).toBe(true);
  } finally { window.close(); }
});

test("history restores after selection/reconnect and snapshot watermark prevents duplicated live content", async () => {
  const history = new SessionHistory();
  history.record(agent({ type: "message.completed", role: "user", content: "**Earlier**" }));
  history.record(agent({ type: "message.delta", delta: "Draft" }));
  const { window, document, ws } = await browser(history);
  try {
    expect(document.querySelectorAll(".message")).toHaveLength(2);
    expect(document.querySelector(".message-body strong")!.textContent).toBe("Earlier");
    expect(document.querySelector(".streaming .message-body")!.textContent).toBe("Draft");
    ws.holdHistory = true;
    ws.dispatchEvent(new window.Event("close"));
    ws.dispatchEvent(new window.Event("open"));
    ws.receive({ type: "sessions.snapshot", sessions: [session] });
    // Ignore this live event during restore; the subsequent snapshot includes it.
    ws.receive({ type: "message.delta", delta: " plus" });
    ws.receive({ type: "session.history", history: history.snapshot() });
    expect(document.querySelector(".streaming .message-body")!.textContent).toBe("Draft plus");
    ws.receive({ type: "message.delta", sequence: history.snapshot().sequence, delta: " plus" }, false);
    expect(document.querySelector(".streaming .message-body")!.textContent).toBe("Draft plus");
    ws.receive({ type: "message.completed", role: "assistant", content: "**Authoritative**" });
    expect(document.querySelectorAll(".message")).toHaveLength(2);
    expect(document.querySelector(".message:last-child .message-body strong")!.textContent).toBe("Authoritative");
    // An HTMX detail swap initializes the server-rendered draft and requests a fresh snapshot.
    document.getElementById("detail")!.innerHTML = await selectedSession(session, history);
    ws.holdHistory = false;
    document.dispatchEvent(new window.CustomEvent("htmx:afterSwap", { detail: { target: document.getElementById("detail") } }));
    expect(document.querySelectorAll(".message")).toHaveLength(2);
    expect(document.querySelector(".message:last-child .message-body strong")!.textContent).toBe("Authoritative");
  } finally { window.close(); }
});

test("tool visibility applies to buffered/live calls and survives view swaps and preference reload", async () => {
  const history = new SessionHistory();
  history.record(agent({ type: "message.completed", role: "user", content: "Keep conversation visible" }));
  history.record(agent({ type: "activity.started", activity: { kind: "tool", tool_call_id: "old", tool: "read", args: {} } }));
  const { window, document, ws } = await browser(history, "false");
  try {
    const toggle = () => document.getElementById("toggle-tools")!;
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(window.getComputedStyle(document.querySelector(".activity")!).display).toBe("none");
    ws.receive({ type: "activity.completed", activity: { kind: "tool", tool_call_id: "old", tool: "read", is_error: false } });
    ws.receive({ type: "activity.started", activity: { kind: "tool", tool_call_id: "new", tool: "bash", args: {} } });
    ws.receive({ type: "error", code: "usage_limit_reached", message: "Keep notices visible" });
    expect(document.querySelectorAll(".activity")).toHaveLength(2);
    expect(document.querySelector(".activity.done")).not.toBeNull();
    expect(window.getComputedStyle(document.querySelector(".notice")!).display).not.toBe("none");
    expect(window.getComputedStyle(document.querySelector(".message")!).display).not.toBe("none");
    toggle().dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(window.getComputedStyle(document.querySelector(".activity")!).display).not.toBe("none");
    toggle().dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(window.localStorage.getItem("pi-remote.show-tools")).toBe("false");
    document.getElementById("detail")!.innerHTML = await selectedSession(session, history);
    document.dispatchEvent(new window.CustomEvent("htmx:afterSwap", { detail: { target: document.getElementById("detail") } }));
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(window.getComputedStyle(document.querySelector(".activity")!).display).toBe("none");
    expect(history.snapshot().items.filter(item => item.kind === "activity")).toHaveLength(2);
  } finally { window.close(); }
});

test("composer grows/shrinks and Ctrl+Enter sends literal text without repeat/IME/Enter sends", async () => {
  const { window, document, ws } = await browser();
  try {
    const text = document.querySelector<HTMLTextAreaElement>("#text")!;
    const send = document.querySelector<HTMLButtonElement>(".send-button")!;
    Object.defineProperty(text, "scrollHeight", { get: () => text.value.split("\n").length * 24 + 16 });
    const input = (value: string) => { text.value = value; text.dispatchEvent(new window.Event("input", { bubbles: true })); };
    const key = (options: KeyboardEventInit = {}) => {
      const event = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
      text.dispatchEvent(event); return event;
    };
    const messages = () => ws.sent.filter(message => message.type === "message.send");
    expect(send.disabled).toBe(true);
    input("   "); expect(send.disabled).toBe(true);
    input("  hello\n" + "line\n".repeat(20));
    const original = text.value;
    expect(send.disabled).toBe(false);
    expect(text.style.height).toBe("224px");
    expect(key().defaultPrevented).toBe(false);
    key({ ctrlKey: true, repeat: true });
    key({ ctrlKey: true, isComposing: true });
    text.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    key({ ctrlKey: true });
    text.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
    expect(messages()).toHaveLength(0);
    expect(key({ ctrlKey: true }).defaultPrevented).toBe(true);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]!.text).toBe(original);
    expect(text.value).toBe(""); expect(text.style.height).toBe("56px");
    expect(send.disabled).toBe(true);
    expect(document.activeElement).toBe(text);
    ws.receive({ type: "gateway.error", message: "Routing failed", request_id: messages()[0]!.request_id });
    expect(text.value).toBe(original); expect(text.style.height).toBe("224px");
    expect(send.disabled).toBe(false);
    ws.receive({ type: "session.removed" });
    key({ ctrlKey: true });
    expect(messages()).toHaveLength(1);
    expect(text.value).toBe(original);
    expect(document.getElementById("chat-error")!.textContent).toContain("Not connected");
  } finally { window.close(); }
});

test("composer sends the selected delivery mode and restores it with a rejected draft", async () => {
  const { window, document, ws } = await browser();
  try {
    const delivery = document.querySelector<HTMLSelectElement>("#delivery")!;
    const text = document.querySelector<HTMLTextAreaElement>("#text")!;
    const input = (value: string) => { text.value = value; text.dispatchEvent(new window.Event("input", { bubbles: true })); };
    const choose = (value: string) => { delivery.value = value; delivery.dispatchEvent(new window.Event("change", { bubbles: true })); };
    const messages = () => ws.sent.filter(message => message.type === "message.send");
    expect(delivery.value).toBe("followUp");
    input("Follow-up input");
    document.querySelector<HTMLFormElement>("#compose")!.requestSubmit();
    expect(messages()[0]).toMatchObject({ text: "Follow-up input", delivery: "followUp" });
    choose("steer");
    expect(document.getElementById("delivery-help")!.textContent).toContain("Steer redirects");
    input("  Change direction\nwithout trimming  ");
    text.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(messages()[1]).toMatchObject({ text: "  Change direction\nwithout trimming  ", delivery: "steer" });
    choose("followUp");
    ws.receive({ type: "gateway.error", message: "Routing failed", request_id: messages()[1]!.request_id });
    expect(text.value).toBe("  Change direction\nwithout trimming  ");
    expect(delivery.value).toBe("steer");
    expect(document.getElementById("delivery-help")!.textContent).toContain("Steer redirects");
    expect(messages()).toHaveLength(2);
    document.getElementById("detail")!.innerHTML = await selectedSession(session);
    document.dispatchEvent(new window.CustomEvent("htmx:afterSwap", { detail: { target: document.getElementById("detail") } }));
    expect(document.querySelector<HTMLTextAreaElement>("#text")!.value).toBe("  Change direction\nwithout trimming  ");
    expect(document.querySelector<HTMLSelectElement>("#delivery")!.value).toBe("steer");
    expect(messages()).toHaveLength(2); // Restoring a draft must not send it.

    document.querySelector<HTMLFormElement>("#compose")!.requestSubmit();
    const newer = document.querySelector<HTMLTextAreaElement>("#text")!;
    newer.value = "Next instruction";
    ws.receive({ type: "gateway.error", message: "Routing failed", request_id: messages()[2]!.request_id });
    expect(newer.value).toBe("Next instruction");
    expect(document.querySelector<HTMLElement>("#rejected-input")!.hidden).toBe(false);
    expect(document.querySelector<HTMLTextAreaElement>("#rejected-text")!.value).toBe("  Change direction\nwithout trimming  ");
    expect(messages()).toHaveLength(3);
  } finally { window.close(); }
});
