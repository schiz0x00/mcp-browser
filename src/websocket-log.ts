// Per-tab record of WebSocket connections and messages, read by
// get_websocket_messages. Plain bookkeeping with no Playwright dependency:
// BrowserSession feeds it from the page's events.

// Per-tab limits. A page decides how many sockets it opens and how much it
// sends over them, so everything kept here is bounded.
export const MAX_WEBSOCKET_CONNECTIONS = 100;
export const MAX_WEBSOCKET_MESSAGES = 500;
export const MAX_WEBSOCKET_TEXT_BYTES = 4096;
const MAX_WEBSOCKET_ERROR_BYTES = 1024;

export interface WebSocketConnection {
  id: number;
  url: string;
  state: "open" | "closed";
  openedAt: number;
  closedAt?: number;
  error?: string;
  sentCount: number;
  receivedCount: number;
}

export interface WebSocketMessage {
  id: number;
  connectionId: number;
  direction: "sent" | "received";
  ts: number;
  type: "text" | "binary";
  text?: string;
  /** Size of the original payload, before any truncation. */
  sizeBytes: number;
  truncated?: boolean;
}

export interface WebSocketResult {
  totalConnections: number;
  shownConnections: number;
  totalMessages: number;
  shownMessages: number;
  truncated: boolean;
  connections: WebSocketConnection[];
  messages: WebSocketMessage[];
}

interface Connection {
  info: WebSocketConnection;
  /** Closed only because the page navigated, not by a `close` event. */
  inferredClose: boolean;
}

export class WebSocketLog {
  private connections: Connection[] = [];
  private messages: WebSocketMessage[] = [];
  // Never reset, so `since` stays valid across clear_traffic.
  private connectionCounter = 0;
  private messageCounter = 0;
  /** The main-frame navigation request still waiting to commit. */
  private pendingNavigation: object | undefined;

  constructor(
    private readonly truncate: (text: string, maxBytes: number) => string,
    private readonly maxUrlBytes: number
  ) {}

  /** Record a new connection; the returned id names it in later calls. */
  open(url: string): number {
    if (this.connections.length >= MAX_WEBSOCKET_CONNECTIONS) {
      const closed = this.connections.findIndex((c) => c.info.state === "closed");
      const [dropped] = this.connections.splice(Math.max(0, closed), 1);
      this.messages = this.messages.filter((m) => m.connectionId !== dropped?.info.id);
    }
    const id = ++this.connectionCounter;
    this.connections.push({
      info: {
        id,
        url: this.truncate(url, this.maxUrlBytes),
        state: "open",
        openedAt: Date.now(),
        sentCount: 0,
        receivedCount: 0,
      },
      inferredClose: false,
    });
    return id;
  }

  message(connectionId: number, direction: "sent" | "received", payload: string | Buffer): void {
    const connection = this.find(connectionId);
    if (!connection) return;
    const { info } = connection;
    if (info.state === "closed") {
      if (!connection.inferredClose) return;
      // The socket outlived the navigation we took to have ended it.
      info.state = "open";
      delete info.closedAt;
      connection.inferredClose = false;
    }
    if (direction === "sent") info.sentCount++;
    else info.receivedCount++;

    const message: WebSocketMessage = {
      id: ++this.messageCounter,
      connectionId,
      direction,
      ts: Date.now(),
      type: "text",
      sizeBytes: 0,
    };
    if (typeof payload === "string") {
      message.sizeBytes = Buffer.byteLength(payload, "utf8");
      message.text = this.truncate(payload, MAX_WEBSOCKET_TEXT_BYTES);
      if (message.sizeBytes > MAX_WEBSOCKET_TEXT_BYTES) message.truncated = true;
    } else {
      // Only the size: the bytes themselves are never kept.
      message.type = "binary";
      message.sizeBytes = payload.length;
    }
    this.messages.push(message);
    if (this.messages.length > MAX_WEBSOCKET_MESSAGES) this.messages.shift();
  }

  error(connectionId: number, error: string): void {
    const connection = this.find(connectionId);
    if (connection) connection.info.error = this.truncate(error, MAX_WEBSOCKET_ERROR_BYTES);
  }

  /** The socket's own `close` event: final. */
  close(connectionId: number): void {
    const connection = this.find(connectionId);
    if (connection) this.markClosed(connection, false);
  }

  /** The page was closed or replaced, taking its sockets with it. */
  closeAll(): void {
    this.pendingNavigation = undefined;
    for (const connection of this.connections) this.markClosed(connection, false);
  }

  navigationRequested(request: object): void {
    this.pendingNavigation = request;
  }

  navigationFailed(request: object): void {
    if (this.pendingNavigation === request) this.pendingNavigation = undefined;
  }

  /** The main frame navigated. Without a navigation request this was a
   * same-document change (pushState, a fragment), which keeps sockets open.
   * With one, a new document replaced the page, and Playwright may then
   * never report the old sockets as closed. */
  navigated(): void {
    if (this.pendingNavigation === undefined) return;
    this.pendingNavigation = undefined;
    for (const connection of this.connections) {
      if (connection.info.state === "open") this.markClosed(connection, true);
    }
  }

  /** Forget all messages and closed connections. Open connections stay, so
   * that traffic on a long-lived socket is still recorded afterwards. */
  reset(): void {
    this.messages = [];
    this.connections = this.connections.filter((c) => c.info.state === "open");
    for (const { info } of this.connections) {
      info.sentCount = 0;
      info.receivedCount = 0;
    }
  }

  /** Copies of the connections whose URL contains `urlContains`, and of
   * their messages with an id greater than `since`, oldest first. */
  read(filter: { urlContains?: string; since?: number } = {}): {
    connections: WebSocketConnection[];
    messages: WebSocketMessage[];
  } {
    const { urlContains, since = 0 } = filter;
    const connections = this.connections
      .filter((c) => urlContains === undefined || c.info.url.includes(urlContains))
      .map((c) => ({ ...c.info }));
    const ids = new Set(connections.map((c) => c.id));
    const messages = this.messages.filter((m) => m.id > since && ids.has(m.connectionId)).map((m) => ({ ...m }));
    return { connections, messages };
  }

  private find(connectionId: number): Connection | undefined {
    return this.connections.find((c) => c.info.id === connectionId);
  }

  private markClosed(connection: Connection, inferred: boolean): void {
    connection.inferredClose = inferred;
    if (connection.info.state === "closed") return;
    connection.info.state = "closed";
    connection.info.closedAt = Date.now();
  }
}

const prettyBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value, null, 2), "utf8");

/** The newest items whose size inside the result fits `budget`. */
function newestFitting<T>(items: T[], budget: number): { shown: T[]; bytes: number } {
  let bytes = 0;
  let start = items.length;
  while (start > 0) {
    const json = JSON.stringify(items[start - 1], null, 2);
    // Items sit two levels deep (4 more spaces per line), plus a separator.
    const size = Buffer.byteLength(json, "utf8") + 4 * json.split("\n").length + 2;
    if (bytes + size > budget) break;
    bytes += size;
    start--;
  }
  return { shown: items.slice(start), bytes };
}

/** Cut the matching connections and messages to `limit` messages and to
 * `maxBytes` once serialized: connections get at most half, messages the
 * rest, and the newest are kept in both. */
export function shapeWebSocketResult(
  connections: WebSocketConnection[],
  messages: WebSocketMessage[],
  limit: number,
  maxBytes: number
): WebSocketResult {
  const build = (shownConnections: WebSocketConnection[], shownMessages: WebSocketMessage[]): WebSocketResult => ({
    totalConnections: connections.length,
    shownConnections: shownConnections.length,
    totalMessages: messages.length,
    shownMessages: shownMessages.length,
    truncated: shownConnections.length < connections.length || shownMessages.length < messages.length,
    connections: shownConnections,
    messages: shownMessages,
  });
  const available = maxBytes - prettyBytes(build([], []));
  const fitted = newestFitting(connections, Math.min(available, Math.floor(maxBytes / 2)));
  let shownConnections = fitted.shown;
  let shownMessages = newestFitting(messages.slice(-limit), available - fitted.bytes).shown;

  let result = build(shownConnections, shownMessages);
  while (prettyBytes(result) > maxBytes && (shownMessages.length > 0 || shownConnections.length > 0)) {
    if (shownMessages.length > 0) shownMessages = shownMessages.slice(Math.ceil(shownMessages.length / 2));
    else shownConnections = shownConnections.slice(Math.ceil(shownConnections.length / 2));
    result = build(shownConnections, shownMessages);
  }
  return result;
}
