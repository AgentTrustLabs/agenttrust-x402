/**
 * A2A (Agent-to-Agent) protocol v1.0.0 types — JSON-RPC 2.0 binding.
 *
 * Source: the A2A specification v1.0.0 (https://a2a-protocol.org/latest/specification/,
 * normative source spec/a2a.proto in github.com/a2aproject/A2A), as audited in
 * ~/workspace/research_notes/a2a-protocol-audit-20261122-2030/report.md.
 *
 * This module is a hand-written wire implementation of the standard shapes.
 * It is NOT a custom protocol: every field name, method name, and enum value
 * below follows the v1.0.0 spec. The official TypeScript SDK (`@a2a-js/sdk`)
 * could not be installed in this sandbox (npm install failed an
 * execution-risk check — see the workstream report), so the JSON-RPC 2.0 wire
 * protocol is implemented directly from the spec shapes. If the SDK is
 * installed later, this module's shapes must agree with it field-for-field.
 *
 * v1.0 notes that differ from the widely-copied v0.3 shapes — do not regress:
 * - TaskState is SCREAMING_SNAKE (`TASK_STATE_SUBMITTED`, …), not kebab-case.
 * - `Part` is ONE unified type with exactly one content member (`text` |
 *   `raw` | `url` | `data`). `TextPart` / `FilePart` / `DataPart` and the
 *   `kind` discriminator were REMOVED in v1.0.
 * - JSON-RPC methods are PascalCase (`SendMessage`, `GetTask`, …), not the
 *   v0.3 slash names (`message/send`, `tasks/get`, …).
 * - `AgentCard` has NO top-level `url` — the endpoint lives in
 *   `supportedInterfaces[0].url`. `version` is the AGENT version, not the
 *   protocol version (that is per-`AgentInterface.protocolVersion`).
 * - All JSON uses camelCase; enums are ProtoJSON SCREAMING_SNAKE strings.
 */

export const A2A_VERSION = '1.0';
export const A2A_SPEC_VERSION = '1.0.0';

/** JSON-RPC 2.0 error codes (spec §5.4 + JSON-RPC standard codes). */
export const A2A_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  EXTENSION_SUPPORT_REQUIRED: -32008,
} as const;

/** Task lifecycle states, A2A v1.0 §4.1.3 (SCREAMING_SNAKE). */
export const TASK_STATES = [
  'TASK_STATE_UNSPECIFIED',
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/** Terminal states: a terminal task cannot accept further messages. */
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
]);

export function isTerminalTaskState(state: string): boolean {
  return (TERMINAL_TASK_STATES as ReadonlySet<string>).has(state);
}

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);
}

/** A2A v1.0 §4.1.6 — one unified Part, exactly one content member. */
export interface Part {
  text?: string;
  /** Bytes; base64-encoded in JSON. */
  raw?: string;
  /** File reference (URL). */
  url?: string;
  /** Arbitrary JSON value. */
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}

export type MessageRole = 'ROLE_UNSPECIFIED' | 'ROLE_USER' | 'ROLE_AGENT';

/** A2A v1.0 §4.1.4. */
export interface A2AMessage {
  messageId: string;
  role: MessageRole;
  parts: Part[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

/** A2A v1.0 §4.1.2. */
export interface TaskStatus {
  state: TaskState;
  message?: A2AMessage;
  /** ISO 8601 UTC, millisecond precision. */
  timestamp?: string;
}

/** A2A v1.0 §4.1.7 — results SHOULD be returned as Artifacts, not Messages. */
export interface Artifact {
  artifactId: string;
  parts: Part[];
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

/** A2A v1.0 §4.1.1. */
export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

/** A2A v1.0 §4.4.6. */
export interface AgentInterface {
  url: string;
  /** Core values: JSONRPC | GRPC | HTTP+JSON. */
  protocolBinding: string;
  /** Major.Minor, e.g. "1.0". */
  protocolVersion: string;
  /** Opaque routing identifier; the client MUST echo it in every request. */
  tenant?: string;
}

/** A2A v1.0 §4.4.4. */
export interface AgentExtension {
  uri: string;
  description?: string;
  /** When true, the client MUST understand the extension. */
  required?: boolean;
  params?: Record<string, unknown>;
}

/** A2A v1.0 §4.4.3. */
export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extendedAgentCard?: boolean;
  extensions?: AgentExtension[];
}

/** A2A v1.0 §4.4.5 — there is NO price / input-schema field on a skill. */
export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
  securityRequirements?: Record<string, unknown>[];
}

export interface AgentProvider {
  organization: string;
  url: string;
}

/** A2A v1.0 §4.4.1 — required: name, description, supportedInterfaces, version, capabilities, defaultInputModes, defaultOutputModes, skills. */
export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: AgentProvider;
  /** Version of the AGENT, not of the protocol. */
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: Record<string, unknown>[];
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  signatures?: Record<string, unknown>[];
  iconUrl?: string;
}

/** JSON-RPC 2.0 request envelope. */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

/** SendMessage params (spec §3.2). */
export interface SendMessageParams {
  tenant?: string;
  message: A2AMessage;
  configuration?: {
    acceptedOutputModes?: string[];
    historyLength?: number;
    returnImmediately?: boolean;
  };
  metadata?: Record<string, unknown>;
}

export type SendMessageResult = { task: Task } | { message: A2AMessage };

export interface GetTaskParams {
  tenant?: string;
  id: string;
  historyLength?: number;
}

export interface ListTasksParams {
  tenant?: string;
  contextId?: string;
  status?: TaskState;
  pageSize?: number;
  pageToken?: string;
  historyLength?: number;
  includeArtifacts?: boolean;
}

export interface ListTasksResult {
  tasks: Task[];
  nextPageToken?: string;
  pageSize: number;
  totalSize: number;
}

export interface CancelTaskParams {
  tenant?: string;
  id: string;
  metadata?: Record<string, unknown>;
}

/** Streaming event (spec §4.2): exactly one of task / message / statusUpdate / artifactUpdate. */
export type StreamEvent =
  | { task: Task }
  | { message: A2AMessage }
  | { statusUpdate: { taskId: string; contextId?: string; status: TaskStatus; metadata?: Record<string, unknown> } }
  | { artifactUpdate: { taskId: string; contextId?: string; artifact: Artifact; append?: boolean; lastChunk?: boolean; metadata?: Record<string, unknown> } };

/** ISO 8601 UTC with millisecond precision (spec §4.1.2). */
export function a2aTimestamp(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString();
}

/**
 * AgentTrust skill-selection + caller-identity metadata keys (AgentTrust
 * convention, not protocol): the client names the skill in
 * `message.metadata['agenttrust.skillId']` (default `echo`) and asserts its
 * identity in `['agenttrust.callerAgentId']` / `['agenttrust.callerWalletId']`.
 * The server records them as caller-asserted and cross-checks the payment
 * attribution against the facilitator's settlement record.
 */
export const A2A_SKILL_ID_KEY = 'agenttrust.skillId';
export const A2A_CALLER_AGENT_ID_KEY = 'agenttrust.callerAgentId';
export const A2A_CALLER_WALLET_ID_KEY = 'agenttrust.callerWalletId';
