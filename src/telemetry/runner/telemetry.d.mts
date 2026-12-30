// Types for telemetry.mjs, the microVM runner's tracer (deploy/aws-microvm/image/runner/), which
// the local CLI uses too: only what src/telemetry/local.ts calls.

export interface ExporterStats {
  exported: number;
  failed: number;
  dropped: number;
  lastError: string | null;
}

export interface Exporter {
  stats: ExporterStats;
  /** 'top': the root, a run's invoke_agent or verification; 'parent': a subagent and its Task call. */
  push(span: unknown, options?: { priority?: 'top' | 'parent' }): void;
  flush(): Promise<void>;
  /** The last send: cuts the request in flight short, then parents first, all within `budgetMs`. */
  shutdown(budgetMs: number): Promise<void>;
  /** Sends the finished job's log records and metric points (the tracer's `stop` calls it). */
  report(signals: { records?: unknown[]; points?: unknown[] }, budgetMs: number): Promise<void>;
  pending(): number;
  accepted(spanId: string): boolean;
}

export function createExporter(options: {
  /** The base endpoint: /v1/traces is added. */
  endpoint?: string;
  /** The traces URL exactly, as given (wins over `endpoint`). */
  tracesUrl?: string;
  apiKey?: string;
  headerName?: string;
  headers?: Record<string, string>;
  /** Where log records and metrics go; not sent without one. */
  logs?: { url: string; headers?: Record<string, string> } | null;
  metrics?: { url: string; headers?: Record<string, string> } | null;
  resource?: Record<string, unknown>;
  redact?: (text: string) => string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  timeoutMs?: number;
  now?: () => number;
}): Exporter;

export interface TracerReport {
  traceId: string;
  rootSpanId: string;
  conversationId?: string;
  spans: number;
  exported: number;
  failed: number;
  lastError: string | null;
}

export interface AgentTracer {
  traceId: string;
  start(): void;
  poll(): Promise<void>;
  stop(options?: { outcome?: string; summary?: unknown; deliveryId?: string; eventName?: string; budgetMs?: number }): Promise<TracerReport>;
}

export function createAgentTracer(options: {
  runsDir?: string | null;
  confineTo?: string | null;
  onlyRun?: string | null;
  exporter: Exporter;
  captureContent?: boolean;
  redact?: (text: string) => string;
  now?: () => number;
  log?: (line: string) => void;
  pollMs?: number;
  exportMs?: number;
  startedAt?: number;
  traceId?: string;
}): AgentTracer;
