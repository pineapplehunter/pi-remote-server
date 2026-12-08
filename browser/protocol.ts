// Browser-facing fields of protocol v1. The Go gateway validates the agent
// messages and adds the registration IDs and history sequence numbers.
export type DeliveryMode = "followUp" | "steer";
export type MessageRole = "user" | "assistant";
type SessionStatus = "idle" | "working";

export interface Session {
  registration_id: string;
  session_id: string;
  name: string | null;
  status: SessionStatus | null;
}

type Message = { role: MessageRole; content: string };
export type Activity = { tool_call_id: string; summary: string; status: "running" | "done" | "failed" };
type Notice = { code: string; content: string };
type Draft = { order: number; content: string };
type HistoryItem = { order: number } & (
  | ({ kind: "message" } & Message)
  | ({ kind: "activity" } & Activity)
  | ({ kind: "notice" } & Notice)
);

export interface HistorySnapshot {
  sequence: number;
  items: HistoryItem[];
  draft: Draft | null;
  truncated: boolean;
}

interface Registration {
  registration_id: string;
  session_id: string;
}
type ActivityCall = { tool_call_id: string; tool: string };
type LiveActivity =
  | { type: "activity.started"; activity: ActivityCall & { args?: unknown; args_omitted?: true } }
  | { type: "activity.completed"; activity: ActivityCall & { is_error: boolean } };
export type ActivityEvent = LiveActivity & { sequence: number };

type LiveEvent = Registration & { sequence: number } & (
  | { type: "message.delta"; delta: string }
  | ({ type: "message.completed" } & Message)
  | LiveActivity
  | { type: "error"; code: string; message: string }
);

export type GatewayEvent = { version: 1 } & (
  | { type: "sessions.snapshot"; sessions: Session[] }
  | { type: "session.added" | "session.updated"; session: Session; reset?: boolean }
  | (Registration & { type: "session.removed" })
  | (Registration & { type: "session.status"; status: SessionStatus })
  | (Registration & { type: "session.history"; history: HistorySnapshot })
  | { type: "gateway.error"; code: string; message: string; registration_id?: string; request_id?: string }
  | LiveEvent
);

export type BrowserRequest = Registration & { version: 1 } & (
  | { type: "session.history" }
  | { type: "message.send"; text: string; delivery: DeliveryMode; request_id: string }
);
