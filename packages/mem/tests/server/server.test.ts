// Merged from 4 test files (error-handler.test.ts, ready-stream.test.ts, server.test.ts, shutdown-listener-race.test.ts); each keeps its own describe block.
import { describe, it, expect, mock, beforeEach, afterEach, spyOn, test } from "bun:test";
import { type Request, type Response, type NextFunction } from "../../src/services/server/http.js";
import { logger } from "../../src/utils/logger.js";
import { AppError, errorHandler, notFoundHandler } from "../../src/services/server/ErrorHandler.js";
import { type AddressInfo } from "node:net";
import http from "node:http";
import { Server, type ServerOptions } from "../../src/services/server/Server.js";
import { InitPhaseTracker } from "../../src/services/server/init-phase.js";
import { readSseEvents, type SseEvent } from "../../src/shared/sse-reader.js";
import { listenOnEphemeralPort } from "../helpers/ephemeral-port.js";
import { performGracefulShutdown } from "../../src/services/infrastructure/GracefulShutdown.js";
import { getSupervisor } from "../../src/supervisor/index.js";

describe("error-handler.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  describe("ErrorHandler", () => {
    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      mock.restore();
    });

    describe("errorHandler middleware", () => {
      let mockRequest: Partial<Request>;
      let mockResponse: Partial<Response>;
      let mockNext: NextFunction;
      let statusSpy: ReturnType<typeof mock>;
      let jsonSpy: ReturnType<typeof mock>;

      beforeEach(() => {
        statusSpy = mock(() => mockResponse);
        jsonSpy = mock(() => mockResponse);

        mockRequest = {
          method: "GET",
          path: "/api/test",
        };

        mockResponse = {
          status: statusSpy as unknown as Response["status"],
          json: jsonSpy as unknown as Response["json"],
        };

        mockNext = mock(() => {});
      });

      it("should handle AppError with custom status code", () => {
        const error = new AppError("Not found", 404, "NOT_FOUND");

        errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

        expect(statusSpy).toHaveBeenCalledWith(404);
        expect(jsonSpy).toHaveBeenCalled();

        const responseBody = jsonSpy.mock.calls[0][0];
        expect(responseBody.error).toBe("AppError");
        expect(responseBody.message).toBe("Not found");
        expect(responseBody.code).toBe("NOT_FOUND");
      });

      it("should handle AppError with details", () => {
        const details = { resourceId: "abc123" };
        const error = new AppError("Resource not found", 404, "RESOURCE_NOT_FOUND", details);

        errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

        const responseBody = jsonSpy.mock.calls[0][0];
        expect(responseBody.details).toEqual(details);
      });

      it("should handle generic Error with 500 status code", () => {
        const error = new Error("Something went wrong");

        errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

        expect(statusSpy).toHaveBeenCalledWith(500);

        const responseBody = jsonSpy.mock.calls[0][0];
        expect(responseBody.error).toBe("Error");
        expect(responseBody.message).toBe("Something went wrong");
        expect(responseBody.code).toBeUndefined();
        expect(responseBody.details).toBeUndefined();
      });

      it("should not call next after handling error", () => {
        const error = new AppError("Test error", 400);

        errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

        expect(mockNext).not.toHaveBeenCalled();
      });

      it("should handle AppError with default 500 status", () => {
        const error = new AppError("Server error");

        errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

        expect(statusSpy).toHaveBeenCalledWith(500);
      });
    });

    it("notFoundHandler returns the method and path in a structured 404", () => {
      const status = mock(() => response);
      const json = mock(() => response);
      const response = { status, json } as unknown as Response;

      notFoundHandler({ method: "POST", path: "/api/users" } as Request, response);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({
        error: "NotFound",
        message: "Cannot POST /api/users",
      });
    });
  });

  describe("errorHandler with express.json request-body errors", () => {
    it("answers 400 for malformed JSON and 413 for an oversized body instead of 500", async () => {
      const express = (await import("../../src/services/server/http.js")).default;
      const app = express();
      app.use(express.json({ limit: "1kb" }));
      app.post("/api/echo", (req, res) => {
        res.json(req.body);
      });
      app.use(errorHandler);
      const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
      const server = await new Promise<import("node:http").Server>((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("no listener");
        const post = (body: string) =>
          fetch(`http://127.0.0.1:${address.port}/api/echo`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });

        expect((await post('{"broken": ')).status).toBe(400);
        expect((await post(JSON.stringify({ text: "x".repeat(4096) }))).status).toBe(413);
        expect((await post('{"ok":true}')).status).toBe(200);
      } finally {
        errorSpy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});

describe("ready-stream.test.ts", () => {
  const PING_INTERVAL_MS = 40;

  function baseOptions(overrides: Partial<ServerOptions> = {}): ServerOptions {
    return {
      getInitializationComplete: () => false,
      getMcpReady: () => true,
      onShutdown: mock(() => Promise.resolve()),
      onRestart: mock(() => Promise.resolve()),
      workerPath: "/test/worker-service.cjs",
      getAiStatus: () => ({
        provider: "claude",
        authMethod: "cli",
        lastInteraction: null,
      }),
      readyStreamPingIntervalMs: PING_INTERVAL_MS,
      ...overrides,
    };
  }

  /** Reads raw lines and parsed events of GET /api/ready until the server ends it. */

  async function openReadyStream(port: number) {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/ready`, {
      signal: controller.signal,
    });
    const pings: number[] = [];
    const events: SseEvent[] = [];
    const done = (async () => {
      for await (const event of readSseEvents(response.body!, {
        onActivity: () => pings.push(Date.now()),
      })) {
        events.push(event);
      }
    })();
    return { response, events, pings, done, abort: () => controller.abort() };
  }

  const phasesOf = (events: SseEvent[]) => events.map((event) => JSON.parse(event.data).phase);

  const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  describe("GET /api/ready", () => {
    let server: Server;
    let port: number;
    let loggerSpies: ReturnType<typeof spyOn>[] = [];

    beforeEach(() => {
      loggerSpies = (["info", "debug", "warn", "error"] as const).map((level) =>
        spyOn(logger, level).mockImplementation(() => {}),
      );
    });

    afterEach(async () => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      // Same cleanup as server.test.ts: under Bun, close() after
      // closeAllConnections() can report ERR_SERVER_NOT_RUNNING.
      if (server?.getHttpServer()) await server.close().catch(() => {});
    });

    async function start(options: ServerOptions) {
      server = new Server(options);
      await server.listen(0, "127.0.0.1");
      port = (server.getHttpServer()!.address() as AddressInfo).port;
    }

    it("streams SSE headers and every phase in order, then ends after ready", async () => {
      const tracker = new InitPhaseTracker();
      await start(baseOptions({ initPhaseSource: tracker }));

      const stream = await openReadyStream(port);
      expect(stream.response.headers.get("content-type")).toContain("text/event-stream");
      expect(stream.response.headers.get("cache-control")).toBe("no-cache");
      await waitFor(() => stream.events.length === 1);

      tracker.setInitPhase("db_ready");
      tracker.setInitPhase("routes_ready");
      tracker.setInitPhase("ready");
      await stream.done;

      expect(stream.events.every((event) => event.event === "phase")).toBe(true);
      expect(phasesOf(stream.events)).toEqual(["starting", "db_ready", "routes_ready", "ready"]);
      const last = JSON.parse(stream.events[3].data);
      expect(last.pid).toBe(process.pid);
      expect(typeof last.version).toBe("string");
      expect(tracker.listenerCount()).toBe(0);
    });

    it("emits a ready worker's terminal phase immediately and closes", async () => {
      const tracker = new InitPhaseTracker();
      tracker.setInitPhase("ready");
      await start(baseOptions({ initPhaseSource: tracker }));

      const stream = await openReadyStream(port);
      await stream.done;
      expect(phasesOf(stream.events)).toEqual(["ready"]);
      expect(stream.pings).toHaveLength(0);
    });

    it("sends a ping comment on each interval while init is in progress", async () => {
      const tracker = new InitPhaseTracker();
      await start(baseOptions({ initPhaseSource: tracker }));

      const stream = await openReadyStream(port);
      await waitFor(() => stream.pings.length >= 3);
      const gaps = stream.pings.slice(1).map((at, index) => at - stream.pings[index]);
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(PING_INTERVAL_MS * 0.5);
        expect(gap).toBeLessThan(PING_INTERVAL_MS * 5);
      }
      tracker.setInitPhase("ready");
      await stream.done;
    });

    it("ends with failed{message} when background init dies", async () => {
      const tracker = new InitPhaseTracker();
      await start(baseOptions({ initPhaseSource: tracker }));

      const stream = await openReadyStream(port);
      await waitFor(() => stream.events.length === 1);
      tracker.setInitPhase("failed", "bun:sqlite exploded");
      await stream.done;

      const payloads = stream.events.map((event) => JSON.parse(event.data));
      expect(payloads.map((payload) => payload.phase)).toEqual(["starting", "failed"]);
      expect(payloads[1].message).toBe("bun:sqlite exploded");
      expect(tracker.listenerCount()).toBe(0);
    });

    it("drops the listener and the ping timer when the client disconnects", async () => {
      const tracker = new InitPhaseTracker();
      await start(baseOptions({ initPhaseSource: tracker }));

      // node:http so the disconnect is a real socket close (Bun's fetch abort
      // can leave the pooled connection open).
      const firstChunk = await new Promise<{
        request: http.ClientRequest;
        text: string;
      }>((resolve, reject) => {
        const request = http.get(`http://127.0.0.1:${port}/api/ready`, (response) => {
          response.once("data", (chunk) => resolve({ request, text: String(chunk) }));
        });
        request.on("error", reject);
      });
      expect(firstChunk.text).toContain('"phase":"starting"');
      expect(tracker.listenerCount()).toBe(1);

      firstChunk.request.destroy();
      await waitFor(() => tracker.listenerCount() === 0);
      // A later transition must not write to the closed response.
      tracker.setInitPhase("ready");
    });

    it("without a phase source, derives ready/starting from getInitializationComplete and re-checks on each ping", async () => {
      let initialized = false;
      await start(baseOptions({ getInitializationComplete: () => initialized }));

      const stream = await openReadyStream(port);
      await waitFor(() => stream.events.length === 1);
      initialized = true;
      await stream.done;
      expect(phasesOf(stream.events)).toEqual(["starting", "ready"]);
    });
  });
});

describe("server.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  describe("Server", () => {
    let server: Server;
    let mockOptions: ServerOptions;

    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];

      mockOptions = {
        getInitializationComplete: () => true,
        getMcpReady: () => true,
        onShutdown: mock(() => Promise.resolve()),
        onRestart: mock(() => Promise.resolve()),
        workerPath: "/test/worker-service.cjs",
        getAiStatus: () => ({
          provider: "claude",
          authMethod: "cli",
          lastInteraction: null,
        }),
      };
    });

    afterEach(async () => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      if (server && server.getHttpServer()) {
        try {
          await server.close();
        } catch {
          // Ignore errors on cleanup
        }
      }
      mock.restore();
    });

    describe("constructor", () => {
      it("should register pre-body-parser routes before normal middleware", async () => {
        server = new Server({
          ...mockOptions,
          preBodyParserRoutes: [
            {
              setupRoutes(app) {
                app.post("/api/auth/*splat", (req, res) => {
                  res.json({
                    bodyParsed: req.body !== undefined,
                  });
                });
              },
            },
          ],
        });

        const testPort = await listenOnEphemeralPort(server);

        const response = await fetch(`http://127.0.0.1:${testPort}/api/auth/session`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost:37777",
          },
          body: JSON.stringify({ ok: true }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:37777");

        const body = await response.json();
        expect(body.bodyParsed).toBe(false);
      });
    });

    describe("listen", () => {
      it("should reject if port is already in use", async () => {
        server = new Server(mockOptions);
        const server2 = new Server(mockOptions);

        const testPort = await listenOnEphemeralPort(server);

        await expect(server2.listen(testPort, "127.0.0.1")).rejects.toThrow();

        // #3380 — a failed bind must never leave a non-listening handle behind
        // for graceful shutdown to trip on.
        expect(server2.getHttpServer()).toBeNull();
      });
    });

    describe("close", () => {
      it("should handle close when server not started", async () => {
        server = new Server(mockOptions);

        await expect(server.close()).resolves.toBeUndefined();
      });

      it("should allow starting a new server on same port after close", async () => {
        server = new Server(mockOptions);
        const testPort = await listenOnEphemeralPort(server);

        try {
          await server.close();
        } catch (e: any) {
          if (e.code !== "ERR_SERVER_NOT_RUNNING") {
            throw e;
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 100));

        const server2 = new Server(mockOptions);
        await server2.listen(testPort, "127.0.0.1");

        expect(server2.getHttpServer()!.listening).toBe(true);

        try {
          await server2.close();
        } catch {
          // Ignore cleanup errors
        }
      });
    });

    describe("getHttpServer", () => {
      it("should return null before listen", () => {
        server = new Server(mockOptions);

        expect(server.getHttpServer()).toBeNull();
      });

      it("should return http.Server after listen", async () => {
        server = new Server(mockOptions);
        await listenOnEphemeralPort(server);

        const httpServer = server.getHttpServer();
        expect(httpServer).not.toBeNull();
        expect(httpServer!.listening).toBe(true);
      });
    });

    describe("health endpoint", () => {
      it("should return healthy status, readiness, platform and pid", async () => {
        server = new Server(mockOptions);
        const testPort = await listenOnEphemeralPort(server);
        const response = await fetch(`http://127.0.0.1:${testPort}/api/health`);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.status).toBe("ok");
        expect(body.initialized).toBe(true);
        expect(body.mcpReady).toBe(true);
        expect(typeof body.platform).toBe("string");
        expect(body.pid).toBeDefined();
        expect(typeof body.pid).toBe("number");
      });

      it("should reflect initialization state changes", async () => {
        let isInitialized = false;
        const dynamicOptions: ServerOptions = {
          getInitializationComplete: () => isInitialized,
          getMcpReady: () => true,
          onShutdown: mock(() => Promise.resolve()),
          onRestart: mock(() => Promise.resolve()),
          workerPath: "/test/worker-service.cjs",
          getAiStatus: () => ({
            provider: "claude",
            authMethod: "cli",
            lastInteraction: null,
          }),
        };

        server = new Server(dynamicOptions);
        const testPort = await listenOnEphemeralPort(server);

        let response = await fetch(`http://127.0.0.1:${testPort}/api/health`);
        let body = await response.json();
        expect(body.initialized).toBe(false);

        isInitialized = true;

        response = await fetch(`http://127.0.0.1:${testPort}/api/health`);
        body = await response.json();
        expect(body.initialized).toBe(true);
      });

      it("publishes the dependency label, not a recorded message that quotes a path", async () => {
        const dependencyHealth = {
          degraded: true,
          statuses: [
            {
              dependency: "claude_cli" as const,
              kind: "setup_required" as const,
              message: "Claude executable not found at /home/node/.local/bin/claude (CLAUDE_CODE_PATH)",
              remediation: "Install or update Claude Code CLI, then restart claude-mem.",
              executablePath: "/home/node/.local/bin/claude",
              executableFingerprint: "abc123",
              recordedAtMs: 1,
            },
          ],
        };
        server = new Server({
          ...mockOptions,
          getDependencyHealth: () => dependencyHealth,
        });
        const testPort = await listenOnEphemeralPort(server);

        const probe = await (await fetch(`http://127.0.0.1:${testPort}/api/health`)).json();
        expect(probe.dependencies.degraded).toBe(true);
        expect(probe.dependencies.statuses[0]).toMatchObject({
          dependency: "claude_cli",
          kind: "setup_required",
          message: "Claude CLI setup required",
        });
        expect(JSON.stringify(probe)).not.toContain("/home/node");

        // `claude-mem doctor` reads the recorded message here for its remediation row.
        const doctor = await (await fetch(`http://127.0.0.1:${testPort}/api/admin/doctor`)).json();
        expect(doctor.health.dependencies.statuses[0].message).toBe(dependencyHealth.statuses[0].message);
      });
    });

    describe("readiness endpoint", () => {
      it("should return 200 when initialized", async () => {
        server = new Server(mockOptions);
        const testPort = await listenOnEphemeralPort(server);

        const response = await fetch(`http://127.0.0.1:${testPort}/api/readiness`);

        expect(response.status).toBe(200);

        const body = await response.json();
        expect(body.status).toBe("ready");
        expect(body.mcpReady).toBe(true);
      });

      it("should return 503 when not initialized", async () => {
        const uninitializedOptions: ServerOptions = {
          getInitializationComplete: () => false,
          getMcpReady: () => false,
          onShutdown: mock(() => Promise.resolve()),
          onRestart: mock(() => Promise.resolve()),
          workerPath: "/test/worker-service.cjs",
          getAiStatus: () => ({
            provider: "claude",
            authMethod: "cli",
            lastInteraction: null,
          }),
        };

        server = new Server(uninitializedOptions);
        const testPort = await listenOnEphemeralPort(server);

        const response = await fetch(`http://127.0.0.1:${testPort}/api/readiness`);

        expect(response.status).toBe(503);

        const body = await response.json();
        expect(body.status).toBe("initializing");
        expect(body.message).toContain("initializing");
      });
    });

    describe("version endpoint", () => {
      it("should return 200 with version", async () => {
        server = new Server(mockOptions);
        const testPort = await listenOnEphemeralPort(server);

        const response = await fetch(`http://127.0.0.1:${testPort}/api/version`);

        expect(response.status).toBe(200);

        const body = await response.json();
        expect(body.version).toBeDefined();
        expect(typeof body.version).toBe("string");
      });
    });

    describe("404 handling", () => {
      it("should return 404 for unknown routes after finalizeRoutes", async () => {
        server = new Server(mockOptions);
        server.finalizeRoutes();

        const testPort = await listenOnEphemeralPort(server);

        const response = await fetch(`http://127.0.0.1:${testPort}/api/nonexistent`);

        expect(response.status).toBe(404);

        const body = await response.json();
        expect(body.error).toBe("NotFound");
      });

      // A route mounted after the terminal 404 handler could never be reached.
      it("refuses to register routes after finalizeRoutes", () => {
        server = new Server(mockOptions);
        server.finalizeRoutes();
        class LateRoutes {
          setupRoutes(): void {}
        }
        expect(() => server.registerRoutes(new LateRoutes())).toThrow(/LateRoutes after finalizeRoutes/);
      });

      it("refuses a second finalizeRoutes call", () => {
        server = new Server(mockOptions);
        expect(server.routesFinalized).toBe(false);
        server.finalizeRoutes();
        expect(server.routesFinalized).toBe(true);
        expect(() => server.finalizeRoutes()).toThrow(/already called/);
      });
    });

    describe("request activity (idle exit)", () => {
      const until = async (condition: () => boolean): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      };

      it("counts an open request until its response finishes, and settles it exactly once", async () => {
        server = new Server(mockOptions);
        let finishHeldRequest!: () => void;
        const heldRequestMayFinish = new Promise<void>((resolve) => {
          finishHeldRequest = resolve;
        });
        server.registerRoutes({
          setupRoutes(app) {
            app.get("/test/held", async (_req, res) => {
              res.write("started;");
              await heldRequestMayFinish;
              res.end("done");
            });
          },
        });
        const testPort = await listenOnEphemeralPort(server);
        expect(server.getInFlightRequestCount()).toBe(0);
        expect(server.getLastRequestAt()).toBeNull();

        const response = await fetch(`http://127.0.0.1:${testPort}/test/held`);
        expect(server.getInFlightRequestCount()).toBe(1);
        const startedAt = server.getLastRequestAt();
        expect(startedAt).not.toBeNull();

        finishHeldRequest();
        expect(await response.text()).toBe("started;done");
        await until(() => server.getInFlightRequestCount() === 0);
        // 'finish', then 'close', then the socket's 'close' may all follow: one decrement, never below 0.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(server.getInFlightRequestCount()).toBe(0);
        expect(server.getLastRequestAt()!).toBeGreaterThanOrEqual(startedAt!);
      });

      it("settles a streaming request when its client disconnects, like a closed viewer tab", async () => {
        server = new Server(mockOptions);
        server.registerRoutes({
          setupRoutes(app) {
            app.get("/test/stream", (_req, res) => {
              res.setHeader("Content-Type", "text/event-stream");
              res.flushHeaders();
              res.write(": ping\n\n"); // never ends, like the viewer's /stream
            });
          },
        });
        const testPort = await listenOnEphemeralPort(server);
        const controller = new AbortController();
        const response = await fetch(`http://127.0.0.1:${testPort}/test/stream`, {
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        expect(server.getInFlightRequestCount()).toBe(1);

        controller.abort();
        await until(() => server.getInFlightRequestCount() === 0);
        expect(server.getInFlightRequestCount()).toBe(0);
      });

      it("settles every request on a reused keep-alive connection", async () => {
        server = new Server(mockOptions);
        const testPort = await listenOnEphemeralPort(server);
        for (let request = 0; request < 3; request++) {
          const response = await fetch(`http://127.0.0.1:${testPort}/api/health`);
          expect(response.status).toBe(200);
          await response.text();
        }
        await until(() => server.getInFlightRequestCount() === 0);
        expect(server.getInFlightRequestCount()).toBe(0);
        expect(server.getLastRequestAt()).not.toBeNull();
      });
    });
  });
});

describe("shutdown-listener-race.test.ts", () => {
  test.each(["server", "worker"] as const)(
    "%s shutdown refuses new streams while draining connections",
    async (runtime) => {
      const server = new Server({
        getInitializationComplete: () => true,
        getMcpReady: () => true,
        onShutdown: async () => {},
        onRestart: async () => {},
        workerPath: "",
        getAiStatus: () => ({
          provider: "disabled",
          authMethod: "api-key",
          lastInteraction: null,
        }),
      });
      let accepted = 0;
      server.registerRoutes({
        setupRoutes(app) {
          app.get("/held-stream", (_req, res) => {
            accepted++;
            res.setHeader("Content-Type", "text/event-stream");
            res.write(": open\n\n");
          });
        },
      });
      await server.listen(0, "127.0.0.1");
      const listener = server.getHttpServer()!;
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("no test port");
      const url = `http://127.0.0.1:${address.port}/held-stream`;
      const controller = new AbortController();
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const supervisor = spyOn(getSupervisor(), "stop").mockResolvedValue(undefined);
      let closing: Promise<void> | undefined;
      try {
        // Keep one real HTTP response open before shutdown; neither path may wait
        // for its client to cooperate. Select the Windows close-delay branch only
        // after the native listener has bound on the actual host.
        const before = await fetch(url, { signal: controller.signal });
        expect(before.status).toBe(200);
        Object.defineProperty(process, "platform", {
          value: "win32",
          configurable: true,
        });
        closing =
          runtime === "server"
            ? server.close()
            : performGracefulShutdown({
                server: listener,
                sessionManager: { async shutdownAll() {} },
              });
        const late = await fetch(url, { signal: controller.signal }).then(
          () => "accepted",
          () => "refused",
        );
        expect(late).toBe("refused");
        expect(accepted).toBe(1);
        await closing;
        expect(listener.listening).toBe(false);
      } finally {
        controller.abort();
        try {
          await closing;
        } finally {
          Object.defineProperty(process, "platform", platform);
          supervisor.mockRestore();
        }
      }
    },
  );
});
