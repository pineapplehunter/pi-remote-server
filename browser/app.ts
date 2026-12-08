import type { DOMPurify } from "dompurify";
import type { parse } from "marked";
import type {
  Activity, ActivityEvent, BrowserRequest, DeliveryMode, GatewayEvent, HistorySnapshot, MessageRole, Session,
} from "./protocol.ts";

// These globals come from the pinned deferred scripts, not the bundle.
interface BrowserLibraries {
  htmx: {
    trigger(target: Element, event: string): void;
    ajax(method: "GET", path: string, options: { source: Element; target: string; swap: string }): Promise<void>;
  };
  marked: { parse: typeof parse };
  DOMPurify: DOMPurify;
}

type ConnectionState = "live" | "connecting" | "offline" | "error";
const MAX_ITEMS = 400;
const MAX_TEXT_BYTES = 100 * 1024;
const TOOL_PREFERENCE = "pi-remote.show-tools";

function readConversation(app: HTMLElement) {
  const root = app.querySelector<HTMLElement>(".conversation");
  const registrationId = root?.dataset.registrationId;
  const sessionId = root?.dataset.sessionId;
  if (!root || !registrationId || !sessionId) return;
  const name = root.querySelector<HTMLElement>("#session-name");
  const status = root.querySelector<HTMLElement>("#session-status");
  const feed = root.querySelector<HTMLElement>(".feed");
  const messages = root.querySelector<HTMLElement>("#messages");
  const historyInfo = root.querySelector<HTMLElement>("#history-info");
  const error = root.querySelector<HTMLElement>("#chat-error");
  const sendStatus = root.querySelector<HTMLElement>("#send-status");
  const transcriptStatus = root.querySelector<HTMLElement>("#transcript-status");
  const text = root.querySelector<HTMLTextAreaElement>("#text");
  const delivery = root.querySelector<HTMLSelectElement>("#delivery");
  const send = root.querySelector<HTMLButtonElement>("#compose button[type=submit]");
  if (!name || !status || !feed || !messages || !historyInfo || !error || !text || !delivery || !send) return;
  return { root, registrationId, sessionId, name, status, feed, messages, historyInfo, error, sendStatus, transcriptStatus, text, delivery, send };
}

type Conversation = NonNullable<ReturnType<typeof readConversation>>;
type ComposerDraft = { text: string; delivery: DeliveryMode };

function nearBottom(feed: HTMLElement) {
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 100;
}

function start(app: HTMLElement, connection: HTMLElement, { htmx, marked, DOMPurify }: BrowserLibraries) {
  let socket: WebSocket | undefined;
  let retry: number | undefined;
  let selected: Conversation | undefined;
  let draft: HTMLElement | undefined;
  let historyRequest: XMLHttpRequest | undefined;
  // Unsent text for inactive views. The selected view keeps its draft in the form.
  const composerDrafts = new Map<string, ComposerDraft>();
  const rejectedInputs = new Map<string, ComposerDraft>(); // Only when the newer draft needs to be kept too.
  let navigationBlocked = false;
  const navigationStatus = document.getElementById("navigation-status");
  const retryView = document.getElementById("retry-view");
  let lastSubmission: (ComposerDraft & { requestId: string; registrationId: string }) | undefined;
  let sendFailed = false;
  let newReplies = 0;
  let delay = 1000;
  let available = false;
  let awaitingHistory = false;
  let sequence = 0;
  let firstHistory = true;
  const gatewayNote = document.getElementById("gateway-note");
  const activities = new Map<string, HTMLElement>();
  let showTools = true;
  let composing = false;
  try { showTools = localStorage.getItem(TOOL_PREFERENCE) !== "false"; } catch { /* Storage can be disabled. */ }

  function setConnection(state: ConnectionState, text: string) {
    connection.dataset.state = state;
    if (connection.textContent !== text) connection.textContent = text;
  }
  function showConnectionNotice(text: string) {
    if (gatewayNote && gatewayNote.textContent !== text) gatewayNote.textContent = text;
  }
  function showError(text: string, sendFailure = false) {
    if (selected) {
      if (sendFailure && selected.sendStatus) selected.sendStatus.textContent = "";
      selected.error.textContent = text;
      sendFailed = sendFailure;
    } else showConnectionNotice(text);
  }
  function applyToolVisibility() {
    app.classList.toggle("hide-tools", !showTools);
    const button = document.getElementById("toggle-tools");
    if (button) {
      button.setAttribute("aria-pressed", String(showTools));
      button.title = showTools ? "Hide tool calls" : "Show tool calls";
    }
  }
  function syncDeliveryHelp() {
    const help = document.getElementById("delivery-help");
    if (help) help.textContent = selected?.delivery.value === "steer"
      ? "Steer redirects the active run at the next opportunity."
      : "Follow-up waits for the current run to finish.";
  }
  function resizeComposer() {
    if (!selected) return;
    const { text } = selected;
    text.style.height = "auto";
    const limit = Math.min(224, Math.max(56, window.innerHeight * .3));
    text.style.height = `${Math.min(Math.max(text.scrollHeight, 56), limit)}px`;
    syncSend();
  }
  function refreshSessions() {
    const sessions = document.getElementById("sessions");
    if (sessions) htmx.trigger(sessions, "sessions-changed");
  }
  function syncSessionLinks() {
    app.querySelectorAll<HTMLAnchorElement>("#sessions .session-link[data-registration-id]").forEach(link => {
      if (selected && link.dataset.registrationId === selected.registrationId) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  }
  function syncSend() {
    if (selected) selected.send.disabled = navigationBlocked || !available || socket?.readyState !== WebSocket.OPEN || !selected.text.value.trim();
  }
  function navigation(state: "ready" | "loading" | "failed") {
    navigationBlocked = state !== "ready";
    if (navigationStatus) navigationStatus.textContent = state === "ready" ? "" : state === "loading"
      ? "Opening the requested view. Sending is paused." : "Could not open the requested view. Retry or choose a session before sending.";
    if (retryView) retryView.hidden = state !== "failed";
    syncSend();
  }
  function renderRejected() {
    if (!selected) return;
    const panel = selected.root.querySelector<HTMLDetailsElement>("#rejected-input");
    const text = panel?.querySelector<HTMLTextAreaElement>("#rejected-text");
    const mode = panel?.querySelector("#rejected-mode");
    if (!panel || !text || !mode) return;
    const saved = rejectedInputs.get(selected.registrationId);
    panel.hidden = !saved;
    panel.open = false;
    text.value = saved?.text ?? "";
    mode.textContent = saved?.delivery === "steer" ? "Steer" : "Follow-up";
  }
  function markdown(body: HTMLElement, text: string) {
    // Parse Markdown, then insert only a sanitized DOM fragment. Raw model HTML
    // never reaches innerHTML; no images, SVG, forms or HTMX/data attributes.
    const safe = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }), {
      RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, USE_PROFILES: { html: true },
      FORBID_TAGS: ["img", "svg", "math", "style", "iframe", "form", "input", "button", "textarea", "select", "option"],
      FORBID_ATTR: ["style", "id", "name", "class"],
    });
    body.replaceChildren(safe);
    body.classList.add("rendered");
  }
  function updateMetadata(session: Session) {
    if (!selected || session.registration_id !== selected.registrationId) return;
    selected.name.textContent = session.name ?? session.session_id;
    selected.status.textContent = session.status ?? "connecting";
    available = true;
    syncSend();
  }
  function labelDraft(element: HTMLElement, label: string) {
    const title = element.querySelector("strong");
    if (title) title.textContent = label;
  }
  function offline(status = "offline") {
    available = false;
    if (selected) selected.status.textContent = status;
    if (draft) { draft.classList.remove("streaming"); labelDraft(draft, "Pi (interrupted)"); }
    syncSend();
  }
  function requestHistory() {
    if (!selected || !available || socket?.readyState !== WebSocket.OPEN) return;
    awaitingHistory = true;
    const message: BrowserRequest = {
      version: 1, type: "session.history", registration_id: selected.registrationId, session_id: selected.sessionId,
    };
    socket.send(JSON.stringify(message));
  }
  function activate(moveFocus = false) {
    const previous = selected;
    if (previous?.text.value) {
      composerDrafts.set(previous.registrationId, {
        text: previous.text.value,
        delivery: previous.delivery.value === "steer" ? "steer" : "followUp",
      });
    }
    selected = readConversation(app);
    if (selected) {
      const saved = composerDrafts.get(selected.registrationId);
      if (saved) {
        selected.text.value = saved.text;
        selected.delivery.value = saved.delivery;
        composerDrafts.delete(selected.registrationId);
      }
    }
    newReplies = 0;
    sendFailed = false;
    const root = selected?.root;
    sequence = Number(root?.dataset.sequence ?? 0);
    awaitingHistory = false;
    firstHistory = true;
    draft = root?.querySelector<HTMLElement>(".streaming") ?? undefined;
    activities.clear();
    root?.querySelectorAll<HTMLElement>(".activity[data-call-id]").forEach(item => {
      const callId = item.dataset.callId;
      if (callId) activities.set(callId, item);
    });
    root?.querySelectorAll<HTMLElement>(".message:not(.streaming) .message-body").forEach(body => markdown(body, body.textContent ?? ""));
    available = !!selected;
    composing = false;
    app.classList.toggle("chat-open", !!selected);
    syncSessionLinks();
    renderRejected();
    applyToolVisibility();
    syncDeliveryHelp();
    resizeComposer();
    if (selected) selected.feed.scrollTop = selected.feed.scrollHeight;
    if (moveFocus) {
      if (selected) selected.name.focus({ preventScroll: true });
      else {
        const origin = previous && document.getElementById(`link-${previous.registrationId}`);
        (origin ?? document.getElementById("sessions-heading"))?.focus();
      }
    }
    requestHistory();
  }
  function prune(parent: HTMLElement) {
    while (parent.children.length > MAX_ITEMS + (draft ? 1 : 0)) {
      const oldest = Array.from(parent.children).find(item => item !== draft);
      if (!(oldest instanceof HTMLElement)) break;
      if (oldest.dataset.callId) activities.delete(oldest.dataset.callId);
      oldest.remove();
    }
  }
  function addMessage(parent: HTMLElement, role: MessageRole, content: string, order: number, streaming = false) {
    const element = document.createElement("article");
    element.className = `message ${role}${streaming ? " streaming" : ""}`;
    element.dataset.order = String(order);
    const label = document.createElement("strong");
    label.textContent = role === "user" ? "User" : "Pi";
    const body = document.createElement("div");
    body.className = "message-body";
    if (streaming) body.textContent = content;
    else markdown(body, content);
    element.append(label, body);
    parent.append(element);
    return element;
  }
  function notice(parent: HTMLElement, code: string, content: string, order: number, live = false) {
    const element = document.createElement("article");
    element.className = "notice";
    element.dataset.order = String(order);
    if (live) element.setAttribute("role", "alert");
    const label = document.createElement("strong");
    label.textContent = `Pi: ${code}`;
    const body = document.createElement("p");
    body.textContent = content;
    element.append(label, body);
    parent.append(element);
  }
  function setActivity(parent: HTMLElement, data: Activity, order: number) {
    let item = activities.get(data.tool_call_id);
    if (!item) {
      item = document.createElement("div");
      item.dataset.callId = data.tool_call_id;
      item.dataset.order = String(order);
      parent.append(item);
      activities.set(data.tool_call_id, item);
    }
    let summary = item.querySelector(".tool-summary");
    let state = item.querySelector(".tool-state");
    if (!summary || !state) {
      summary = document.createElement("span");
      summary.className = "tool-summary";
      state = document.createElement("span");
      state.className = "tool-state";
      item.replaceChildren(summary, " ", state);
    }
    item.dataset.summary = summary.textContent = data.summary;
    state.textContent = data.status;
    item.className = `activity ${data.status}`;
  }
  function activity(parent: HTMLElement, event: ActivityEvent) {
    const { tool, tool_call_id } = event.activity;
    if (event.type === "activity.started") {
      const { args, args_omitted } = event.activity;
      const values = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
      const detail = [values.path, values.file_path, values.command].find(value => typeof value === "string");
      const summary = `${tool.slice(0, 100)}${detail ? `: ${detail.slice(0, 180)}` : ""}${args_omitted ? " (arguments omitted)" : ""}`;
      setActivity(parent, { tool_call_id, summary, status: "running" }, event.sequence);
    } else {
      const summary = activities.get(tool_call_id)?.dataset.summary ?? tool.slice(0, 100);
      setActivity(parent, { tool_call_id, summary, status: event.activity.is_error ? "failed" : "done" }, event.sequence);
    }
  }
  function restoreHistory(view: Conversation, history: HistorySnapshot) {
    const { feed, messages: parent } = view;
    const children = () => Array.from(parent.children).filter(item => item instanceof HTMLElement);
    const follow = firstHistory || nearBottom(feed);
    const anchor = children().find(item => (showTools || !item.classList.contains("activity"))
      && item.offsetTop + item.offsetHeight >= feed.scrollTop);
    const order = anchor?.dataset.order;
    const offset = anchor ? anchor.offsetTop - feed.scrollTop : 0;
    parent.replaceChildren();
    draft = undefined;
    activities.clear();
    const items = history.draft ? [...history.items, { kind: "draft" as const, ...history.draft }] : [...history.items];
    items.sort((a, b) => a.order - b.order);
    for (const item of items) {
      if (item.kind === "message") addMessage(parent, item.role, item.content, item.order);
      else if (item.kind === "draft") draft = addMessage(parent, "assistant", item.content, item.order, true);
      else if (item.kind === "notice") notice(parent, item.code, item.content, item.order);
      else setActivity(parent, item, item.order);
    }
    view.historyInfo.textContent = history.truncated
      ? "Recent output only. Older entries or long messages were trimmed."
      : "Recent output from this connection.";
    if (follow) feed.scrollTop = feed.scrollHeight;
    else if (order !== undefined) {
      const restored = children().find(item => item.dataset.order === order);
      if (restored) feed.scrollTop = restored.offsetTop - offset;
    }
    firstHistory = false;
    sequence = history.sequence;
    awaitingHistory = false;
  }
  function receive(event: GatewayEvent) {
    switch (event.type) {
      case "sessions.snapshot": {
        refreshSessions();
        const registrationId = selected?.registrationId;
        if (registrationId) {
          const current = event.sessions.find(session => session.registration_id === registrationId);
          if (current) { updateMetadata(current); requestHistory(); }
          else offline();
        }
        return;
      }
      case "session.added":
      case "session.updated":
        refreshSessions();
        updateMetadata(event.session);
        if (event.reset && event.session.registration_id === selected?.registrationId) requestHistory();
        return;
      case "session.removed":
        refreshSessions();
        if (event.registration_id === selected?.registrationId) { awaitingHistory = false; offline(); }
        return;
      case "session.status":
        refreshSessions();
        if (selected && event.registration_id === selected.registrationId) selected.status.textContent = event.status;
        return;
      case "gateway.error": {
        const rejected = event.request_id === lastSubmission?.requestId ? lastSubmission : undefined;
        const registrationId = event.registration_id ?? rejected?.registrationId;
        if (!registrationId || registrationId === selected?.registrationId) {
          awaitingHistory = false;
          showError(event.message, !!rejected);
        } else showConnectionNotice(event.message);
        if (rejected) {
          lastSubmission = undefined;
          if (selected?.registrationId === rejected.registrationId) {
            if (!selected.text.value) {
              selected.text.value = rejected.text;
              selected.delivery.value = rejected.delivery;
              syncDeliveryHelp();
              resizeComposer();
            } else {
              rejectedInputs.set(rejected.registrationId, rejected);
              renderRejected();
            }
          } else {
            const destination = composerDrafts.has(rejected.registrationId) ? rejectedInputs : composerDrafts;
            destination.set(rejected.registrationId, rejected);
          }
        }
        return;
      }
    }
    if (!selected || event.registration_id !== selected.registrationId) return;
    if (event.type === "session.history") {
      if (event.history.sequence >= sequence) restoreHistory(selected, event.history);
      return;
    }
    if (awaitingHistory || event.sequence <= sequence) return;
    const { feed, messages } = selected;
    const follow = nearBottom(feed);
    switch (event.type) {
      case "message.delta":
        if (!draft) draft = addMessage(messages, "assistant", "", event.sequence, true);
        labelDraft(draft, "Pi");
        draft.classList.add("streaming");
        draft.querySelector(".message-body")?.append(document.createTextNode(event.delta));
        break;
      case "message.completed":
        if (event.role === "assistant" && draft) {
          const body = draft.querySelector<HTMLElement>(".message-body");
          if (body) markdown(body, event.content);
          labelDraft(draft, "Pi");
          draft.classList.remove("streaming");
          draft = undefined;
        } else addMessage(messages, event.role, event.content, event.sequence);
        if (event.role === "assistant" && selected.transcriptStatus) {
          selected.transcriptStatus.textContent = ++newReplies === 1 ? "New reply from Pi." : `${newReplies} new replies from Pi.`;
        }
        break;
      case "activity.started":
      case "activity.completed": activity(messages, event); break;
      case "error": notice(messages, event.code, event.message, event.sequence, true); break;
      default: return;
    }
    sequence = event.sequence;
    prune(messages);
    if (follow) feed.scrollTop = feed.scrollHeight;
  }
  function connect(retrying = false) {
    window.clearTimeout(retry);
    available = false;
    syncSend();
    if (!retrying) setConnection("connecting", "Connecting…");
    socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
    socket.addEventListener("open", () => {
      window.clearTimeout(retry);
      delay = 1000;
      showConnectionNotice("");
      setConnection("live", "Live");
      syncSend();
    });
    socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      try {
        if (typeof event.data !== "string") throw new Error("Expected a JSON text frame");
        const message: unknown = JSON.parse(event.data);
        if (!message || typeof message !== "object" || !("version" in message) || !("type" in message)) {
          throw new Error("Expected a protocol event");
        }
        // The same-origin gateway produces this envelope and validates agent payloads.
        if (message.version === 1) receive(message as GatewayEvent);
      } catch { showError("Could not read a gateway event. Reload to reconnect."); }
    });
    // WebSocket errors are followed by close. Keep the rail and its live
    // announcement stable throughout the retry cycle, including failed attempts.
    socket.addEventListener("close", () => {
      setConnection("offline", "Retrying");
      showConnectionNotice("Gateway disconnected. Sending is paused until it reconnects.");
      offline("unreachable");
      retry = window.setTimeout(() => connect(true), delay);
      delay = Math.min(delay * 2, 30000);
    });
  }

  document.addEventListener("htmx:afterSwap", event => {
    if (!(event instanceof CustomEvent)) return;
    const detail: { target?: unknown; requestConfig?: { triggeringEvent?: Event } } | null = event.detail;
    const target = detail?.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.id === "detail") {
      // A native link dispatches click for both pointer and keyboard activation.
      activate(navigationBlocked || detail?.requestConfig?.triggeringEvent?.type === "click");
      navigation("ready");
    } else if (target.closest("#sessions")) syncSessionLinks();
  });
  // HTMX 2.0.11 restores history by fetching the page and extracting the
  // hx-history-elt contents. Its afterSwap has no request target for this path.
  document.addEventListener("htmx:historyRestore", () => {
    historyRequest = undefined;
    activate(true);
    navigation("ready");
  });
  document.addEventListener("htmx:historyCacheMiss", event => {
    if (!(event instanceof CustomEvent) || !(event.detail?.xhr instanceof XMLHttpRequest)) return;
    // The address has changed but the old conversation is still visible.
    navigation("loading");
    // History XHRs aren't part of hx-sync. Keep later navigation from being overwritten.
    historyRequest?.abort();
    historyRequest = event.detail.xhr;
    const detail = document.getElementById("detail");
    if (detail) htmx.trigger(detail, "htmx:abort");
    historyRequest?.addEventListener("error", () => navigation("failed"));
  });
  document.addEventListener("htmx:beforeRequest", event => {
    if (event instanceof CustomEvent && event.detail?.target?.id === "detail") {
      historyRequest?.abort();
      historyRequest = undefined;
    }
  });
  document.addEventListener("htmx:historyCacheMissLoadError", () => navigation("failed"));
  document.addEventListener("htmx:responseError", () => navigationBlocked ? navigation("failed") : showError("This view is no longer available. Select a live session."));
  document.addEventListener("htmx:sendError", () => navigationBlocked ? navigation("failed") : showError("Cannot load sessions. Check your connection or proxy login."));
  retryView?.addEventListener("click", () => {
    const id = new URLSearchParams(location.search).get("session");
    navigation("loading");
    void htmx.ajax("GET", id ? `/ui/sessions/${encodeURIComponent(id)}` : "/ui/empty",
      { source: retryView, target: "#detail", swap: "innerHTML" }).catch(() => { if (navigationBlocked) navigation("failed"); });
  });
  document.addEventListener("click", event => {
    if (!selected || !(event.target instanceof Element)) return;
    if (event.target.closest("#dismiss-rejected")) {
      rejectedInputs.delete(selected.registrationId);
      renderRejected();
      selected.text.focus();
      return;
    }
    if (!event.target.closest("#toggle-tools")) return;
    const { feed } = selected;
    const follow = nearBottom(feed);
    showTools = !showTools;
    applyToolVisibility();
    try { localStorage.setItem(TOOL_PREFERENCE, String(showTools)); } catch { /* Retain in-memory preference. */ }
    if (follow) feed.scrollTop = feed.scrollHeight;
  });
  document.addEventListener("input", event => { if (selected && event.target === selected.text) resizeComposer(); });
  document.addEventListener("change", event => { if (selected && event.target === selected.delivery) syncDeliveryHelp(); });
  window.addEventListener("resize", resizeComposer);
  document.addEventListener("compositionstart", event => { if (selected && event.target === selected.text) composing = true; });
  document.addEventListener("compositionend", event => { if (selected && event.target === selected.text) composing = false; });
  document.addEventListener("keydown", event => {
    if (!selected || event.target !== selected.text || event.defaultPrevented || event.key !== "Enter"
      || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    if (composing || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) selected.text.form?.requestSubmit();
  });
  document.addEventListener("submit", event => {
    if (!selected || event.target !== selected.text.form) return;
    event.preventDefault();
    if (navigationBlocked) return;
    if (!available || socket?.readyState !== WebSocket.OPEN) { showError("Not connected. Your message was not sent.", true); return; }
    const { text, registrationId, sessionId, sendStatus } = selected;
    if (!text.value.trim()) return;
    if (new TextEncoder().encode(text.value).length > MAX_TEXT_BYTES) { showError("Message exceeds 100 KiB UTF-8.", true); return; }
    const requestId = crypto.randomUUID();
    const delivery = selected.delivery.value;
    if (delivery !== "followUp" && delivery !== "steer") { showError("Select a delivery mode.", true); return; }
    try {
      const message: BrowserRequest = {
        version: 1, type: "message.send", registration_id: registrationId, session_id: sessionId,
        text: text.value, delivery, request_id: requestId,
      };
      socket.send(JSON.stringify(message));
      lastSubmission = { requestId, registrationId, text: text.value, delivery };
      text.value = "";
      resizeComposer();
      text.focus({ preventScroll: true });
      if (sendFailed) showError("");
      if (sendStatus) sendStatus.textContent = "Submitted; delivery unconfirmed.";
    } catch { showError("Send failed. Your message was not sent.", true); }
  });
  activate();
  connect();
}

const app = document.getElementById("app");
const connection = document.getElementById("connection");
if (app && connection) {
  const { htmx, marked, DOMPurify } = window as Window & Partial<BrowserLibraries>;
  if (htmx && marked && DOMPurify?.isSupported) start(app, connection, { htmx, marked, DOMPurify });
  else {
    connection.dataset.state = "error";
    connection.textContent = "Offline";
    const note = document.getElementById("gateway-note");
    if (note) note.textContent = "Live chat could not load. Allow cdn.jsdelivr.net and reload.";
  }
}
