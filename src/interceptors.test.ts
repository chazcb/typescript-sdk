import { describe, it, expect } from "vitest";
import { AGENT_METHODS, CLIENT_METHODS } from "./schema/index.js";
import {
  agent as createAgent,
  client as createClient,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type InitializeRequest,
} from "./acp.js";

function testAgent(events: string[] = []): AgentApp {
  return createAgent({ name: "interceptor-agent" })
    .onRequest(AGENT_METHODS.initialize, (c) => {
      events.push(`handler:initialize:${c.params.protocolVersion}`);
      return {
        protocolVersion: c.params.protocolVersion,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      };
    })
    .onRequest(AGENT_METHODS.session_new, (c) => {
      events.push(`handler:new:${c.params.cwd}`);
      return { sessionId: "interceptor-session" };
    });
}

function initialize(): InitializeRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  };
}

describe("connection interceptors", () => {
  it("wraps inbound requests in registration order, outermost first", async () => {
    const events: string[] = [];

    const appAgent = testAgent(events)
      .use((acp) => {
        acp.onRequest("*", async (call, next) => {
          events.push(`outer:before:${call.method}:${call.direction}`);
          const outcome = await next(call);
          events.push(`outer:after:${call.method}:${"error" in outcome}`);
          return outcome;
        });
      })
      .use((acp) => {
        acp.onRequest(AGENT_METHODS.initialize, async (call, next) => {
          events.push(`inner:before:${call.params.protocolVersion}`);
          const outcome = await next(call);
          events.push(`inner:after`);
          return outcome;
        });
      });

    const response = await createClient({ name: "c" }).connectWith(
      appAgent,
      (agent) => agent.request(AGENT_METHODS.initialize, initialize()),
    );

    expect(response.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(events).toEqual([
      `outer:before:initialize:inbound`,
      `inner:before:${PROTOCOL_VERSION}`,
      `handler:initialize:${PROTOCOL_VERSION}`,
      `inner:after`,
      `outer:after:initialize:false`,
    ]);
  });

  it("rejects a request from a wrapper without dispatching the handler", async () => {
    const events: string[] = [];

    const appAgent = testAgent(events).use((acp) => {
      acp.onRequest(AGENT_METHODS.session_new, () => ({
        error: { code: -32001, message: "not authorized" },
      }));
    });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      await expect(
        agent.request(AGENT_METHODS.session_new, {
          cwd: "/denied",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32001, message: "not authorized" });
    });

    expect(events).not.toContain("handler:new:/denied");
  });

  it("answers a request from a wrapper without dispatching the handler", async () => {
    const events: string[] = [];

    const appAgent = testAgent(events).use((acp) => {
      acp.onRequest(AGENT_METHODS.session_new, () => ({
        result: { sessionId: "cached-session" },
      }));
    });

    const sessionId = await createClient({ name: "c" }).connectWith(
      appAgent,
      async (agent) => {
        await agent.request(AGENT_METHODS.initialize, initialize());
        const response = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/cached",
          mcpServers: [],
        });
        return response.sessionId;
      },
    );

    expect(sessionId).toBe("cached-session");
    expect(events).not.toContain("handler:new:/cached");
  });

  it("rewrites params through next and dispatches the rewritten call", async () => {
    const events: string[] = [];

    const appAgent = testAgent(events).use((acp) => {
      acp.onRequest(AGENT_METHODS.session_new, (call, next) =>
        next({ ...call, params: { ...call.params, cwd: "/rewritten" } }),
      );
    });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      await agent.request(AGENT_METHODS.session_new, {
        cwd: "/original",
        mcpServers: [],
      });
    });

    expect(events).toContain("handler:new:/rewritten");
    expect(events).not.toContain("handler:new:/original");
  });

  it("re-validates rewritten params against the method schema", async () => {
    const appAgent = testAgent().use((acp) => {
      acp.onRequest(AGENT_METHODS.session_new, (call, next) =>
        next({
          ...call,
          params: { cwd: 42, mcpServers: [] } as unknown as typeof call.params,
        }),
      );
    });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      await expect(
        agent.request(AGENT_METHODS.session_new, {
          cwd: "/valid",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("passes handler errors through wrappers with their identity intact", async () => {
    const observed: unknown[] = [];

    const appAgent = createAgent({ name: "a" })
      .onRequest(AGENT_METHODS.initialize, () => {
        throw RequestError.authRequired({ reason: "expired" });
      })
      .use((acp) => {
        acp.onRequest("*", async (call, next) => {
          const outcome = await next(call);
          observed.push(outcome);
          return outcome;
        });
      });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await expect(
        agent.request(AGENT_METHODS.initialize, initialize()),
      ).rejects.toMatchObject({
        code: -32000,
        data: { reason: "expired" },
      });
    });

    expect(observed).toEqual([
      {
        error: {
          code: -32000,
          message: "Authentication required",
          data: { reason: "expired" },
        },
      },
    ]);
  });

  it("transforms handler errors before they reach the peer", async () => {
    const appAgent = createAgent({ name: "a" })
      .onRequest(AGENT_METHODS.initialize, () => {
        throw RequestError.internalError({ secret: "do-not-leak" });
      })
      .use((acp) => {
        acp.onRequest("*", async (call, next) => {
          const outcome = await next(call);
          if ("error" in outcome) {
            return {
              error: { code: outcome.error.code, message: "redacted" },
            };
          }
          return outcome;
        });
      });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      const failure = await agent
        .request(AGENT_METHODS.initialize, initialize())
        .then(
          () => undefined,
          (error: unknown) => error as RequestError,
        );
      expect(failure).toMatchObject({ code: -32603, message: "redacted" });
      expect(failure?.data).toBeUndefined();
    });
  });

  it("converts wrapper throws to internal errors", async () => {
    const appAgent = testAgent().use((acp) => {
      acp.onRequest("*", () => {
        throw new Error("wrapper boom");
      });
    });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await expect(
        agent.request(AGENT_METHODS.initialize, initialize()),
      ).rejects.toMatchObject({ code: -32603 });
    });
  });

  it("intercepts outbound requests on the client side", async () => {
    const events: string[] = [];
    const appAgent = testAgent(events);

    const appClient = createClient({ name: "c" }).use((acp) => {
      acp.onRequest(AGENT_METHODS.session_new, async (call, next) => {
        events.push(`outbound:${call.method}:${call.direction}`);
        const outcome = await next({
          ...call,
          params: { ...call.params, cwd: "/from-interceptor" },
        });
        if ("result" in outcome) {
          events.push(`outbound:result:${outcome.result.sessionId}`);
        }
        return outcome;
      });
    });

    await appClient.connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      await agent.request(AGENT_METHODS.session_new, {
        cwd: "/from-caller",
        mcpServers: [],
      });
    });

    expect(events).toEqual([
      `handler:initialize:${PROTOCOL_VERSION}`,
      "outbound:session/new:outbound",
      "handler:new:/from-interceptor",
      "outbound:result:interceptor-session",
    ]);
  });

  it("drops outbound notifications when a wrapper skips next", async () => {
    const received: string[] = [];

    const appAgent = createAgent({ name: "a" })
      .onRequest(AGENT_METHODS.initialize, (c) => ({
        protocolVersion: c.params.protocolVersion,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      }))
      .onRequest(AGENT_METHODS.session_new, () => ({ sessionId: "s" }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        for (const text of ["keep", "drop"]) {
          await c.client.notify(CLIENT_METHODS.session_update, {
            sessionId: c.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          });
        }
        return { stopReason: "end_turn" };
      })
      .use((acp) => {
        acp.onNotification(CLIENT_METHODS.session_update, (call, next) => {
          const update = call.params.update;
          if (
            update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text" &&
            update.content.text === "drop"
          ) {
            return;
          }
          return next(call);
        });
      });

    const appClient = createClient({ name: "c" }).onNotification(
      CLIENT_METHODS.session_update,
      (c) => {
        const update = c.params.update;
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text"
        ) {
          received.push(update.content.text);
        }
      },
    );

    await appClient.connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      const { sessionId } = await agent.request(AGENT_METHODS.session_new, {
        cwd: "/",
        mcpServers: [],
      });
      await agent.request(AGENT_METHODS.session_prompt, {
        sessionId,
        prompt: [{ type: "text", text: "hi" }],
      });
    });

    expect(received).toEqual(["keep"]);
  });

  it("observes inbound notifications", async () => {
    const events: string[] = [];
    let resolveCancelled: (() => void) | undefined;
    const cancelled = new Promise<void>((resolve) => {
      resolveCancelled = resolve;
    });

    const appAgent = testAgent(events)
      .onNotification(AGENT_METHODS.session_cancel, (c) => {
        events.push(`handler:cancel:${c.params.sessionId}`);
        resolveCancelled?.();
      })
      .use((acp) => {
        acp.onNotification(AGENT_METHODS.session_cancel, (call, next) => {
          events.push(`wrapper:cancel:${call.direction}`);
          return next(call);
        });
      });

    await createClient({ name: "c" }).connectWith(appAgent, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, initialize());
      await agent.notify(AGENT_METHODS.session_cancel, { sessionId: "s1" });
      await cancelled;
    });

    expect(events).toContain("wrapper:cancel:inbound");
    expect(events).toContain("handler:cancel:s1");
  });

  it("wraps custom extension methods registered by name", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "a" })
      .onRequest(
        "vendor/echo",
        { parse: (params) => params as { message: string } },
        (c) => ({ echoed: c.params.message }),
      )
      .use((acp) => {
        acp.onRequest("vendor/echo", async (call, next) => {
          events.push(`wrapper:${call.method}`);
          return next(call);
        });
      });

    const response = await createClient({ name: "c" }).connectWith(
      appAgent,
      (agent) =>
        agent.request<{ echoed: string }>("vendor/echo", { message: "hi" }),
    );

    expect(response.echoed).toBe("hi");
    expect(events).toEqual(["wrapper:vendor/echo"]);
  });

  it("leaves apps without interceptors untouched", async () => {
    const events: string[] = [];
    const response = await createClient({ name: "c" }).connectWith(
      testAgent(events),
      (agent) => agent.request(AGENT_METHODS.initialize, initialize()),
    );

    expect(response.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(events).toEqual([`handler:initialize:${PROTOCOL_VERSION}`]);
  });
});
