import { describe, expect, it } from "vitest";
import { methodOf, requestLine } from "../src/outside/endpoint";

// The one line kept of each request an AI app makes at `/mcp`: its method, the status and how long it took.
// Nothing of the body, the token or the arguments is ever kept.

const post = (body: string, headers: Record<string, string> = {}) => new Request("https://chat.example/mcp", { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });

describe("methodOf", () => {
  it("names the method of a call, and leaves the request readable for the answer", async () => {
    const request = post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }));
    expect(await methodOf(request)).toBe("server/discover");
    expect(request.bodyUsed).toBe(false);
    expect(await request.json()).toMatchObject({ method: "server/discover" });
  });

  it("names tools/call without its arguments", async () => {
    expect(await methodOf(post(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_room", arguments: { secret: "hunter2" } } })))).toBe("tools/call");
  });

  it("says none for a GET, a body that isn't JSON, or a call without a method", async () => {
    expect(await methodOf(new Request("https://chat.example/mcp"))).toBe("none");
    expect(await methodOf(post("not json"))).toBe("none");
    expect(await methodOf(post(JSON.stringify({ jsonrpc: "2.0", id: 3 })))).toBe("none");
    expect(await methodOf(post(JSON.stringify({ method: 7 })))).toBe("none");
  });

  it("says batch for a list of calls, and other for a name that isn't a plain method name", async () => {
    expect(await methodOf(post(JSON.stringify([{ method: "ping" }, { method: "tools/list" }])))).toBe("batch");
    expect(await methodOf(post(JSON.stringify({ method: "Bearer abc def" })))).toBe("other");
    expect(await methodOf(post(JSON.stringify({ method: "x".repeat(200) })))).toBe("other");
  });
});

describe("requestLine", () => {
  it("is method, status and milliseconds, and nothing else", () => {
    expect(requestLine("server/discover", 200, 12)).toBe("mcp method=server/discover status=200 ms=12");
    expect(requestLine("tools/call", 500, 3)).toBe("mcp method=tools/call status=500 ms=3");
  });
});
