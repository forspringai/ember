import type { Message } from "@ember/protocol";
import { setEventPolicy } from "../src/partner/events/policy";
import { pairsPolicy } from "../src/partner/pairs/policy";
import { expect, vi } from "vitest";
import { agentWithApp, mention, rpc, setUpAda, standInForTheInternet, type App } from "./partner-events-support";
import { as, joinMember, joinPartner } from "./partner-support";
import { api, connect, post, workspaceSql, type Session } from "./support";

// What the paired rooms' tests share: Ada (an administrator) with an agent, Bea (an ordinary member) with
// one, and Pat and Quinn, partners of different partner organisations, each with an agent, an app connected
// as each agent, and a pair of rooms for each partner.

export { mention };

export interface Agent {
  agent: Session;
  app: App;
}

export interface Pair {
  id: string;
  name: string;
  peopleRoomId: string;
  agentsRoomId: string;
}

/** The pair `name` that `administrator` makes of the people `members` (and themselves). */
export async function makePair(administrator: Session, name: string, members: Session[], agents: Agent[] = []): Promise<Pair> {
  const response = await api("/api/partner/pairs", { method: "POST", headers: as(administrator), body: JSON.stringify({ name, memberIds: members.map(({ user }) => user.id), agentIds: agents.map(({ agent }) => agent.user.id) }) });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { pair: Pair }).pair;
}

export async function world() {
  standInForTheInternet();
  setEventPolicy(pairsPolicy);
  const ada = await setUpAda();
  const bea = await joinMember("Bea Member");
  const pat = await joinPartner(ada, "Pat Partner");
  const quinn = await joinPartner(ada, "Quinn Partner");
  const cos: Agent = await agentWithApp(ada, ada, "Ada Agent", "read write private");
  const beaAgent: Agent = await agentWithApp(ada, bea, "Bea Agent", "read write private");
  const patAgent: Agent = await agentWithApp(ada, pat, "Pat Agent", "read write private");
  const quinnAgent: Agent = await agentWithApp(ada, quinn, "Quinn Agent", "read write private");
  // Partner A's pair holds Ada, Bea and Pat and their agents; partner B's holds Ada and Quinn and Quinn's agent
  // (Ada's agent may be in one of them only: the two partners share no room).
  const alpha = await makePair(ada, "Alpha", [ada, bea, pat], [cos, beaAgent, patAgent]);
  const beta = await makePair(ada, "Beta", [ada, quinn], [quinnAgent]);
  return { ada, bea, pat, quinn, cos, beaAgent, patAgent, quinnAgent, alpha, beta };
}

/** Whether `userId` is in room `roomId`. */
export const isIn = async (userId: string, roomId: string) => (await workspaceSql("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?", roomId, userId)).length > 0;

/** Who is in room `roomId`, by name. */
export async function membersOf(roomId: string): Promise<string[]> {
  const rows = (await workspaceSql("SELECT users.name FROM memberships JOIN users ON users.id = memberships.user_id WHERE memberships.room_id = ?", roomId)) as Array<{ name: string }>;
  return rows.map(({ name }) => name).toSorted();
}

/** `session` writes `body` in `room`, in the thread under `threadId` if one is given. */
export async function write(session: Session, room: string, body: string, threadId?: string): Promise<Message> {
  const client = await connect(room, session);
  try {
    if (threadId === undefined) return await post(client, body);
    const clientMessageId = crypto.randomUUID();
    client.send({ type: "message.create", clientMessageId, body, parentId: threadId, alsoSend: false });
    for (;;) {
      const { message } = await client.next("message.created");
      if (message.clientMessageId === clientMessageId) return message;
    }
  } finally {
    client.close();
  }
}

type Polled = { events: Array<{ name: string; data: Record<string, any>; cursor: string }>; cursor: string };

/** The cursor for "from now" of `name` for `app`. */
export async function startAt(app: App, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const answer = await rpc(app.token, "events/poll", { name, arguments: args, cursor: null });
  expect(answer.error).toBeUndefined();
  return answer.result.cursor as string;
}

/** What `app` is told of `name` after `cursor`, once at least `count` events are there, or after a wait for none. */
export async function eventsAfter(app: App, name: string, cursor: string, count = 1, args: Record<string, unknown> = {}): Promise<Polled> {
  let answer: Polled | undefined;
  await vi.waitFor(async () => {
    const asked = await rpc(app.token, "events/poll", { name, arguments: args, cursor });
    answer = asked.result as Polled;
    expect(answer.events.length).toBeGreaterThanOrEqual(count);
  });
  return answer!;
}

/**
 * What `app` is told of `name` after `cursor` once the log has surely caught up with what was written: `fence`
 * is something written after, that `fenceApp` is told of, which events are recorded in order to.
 */
export async function eventsOnceCaughtUp(app: App, name: string, cursor: string, fenceApp: App, fenceName: string, fenceCursor: string, args: Record<string, unknown> = {}): Promise<Polled> {
  await eventsAfter(fenceApp, fenceName, fenceCursor);
  return (await rpc(app.token, "events/poll", { name, arguments: args, cursor })).result as Polled;
}

/** What the tool `name` answers the app, called with `given`. */
export async function called(app: App, name: string, given: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
  const answer = await rpc(app.token, "tools/call", { name, arguments: given });
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  return { text: answer.result.content[0].text, isError: answer.result.isError };
}

/** What the pairs API answers `session` for `method` `path` with `body`, as status and JSON. */
export async function asked(session: Session, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await api(path, { method, headers: as(session), ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json().catch(() => ({})) };
}

/** `session` picks (or unpicks) `agent` for the pair `pair`. */
export const pick = (session: Session, pair: Pair, agent: Agent, picked = true) => asked(session, "PUT", `/api/partner/pairs/${pair.id}/agents/${agent.agent.user.id}`, { picked });
