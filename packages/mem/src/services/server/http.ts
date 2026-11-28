/**
 * The subset of Express 5 the worker uses, on Bun.serve.
 *
 * Routing (`get/post/put/patch/delete/all/use`, `:param` and `*splat` paths, mounted prefixes and sub-apps,
 * `next()` / `next(err)` / `next("route")`, four-argument error handlers, rejected promises forwarded as errors),
 * Node-shaped request and response objects (headers, status, json/send, streaming writes for SSE, 'finish' and
 * 'close' events, a per-request socket that closes when the client goes away), `json({ limit })` and `static(dir)`.
 *
 * Not ported: ETag/freshness (304s), `res.redirect`, `res.sendFile`, `req.is`/`accepts`, settings other than
 * `x-powered-by` (never sent anyway), and backpressure: `write()` always returns true and 'drain' never fires.
 */
import { logger } from "../../utils/logger.js";
import { EventEmitter } from "node:events";
import { STATUS_CODES, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { isIP } from "node:net";
import { parse as parseQueryString } from "node:querystring";
import { stat } from "node:fs/promises";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Server as BunServer } from "bun";

// ---------------------------------------------------------------------------
// Types

/** Express's ParsedQs shape; the parser is Express 5's default "simple" one (node:querystring). */
export interface ParsedQs {
  [key: string]: undefined | string | ParsedQs | (string | ParsedQs)[];
}
export type NextFunction = (err?: unknown) => void;
export type RequestHandler = (req: Request, res: Response, next: NextFunction) => unknown;
export type ErrorRequestHandler = (err: any, req: Request, res: Response, next: NextFunction) => unknown;
type Middleware = RequestHandler | ErrorRequestHandler | Application;
type HandlerArg<H> = H | readonly H[];
type PathArg = string | readonly string[];

interface MatchResult {
  matched: string;
  params: Record<string, any>;
}
type Matcher = (pathname: string) => MatchResult | null;

interface Layer {
  /** Upper-case method, "*" for `all`, null for `use` (prefix match). */
  method: string | null;
  match: Matcher;
  handlers: Middleware[];
}

// ---------------------------------------------------------------------------
// Socket

/**
 * Stands in for the connection: `remoteAddress`, and a 'close' event when the client disconnects or the
 * response is destroyed. Route code listens to it the way it listened to Bun's node:http socket.
 */
export class Socket extends EventEmitter {
  destroyed = false;
  constructor(
    readonly remoteAddress: string | undefined,
    readonly remotePort: number | undefined,
    readonly remoteFamily: string | undefined,
  ) {
    super();
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close", false);
    }
    return this;
  }
}

// ---------------------------------------------------------------------------
// Request

export class Request extends EventEmitter {
  readonly method: string;
  /** Path and query, relative to the current mount point (Express rewrites it while a mounted handler runs). */
  url: string;
  readonly originalUrl: string;
  baseUrl = "";
  params: Record<string, any> = {};
  query: ParsedQs;
  body: any = undefined;
  readonly headers: IncomingHttpHeaders;
  readonly socket: Socket;
  readonly httpVersion = "1.1";
  res: Response | undefined;
  app: Application | undefined;
  /** Set once a body parser has consumed the body (body-parser's flag). */
  _body = false;

  constructor(
    /** The Fetch request Bun.serve received; body parsers read from it. */
    readonly raw: globalThis.Request,
    socket: Socket,
  ) {
    super();
    this.method = raw.method;
    // Bun's request.url is absolute ("http://host/path?q"); Express sees the request target.
    const href = raw.url;
    const slash = href.indexOf("/", href.indexOf("://") + 3);
    this.url = this.originalUrl = slash === -1 ? "/" : href.slice(slash);
    const q = this.url.indexOf("?");
    this.query = (q === -1 ? {} : parseQueryString(this.url.slice(q + 1))) as ParsedQs;
    this.headers = raw.headers.toJSON() as IncomingHttpHeaders;
    this.socket = socket;
  }

  get connection(): Socket {
    return this.socket;
  }
  get path(): string {
    const q = this.url.indexOf("?");
    return q === -1 ? this.url : this.url.slice(0, q);
  }
  get ip(): string | undefined {
    return this.socket.remoteAddress;
  }
  get hostname(): string | undefined {
    const host = this.headers.host;
    if (!host) return undefined;
    const end = host.startsWith("[") ? host.indexOf("]") + 1 : host.indexOf(":");
    return end > 0 ? host.slice(0, end) : host;
  }
  get protocol(): string {
    return "http";
  }
  get secure(): boolean {
    return false;
  }
  get signal(): AbortSignal {
    return this.raw.signal;
  }

  get(name: string): string | undefined {
    const key = name.toLowerCase();
    const value =
      key === "referer" || key === "referrer" ? (this.headers.referer ?? this.headers.referrer) : this.headers[key];
    return Array.isArray(value) ? value.join(", ") : value;
  }
  header(name: string): string | undefined {
    return this.get(name);
  }
}

// ---------------------------------------------------------------------------
// Response

const encoder = new TextEncoder();
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const MIME_BY_TYPE: Record<string, string> = {
  json: "application/json",
  text: "text/plain",
  txt: "text/plain",
  html: "text/html",
  js: "text/javascript",
  css: "text/css",
  xml: "application/xml",
  bin: "application/octet-stream",
};

/** mime-types' contentType(): a bare extension becomes its type, and text types and JSON gain charset=utf-8. */
function contentType(type: string): string {
  let mime = type;
  if (!mime.includes("/")) {
    const ext = mime.replace(/^\./, "").toLowerCase();
    mime = MIME_BY_TYPE[ext] ?? (Bun.file(`x.${ext}`).type.split(";")[0] || "application/octet-stream");
  }
  if (/charset/i.test(mime)) return mime;
  const base = mime.split(";")[0].trim().toLowerCase();
  const utf8 =
    base.startsWith("text/") ||
    base === "application/json" ||
    base === "application/javascript" ||
    base.endsWith("+json");
  return utf8 ? `${mime}; charset=utf-8` : mime;
}

function toBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") return encoder.encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  return encoder.encode(String(chunk));
}

type Callback = (err?: Error | null) => void;
type HeaderValue = string | number | readonly string[];

export class Response extends EventEmitter {
  statusCode = 200;
  statusMessage = "";
  locals: Record<string, any> = Object.create(null);
  readonly req: Request;
  readonly socket: Socket;
  app: Application | undefined;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  /** Methods of the routes whose path matched an unanswered OPTIONS request (Express answers it with Allow). */
  readonly allowedMethods = new Set<string>();

  /** Lower-cased name → [name as set, value]. */
  private readonly headerMap = new Map<string, [string, HeaderValue]>();
  /** writeHead() locks the head without sending it, as in Node. */
  private headLocked = false;
  private delivered = false;
  private closed = false;
  private stream: ReadableStreamDefaultController<Uint8Array> | null = null;

  constructor(
    req: Request,
    private readonly deliver: (response: globalThis.Response) => void,
  ) {
    super();
    this.req = req;
    this.socket = req.socket;
  }

  get connection(): Socket {
    return this.socket;
  }
  get headersSent(): boolean {
    return this.headLocked || this.delivered;
  }
  get finished(): boolean {
    return this.writableEnded;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: HeaderValue): this {
    if (this.headersSent) {
      throw Object.assign(new Error("Cannot set headers after they are sent to the client"), {
        code: "ERR_HTTP_HEADERS_SENT",
      });
    }
    this.headerMap.set(name.toLowerCase(), [name, value]);
    return this;
  }
  getHeader(name: string): HeaderValue | undefined {
    return this.headerMap.get(name.toLowerCase())?.[1];
  }
  getHeaders(): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = Object.create(null);
    for (const [key, [, value]] of this.headerMap) out[key] = value as OutgoingHttpHeaders[string];
    return out;
  }
  getHeaderNames(): string[] {
    return [...this.headerMap.keys()];
  }
  hasHeader(name: string): boolean {
    return this.headerMap.has(name.toLowerCase());
  }
  removeHeader(name: string): void {
    if (this.headersSent) return;
    this.headerMap.delete(name.toLowerCase());
  }

  /** Express's res.set: a Content-Type goes through contentType() (it gains charset=utf-8). */
  set(field: string | Record<string, HeaderValue>, value?: HeaderValue): this {
    if (typeof field === "object") {
      for (const [key, val] of Object.entries(field)) this.set(key, val);
      return this;
    }
    let val: HeaderValue = Array.isArray(value) ? value.map(String) : String(value);
    if (field.toLowerCase() === "content-type" && typeof val === "string") val = contentType(val);
    return this.setHeader(field, val);
  }
  header(field: string | Record<string, HeaderValue>, value?: HeaderValue): this {
    return this.set(field, value);
  }
  get(field: string): string | undefined {
    const value = this.getHeader(field);
    return value === undefined ? undefined : Array.isArray(value) ? value.join(", ") : String(value);
  }
  append(field: string, value: string | readonly string[]): this {
    const prev = this.getHeader(field);
    const add = Array.isArray(value) ? value : [value as string];
    const next = prev === undefined ? add : [...(Array.isArray(prev) ? prev : [String(prev)]), ...add];
    return this.set(field, next.length === 1 ? next[0] : next);
  }
  type(type: string): this {
    return this.set("Content-Type", type);
  }
  contentType(type: string): this {
    return this.type(type);
  }

  json(body: unknown): this {
    const text = JSON.stringify(body);
    if (!this.hasHeader("content-type")) this.setHeader("Content-Type", "application/json; charset=utf-8");
    // Through this.send, so a wrapper installed on res.send (the request logger in middleware.ts) sees JSON too.
    return this.send(text);
  }

  /** Express 5's res.send: strings default to HTML, bytes to octet-stream, anything else goes through json(). */
  send(body?: unknown): this {
    let chunk = body;
    if (typeof chunk === "string") {
      const type = this.get("Content-Type");
      this.setHeader("Content-Type", type ? setCharset(type) : "text/html; charset=utf-8");
    } else if (chunk === null || chunk === undefined) {
      chunk = "";
    } else if (ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer) {
      if (!this.hasHeader("content-type")) this.setHeader("Content-Type", "application/octet-stream");
    } else {
      return this.json(chunk);
    }
    if (NULL_BODY_STATUSES.has(this.statusCode)) {
      this.removeHeader("Content-Type");
      this.removeHeader("Content-Length");
      this.removeHeader("Transfer-Encoding");
      chunk = "";
    }
    return this.end(chunk);
  }

  sendStatus(code: number): this {
    this.status(code).type("txt");
    return this.send(STATUS_CODES[code] ?? String(code));
  }

  writeHead(code: number, message?: string | OutgoingHttpHeaders, headers?: OutgoingHttpHeaders): this {
    const extra = typeof message === "object" ? message : headers;
    if (typeof message === "string") this.statusMessage = message;
    this.statusCode = code;
    for (const [name, value] of Object.entries(extra ?? {})) {
      if (value !== undefined) this.setHeader(name, value as HeaderValue);
    }
    this.headLocked = true;
    return this;
  }

  flushHeaders(): void {
    this.startStream();
  }

  write(chunk: unknown, encoding?: BufferEncoding | Callback, cb?: Callback): boolean {
    const callback = typeof encoding === "function" ? encoding : cb;
    // Node emits ERR_STREAM_WRITE_AFTER_END as an 'error' event; route code checks writableEnded first, so
    // this only refuses the write rather than raising an event nobody listens for.
    if (this.writableEnded || this.destroyed) return false;
    this.startStream();
    try {
      this.stream!.enqueue(toBytes(chunk));
    } catch {
      return false;
    }
    if (callback) queueMicrotask(() => callback(null));
    return true;
  }

  end(chunk?: unknown, encoding?: BufferEncoding | Callback, cb?: Callback): this {
    const callback = typeof chunk === "function" ? (chunk as Callback) : typeof encoding === "function" ? encoding : cb;
    const body = typeof chunk === "function" ? undefined : chunk;
    if (this.writableEnded || this.destroyed) return this;
    this.writableEnded = true;
    const noBody = this.req.method === "HEAD" || NULL_BODY_STATUSES.has(this.statusCode);
    if (this.stream) {
      try {
        if (body !== undefined && body !== null && body !== "" && !noBody) this.stream.enqueue(toBytes(body));
        this.stream.close();
      } catch {
        // The client already went away; abort() reports it.
      }
    } else {
      const payload =
        noBody || body === undefined || body === null ? null : body instanceof Blob ? body : toBytes(body);
      this.respond(payload);
    }
    setImmediate(() => {
      if (this.destroyed) return;
      this.writableFinished = true;
      this.emit("finish");
      callback?.(null);
      this.emitClose();
    });
    return this;
  }

  /**
   * Drop the connection: the body stream errors, so the client sees a reset; 'close' follows. The stream errors
   * with no reason because Bun prints an Error reason to stderr; `_err` is accepted for Node's signature only.
   */
  destroy(_err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.stream) {
      try {
        this.stream.error(undefined);
      } catch {
        // Already closed.
      }
    } else if (!this.delivered) {
      this.delivered = true;
      this.deliver(new globalThis.Response(new ReadableStream({ start: (c) => c.error(undefined) })));
    }
    this.req.socket.destroy();
    this.emitClose();
    return this;
  }

  /** The client disconnected (request signal aborted or the body stream was cancelled). */
  abort(): void {
    // Once end() handed Bun the whole body, a disconnect is the client hanging up afterwards, not an abort.
    if (this.closed || this.writableEnded) return;
    this.destroyed = true;
    this.req.emit("aborted");
    this.req.socket.destroy();
    this.emitClose();
  }

  private emitClose(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => {
      this.emit("close");
      this.req.emit("close");
    });
  }

  private buildHeaders(streaming: boolean): Headers {
    const headers = new Headers();
    for (const [key, [, value]] of this.headerMap) {
      // Bun frames the body itself; a stale length or hop-by-hop header would corrupt it.
      if (key === "connection" || key === "transfer-encoding" || key === "keep-alive") continue;
      if (streaming && key === "content-length") continue;
      if (Array.isArray(value)) for (const v of value) headers.append(key, String(v));
      else headers.set(key, String(value));
    }
    return headers;
  }

  private respond(body: Blob | Uint8Array | null): void {
    if (this.delivered) return;
    this.delivered = true;
    this.deliver(
      new globalThis.Response(body as BodyInit | null, {
        status: this.statusCode,
        statusText: this.statusMessage || undefined,
        headers: this.buildHeaders(false),
      }),
    );
  }

  private startStream(): void {
    if (this.stream || this.delivered) return;
    this.delivered = true;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stream = controller;
      },
      cancel: () => this.abort(),
    });
    this.deliver(
      new globalThis.Response(this.req.method === "HEAD" || NULL_BODY_STATUSES.has(this.statusCode) ? null : body, {
        status: this.statusCode,
        statusText: this.statusMessage || undefined,
        headers: this.buildHeaders(true),
      }),
    );
  }
}

function setCharset(type: string): string {
  return /;\s*charset=/i.test(type) ? type.replace(/charset=[^;]*/i, "charset=utf-8") : `${type}; charset=utf-8`;
}

// ---------------------------------------------------------------------------
// Errors

/** http-errors' shape: Express-style middleware and errorHandler read `status`. */
function httpError(status: number, message: string, props: Record<string, unknown> = {}, name?: string): Error {
  const err = Object.assign(new Error(message), { status, statusCode: status, expose: status < 500, ...props });
  if (name) err.name = name;
  return err;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** finalhandler: what an app answers when no handler did. */
function finalHandler(req: Request, res: Response): NextFunction {
  const allowed = res.allowedMethods;
  return (err?: unknown) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    let status = 404;
    let message = `Cannot ${req.method} ${encodeURI(req.originalUrl.split("?")[0])}`;
    if (err) {
      const e = err as { status?: unknown; statusCode?: unknown; stack?: string; message?: string };
      const code = typeof e.status === "number" ? e.status : typeof e.statusCode === "number" ? e.statusCode : 500;
      status = code >= 400 && code < 600 ? code : 500;
      message =
        process.env.NODE_ENV === "production" ? (STATUS_CODES[status] ?? String(status)) : (e.stack ?? String(err));
      if (status >= 500)
        logger.error("HTTP", "Unhandled route error", {}, err instanceof Error ? err : new Error(String(err)));
    } else if (req.method === "OPTIONS" && allowed.size > 0) {
      const allow = [...allowed].join(", ");
      res.statusCode = 200;
      res.setHeader("Allow", allow);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(allow);
      return;
    }
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.statusCode = status;
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>${escapeHtml(message).replace(/\n/g, "<br>").replace(/ {2}/g, " &nbsp;")}</pre>\n</body>\n</html>\n`,
    );
  };
}

// ---------------------------------------------------------------------------
// Paths (path-to-regexp v8 syntax as Express 5 uses it: case-insensitive, optional trailing slash)

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, `Failed to decode param '${value}'`, {}, "URIError");
  }
}

function compilePath(pattern: string, end: boolean): Matcher {
  const names: Array<{ name: string; splat: boolean }> = [];
  let source = "";
  const trimmed = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  for (let i = 0; i < trimmed.length;) {
    const ch = trimmed[i];
    const ident = /^[A-Za-z_$][\w$]*/.exec(trimmed.slice(i + 1));
    if ((ch === ":" || ch === "*") && ident) {
      names.push({ name: ident[0], splat: ch === "*" });
      source += ch === "*" ? "([\\s\\S]+?)" : "([^/]+?)";
      i += 1 + ident[0].length;
    } else if (ch === "{") {
      source += "(?:";
      i++;
    } else if (ch === "}") {
      source += ")?";
      i++;
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i++;
    }
  }
  const regexp = new RegExp(end ? `^${source}\\/?$` : `^${source}(?=\\/|$)`, "i");
  return (pathname) => {
    const m = regexp.exec(pathname);
    if (!m) return null;
    const params: Record<string, any> = {};
    names.forEach(({ name, splat }, index) => {
      const raw = m[index + 1];
      if (raw === undefined) return;
      // Express 5 hands a splat over as its decoded segments.
      params[name] = splat ? raw.split("/").map(decodeParam) : decodeParam(raw);
    });
    return { matched: m[0], params };
  };
}

function compilePaths(paths: PathArg, end: boolean): Matcher {
  const matchers = (typeof paths === "string" ? [paths] : [...paths]).map((p) => compilePath(p, end));
  return (pathname) => {
    for (const match of matchers) {
      const result = match(pathname);
      if (result) return result;
    }
    return null;
  };
}

// ---------------------------------------------------------------------------
// Application

export interface Application {
  (req: Request, res: Response, next: NextFunction): void;
  locals: Record<string, any>;
  settings: Record<string, unknown>;
  use(...handlers: HandlerArg<RequestHandler>[]): this;
  use(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  use(...handlers: HandlerArg<Middleware>[]): this;
  use(path: PathArg, ...handlers: HandlerArg<Middleware>[]): this;
  /** With one argument, Express's app.get reads a setting. */
  get(setting: string): any;
  get(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  post(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  put(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  patch(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  delete(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  head(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  options(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  all(path: PathArg, ...handlers: HandlerArg<RequestHandler>[]): this;
  set(setting: string, value: unknown): this;
  enable(setting: string): this;
  disable(setting: string): this;
  enabled(setting: string): boolean;
  disabled(setting: string): boolean;
  handle(req: Request, res: Response, done: NextFunction): void;
  /** Answer one Fetch request (what Bun.serve calls). */
  fetch(request: globalThis.Request, server?: BunServer<unknown>): Promise<globalThis.Response>;
  listen(port?: number, host?: string | (() => void), callback?: () => void): HttpServer;
}

function isPathArg(value: unknown): value is PathArg {
  return typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

function isErrorHandler(fn: Middleware): fn is ErrorRequestHandler {
  return fn.length === 4;
}

function createApplication(): Application {
  const layers: Layer[] = [];
  const settings: Record<string, unknown> = {};

  const app = function (req: Request, res: Response, next: NextFunction) {
    app.handle(req, res, next);
  } as Application;

  const route =
    (method: string) =>
    (paths: PathArg, ...handlers: HandlerArg<Middleware>[]) => {
      layers.push({ method, match: compilePaths(paths, true), handlers: handlers.flat() as Middleware[] });
      return app;
    };

  Object.assign(app, {
    locals: Object.create(null),
    settings,
    use(...args: unknown[]) {
      const paths: PathArg = isPathArg(args[0]) ? (args.shift() as PathArg) : "/";
      const match = compilePaths(paths, false);
      for (const handler of (args as HandlerArg<Middleware>[]).flat() as Middleware[]) {
        layers.push({ method: null, match, handlers: [handler] });
      }
      return app;
    },
    get(...args: unknown[]) {
      if (args.length === 1 && typeof args[0] === "string") return settings[args[0]];
      return route("GET")(args[0] as PathArg, ...(args.slice(1) as Middleware[]));
    },
    post: route("POST"),
    put: route("PUT"),
    patch: route("PATCH"),
    delete: route("DELETE"),
    head: route("HEAD"),
    options: route("OPTIONS"),
    all: route("*"),
    set(setting: string, value: unknown) {
      settings[setting] = value;
      return app;
    },
    enable: (setting: string) => app.set(setting, true),
    disable: (setting: string) => app.set(setting, false),
    enabled: (setting: string) => Boolean(settings[setting]),
    disabled: (setting: string) => !settings[setting],
    handle(req: Request, res: Response, done: NextFunction) {
      dispatch(layers, app, req, res, done);
    },
    fetch(request: globalThis.Request, server?: BunServer<unknown>) {
      return answer(app, request, server ?? null, null);
    },
    listen(port?: number, host?: string | (() => void), callback?: () => void) {
      return createServer(app).listen(port, host, callback);
    },
  });
  return app;
}

/** Express's router loop: walk the layers, rewriting req.url under a mounted prefix, until one answers. */
function dispatch(layers: Layer[], app: Application, req: Request, res: Response, done: NextFunction): void {
  const parentUrl = req.url;
  const parentBase = req.baseUrl;
  const parentApp = req.app;
  const allowed = res.allowedMethods;
  req.app = res.app = app;
  let index = 0;

  const restore = () => {
    req.url = parentUrl;
    req.baseUrl = parentBase;
  };
  const exit = (err?: unknown) => {
    restore();
    req.app = res.app = parentApp;
    done(err);
  };

  const next: NextFunction = (signal?: unknown) => {
    restore();
    if (signal === "router") return exit();
    let err = signal === "route" ? undefined : signal;
    const pathname = req.path;
    while (index < layers.length) {
      const layer = layers[index++];
      let match: MatchResult | null;
      try {
        match = layer.match(pathname);
      } catch (decodeError) {
        err = err || decodeError;
        continue;
      }
      if (!match) continue;
      if (layer.method !== null) {
        if (err) continue;
        const methodMatches =
          layer.method === "*" || layer.method === req.method || (req.method === "HEAD" && layer.method === "GET");
        if (!methodMatches) {
          if (req.method === "OPTIONS") {
            allowed.add(layer.method === "*" ? "GET" : layer.method);
            if (layer.method === "GET") allowed.add("HEAD");
          }
          continue;
        }
        req.params = match.params;
        runRoute(layer.handlers, req, res, next);
        return;
      }
      // A mounted layer: its handler sees the path below the prefix.
      req.params = match.params;
      if (match.matched !== "" && match.matched !== "/") {
        const rest = parentUrl.slice(match.matched.length);
        req.baseUrl = parentBase + match.matched;
        req.url = rest.startsWith("/") ? rest : `/${rest}`;
      }
      invoke(layer.handlers[0], err, req, res, next);
      return;
    }
    exit(err);
  };
  next();
}

/** The handlers of one route; `next("route")` (or exhausting them) moves on to the app's next layer. */
function runRoute(handlers: Middleware[], req: Request, res: Response, done: NextFunction): void {
  let index = 0;
  const next: NextFunction = (signal?: unknown) => {
    if (signal === "route" || signal === "router") return done(signal);
    if (index >= handlers.length) return done(signal);
    invoke(handlers[index++], signal, req, res, next);
  };
  next();
}

/** Call one handler in the right mode; a throw or a rejected promise becomes next(err), as in Express 5. */
function invoke(fn: Middleware, err: unknown, req: Request, res: Response, next: NextFunction): void {
  const errorMode = Boolean(err);
  if (errorMode !== isErrorHandler(fn)) {
    next(err);
    return;
  }
  try {
    const result = errorMode
      ? (fn as ErrorRequestHandler)(err, req, res, next)
      : (fn as RequestHandler)(req, res, next);
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      (result as PromiseLike<unknown>).then(undefined, (rejection) => next(rejection || new Error("Rejected promise")));
    }
  } catch (thrown) {
    next(thrown);
  }
}

/** Run one Fetch request through the app; resolves once the response head is ready. */
function answer(
  app: Application,
  request: globalThis.Request,
  server: BunServer<unknown> | null,
  open: Set<Response> | null,
): Promise<globalThis.Response> {
  const peer = server?.requestIP(request) ?? null;
  const socket = new Socket(peer?.address, peer?.port, peer?.family);
  const req = new Request(request, socket);
  return new Promise((resolve) => {
    const res = new Response(req, resolve);
    req.res = res;
    if (open) {
      open.add(res);
      res.once("close", () => open.delete(res));
    }
    request.signal.addEventListener("abort", () => res.abort(), { once: true });
    app.handle(req, res, finalHandler(req, res));
  });
}

// ---------------------------------------------------------------------------
// Server

/** The node:http Server surface Server.ts, GracefulShutdown and the tests use, over Bun.serve. */
export class HttpServer extends EventEmitter {
  private bun: BunServer<unknown> | null = null;
  private stopping: BunServer<unknown> | null = null;
  private readonly open = new Set<Response>();

  constructor(private readonly app: Application) {
    super();
  }

  get listening(): boolean {
    return this.bun !== null;
  }

  listen(port: number = 0, host?: string | (() => void), callback?: () => void): this {
    const cb = typeof host === "function" ? host : callback;
    const hostname = typeof host === "string" ? host : undefined;
    if (cb) this.once("listening", cb);
    try {
      this.bun = Bun.serve({
        port,
        hostname,
        // Bun's default 10 s idle timeout would cut SSE streams and long corpus calls; Node has none.
        idleTimeout: 0,
        fetch: (request, server) => answer(this.app, request, server, this.open),
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      process.nextTick(() => this.emit("error", Object.assign(err, { port, address: hostname })));
      return this;
    }
    process.nextTick(() => this.emit("listening"));
    return this;
  }

  address(): AddressInfo | null {
    const bun = this.bun;
    if (!bun) return null;
    const address = bun.hostname ?? "0.0.0.0";
    return { address, family: isIP(address) === 6 ? "IPv6" : "IPv4", port: bun.port ?? 0 };
  }

  /** Stop accepting; `callback` runs once every open response has ended (or ERR_SERVER_NOT_RUNNING). */
  close(callback?: (err?: Error) => void): this {
    const bun = this.bun;
    if (!bun) {
      const err = Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" });
      if (callback) process.nextTick(() => callback(err));
      return this;
    }
    this.bun = null;
    this.stopping = bun;
    void bun.stop(false).then(() => {
      if (this.stopping === bun) this.stopping = null;
      this.emit("close");
      callback?.();
    });
    return this;
  }

  /** Destroy every open response (their 'close' handlers run) and drop the connections. */
  closeAllConnections(): void {
    for (const res of [...this.open]) res.destroy();
    void (this.bun ?? this.stopping)?.stop(true);
  }

  closeIdleConnections(): void {
    // Bun closes idle keep-alive connections itself when it stops.
  }

  ref(): this {
    this.bun?.ref();
    return this;
  }
  unref(): this {
    this.bun?.unref();
    return this;
  }
}

export function createServer(app: Application): HttpServer {
  return new HttpServer(app);
}

// ---------------------------------------------------------------------------
// Body parsing: express.json()

function parseBytes(limit: number | string | undefined, fallback: number): number {
  if (typeof limit === "number") return limit;
  if (limit === undefined) return fallback;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(limit);
  if (!m) return fallback;
  const unit = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[(m[2] ?? "b").toLowerCase() as "b"];
  return Math.floor(Number(m[1]) * unit);
}

function tooLarge(limit: number, length?: number): Error {
  return httpError(
    413,
    "request entity too large",
    { type: "entity.too.large", limit, length, expected: length },
    "PayloadTooLargeError",
  );
}

/** raw-body: refuse a declared length over the limit before reading, and stop reading once past it. */
async function readBody(req: Request, limit: number): Promise<Buffer<ArrayBuffer>> {
  const length = Number(req.headers["content-length"]);
  if (Number.isFinite(length) && length > limit) throw tooLarge(limit, length);
  const stream = req.raw.body;
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      void reader.cancel().catch(() => {});
      throw tooLarge(limit, Number.isFinite(length) ? length : undefined);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function decodeContent(bytes: Buffer<ArrayBuffer>, encoding: string, limit: number): Uint8Array {
  let out: Uint8Array;
  if (encoding === "identity") out = bytes;
  else if (encoding === "gzip") out = Bun.gunzipSync(bytes);
  else if (encoding === "deflate") out = Bun.inflateSync(bytes);
  else if (encoding === "br") out = brotliDecompressSync(bytes);
  else throw httpError(415, `unsupported content encoding "${encoding}"`, { type: "encoding.unsupported", encoding });
  // body-parser's limit applies to the inflated body.
  if (out.byteLength > limit) throw tooLarge(limit);
  return out;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

export interface JsonOptions {
  /** Bytes, or a bytes string such as "1mb" (default 100kb). */
  limit?: number | string;
  /** Only objects and arrays (default true). */
  strict?: boolean;
}

/** body-parser's json(): parse application/json bodies into req.body; 400, 413 or 415 errors go to next(err). */
export function json(options: JsonOptions = {}): RequestHandler {
  const limit = parseBytes(options.limit, 100 * 1024);
  const strict = options.strict !== false;
  return (req, _res, next) => {
    if (req._body) return next();
    // type-is hasBody(): a body is announced by Transfer-Encoding or a Content-Length.
    const declared = req.headers["content-length"];
    if (req.headers["transfer-encoding"] === undefined && (declared === undefined || Number.isNaN(Number(declared)))) {
      return next();
    }
    const type = req.headers["content-type"] ?? "";
    const mime = type.split(";")[0].trim().toLowerCase();
    if (mime !== "application/json") return next();
    const charset = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(type)?.[1]?.toLowerCase() ?? "utf-8";
    if (!charset.startsWith("utf-")) {
      return next(
        httpError(
          415,
          `unsupported charset "${charset.toUpperCase()}"`,
          { charset, type: "charset.unsupported" },
          "UnsupportedMediaTypeError",
        ),
      );
    }
    const encoding = (req.headers["content-encoding"] ?? "identity").toLowerCase();
    req._body = true;
    readBody(req, limit)
      .then((bytes) => {
        const text = textDecoder.decode(decodeContent(bytes, encoding, limit));
        req.body = parseJson(text, strict);
        next();
      })
      .catch((err) => next(err));
  };
}

function parseJson(text: string, strict: boolean): unknown {
  if (text.length === 0) return {};
  const first = /^[\x20\x09\x0a\x0d]*(.)/.exec(text)?.[1];
  try {
    if (strict && first !== "{" && first !== "[") {
      throw new SyntaxError(`Unexpected token '${first ?? ""}', "${text.slice(0, 10)}" is not valid JSON`);
    }
    return JSON.parse(text);
  } catch (error) {
    throw Object.assign(error as SyntaxError, {
      status: 400,
      statusCode: 400,
      expose: true,
      type: "entity.parse.failed",
      body: text,
    });
  }
}

// ---------------------------------------------------------------------------
// Static files: express.static()

/**
 * serve-static with its defaults: GET/HEAD only, dotfiles ignored, a directory answers its index.html (redirecting
 * to the trailing slash first), and anything it cannot serve falls through to next().
 */
export function serveStatic(root: string): RequestHandler {
  const base = path.resolve(root);
  return async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let relative: string;
    try {
      relative = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    const segments = relative.split("/");
    if (relative.includes("\0") || segments.some((s) => s === ".." || (s.startsWith(".") && s.length > 1))) {
      return next();
    }
    let file = path.join(base, relative);
    if (file !== base && !file.startsWith(base + path.sep)) return next();
    let info = await stat(file).catch(() => null);
    if (info?.isDirectory()) {
      if (!req.path.endsWith("/")) {
        const location = `${req.originalUrl.split("?")[0]}/`;
        res
          .status(301)
          .set("Location", location)
          .type("html")
          .send(`Redirecting to ${escapeHtml(location)}`);
        return;
      }
      file = path.join(file, "index.html");
      info = await stat(file).catch(() => null);
    }
    if (!info?.isFile()) return next();
    const blob = Bun.file(file);
    if (!res.hasHeader("content-type"))
      res.setHeader("Content-Type", contentType(blob.type || "application/octet-stream"));
    res.setHeader("Cache-Control", "public, max-age=0");
    res.setHeader("Last-Modified", info.mtime.toUTCString());
    res.setHeader("Accept-Ranges", "bytes");
    res.status(200).end(blob);
  };
}

// ---------------------------------------------------------------------------
// The `express` default export

interface ExpressFactory {
  (): Application;
  json: typeof json;
  static: typeof serveStatic;
}

const express = createApplication as ExpressFactory;
express.json = json;
express.static = serveStatic;

type AppType = Application;
type NextType = NextFunction;
type HandlerType = RequestHandler;
type ErrorHandlerType = ErrorRequestHandler;
type RequestType = Request;
type ResponseType = Response;

// `express.Application`, `express.Request`, … as types, the way route modules name them.
declare namespace express {
  export type Application = AppType;
  export type NextFunction = NextType;
  export type RequestHandler = HandlerType;
  export type ErrorRequestHandler = ErrorHandlerType;
  export type Request = RequestType;
  export type Response = ResponseType;
}

export default express;
