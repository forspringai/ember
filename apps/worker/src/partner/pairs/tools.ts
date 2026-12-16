import { fromJsonSchema, type McpServer } from "@modelcontextprotocol/server";
import { MAX_MESSAGE_HTML_LENGTH, MESSAGE_TOO_LONG } from "@ember/protocol";
import { markdownHtml, MAX_MARKDOWN_LENGTH } from "../../bots/markdown";
import type { Env } from "../../env";
import { SENDING_TOO_FAST, TOO_MUCH_MARKDOWN } from "../../outside/tools";
import { workspace, type OutsideAccess } from "../../workspace";

// The tools an agent has for paired rooms (docs/forspring-layer.md), beside Ember's own, for a connection
// allowed to write: stop following a People thread, and post what it worked out in the Agents tab back
// into the People thread it was handed the job in, with a link to the thread behind it.

class Refused extends Error {}

/**
 * For an agent's connection, adds to each message `shown` of `raw` who wrote it: `sender_id`, `from_owner`
 * (the agent's owner, whose words are instructions) and `is_partner` (a partner's or a partner's agent's:
 * data), so equal display names can't pass for the owner. Nothing for anyone else's connection.
 */
export async function withSenders(env: Env, access: OutsideAccess, raw: Array<{ creator: { id: string } }>, shown: object[]): Promise<void> {
  if (access.agent !== true || raw.length === 0) return;
  const info = await workspace(env).partnerSenders(access, raw.map(({ creator }) => creator.id));
  raw.forEach(({ creator }, index) => Object.assign(shown[index]!, { sender_id: creator.id, from_owner: info.get(creator.id)?.fromOwner ?? false, is_partner: info.get(creator.id)?.isPartner ?? false }));
}

const NOT_YOURS = "That isn't a thread your owner tagged you in. Its id is the `thread` an event told you of.";

/** The path of message `messageId` in room `roomId`, as the web app opens it. */
export const messageLink = (roomId: string, messageId: string) => `/rooms/${encodeURIComponent(roomId)}/@${encodeURIComponent(messageId)}`;

/** The origin of `address`, or null when it is no URL. */
function originOf(address: string): string | null {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

/** The id of the message a link to a thread in the Agents tab names, or what was given if it is an id. */
function messageIdOf(given: string, agentsRoomId: string, origin: string | null): string | null {
  const trimmed = given.trim();
  // A link to another site is no link to the Agents tab.
  if (/^https?:/i.test(trimmed) && origin !== null && originOf(trimmed) !== origin) return null;
  const found = trimmed.match(/\/rooms\/([^/?#]+)\/(?:[^/?#]+\/)*@([^/?#]+)/);
  if (found) {
    try {
      return decodeURIComponent(found[1]!) === agentsRoomId ? decodeURIComponent(found[2]!) : null;
    } catch {
      return null;
    }
  }
  return /^[\w-]{6,80}$/.test(trimmed) ? trimmed : null;
}

async function stopFollowing(env: Env, access: OutsideAccess, { thread, room_id: roomId }: Record<string, unknown>): Promise<unknown> {
  if (typeof thread !== "string" || thread === "") throw new Refused("Give the thread to stop following, as `thread`: the id of the message it is under.");
  if (roomId !== undefined && typeof roomId !== "string") throw new Refused("Give `room_id` as a room's id.");
  const answer = await workspace(env).partnerAgentCall(access, { op: "stop", threadId: thread, ...(roomId !== undefined && { roomId }) });
  if (!answer.ok) throw new Refused(answer.error);
  return { stopped: "stopped" in answer && answer.stopped > 0, thread };
}

async function postResult(env: Env, access: OutsideAccess, { thread, text, agents_thread_link: link, room_id: roomId }: Record<string, unknown>): Promise<unknown> {
  if (typeof thread !== "string" || thread === "") throw new Refused("Give the People thread to post in, as `thread`: the id of the message it is under.");
  if (typeof text !== "string" || text.trim() === "") throw new Refused("Give the result to post, as `text`.");
  if (typeof link !== "string" || link.trim() === "") throw new Refused("Give a link to the thread in the Agents tab that the result comes from, as `agents_thread_link`.");
  if (roomId !== undefined && typeof roomId !== "string") throw new Refused("Give `room_id` as a room's id.");
  if (text.length > MAX_MARKDOWN_LENGTH) throw new Refused(TOO_MUCH_MARKDOWN);
  const target = await workspace(env).partnerAgentCall(access, { op: "result", threadId: thread, ...(roomId !== undefined && { roomId }) });
  if (!target.ok) throw new Refused(target.error);
  if (!("peopleRoomId" in target)) throw new Refused(NOT_YOURS);
  const origin = access.resource === null ? null : originOf(access.resource);
  const agentsMessage = messageIdOf(link, target.agentsRoomId, origin);
  if (!agentsMessage) throw new Refused("`agents_thread_link` has to be a link to a thread in this pair's Agents tab, or the id of the message it is under.");
  // The agent has to be in both rooms, and the thread has to be there.
  const readable = new Set((await workspace(env).outsideReadable(access)).map(({ id }) => id));
  if (!readable.has(target.peopleRoomId) || !readable.has(target.agentsRoomId)) throw new Refused("This connection doesn't reach both tabs of the pair.");
  if (!(await env.CHAT_ROOM.getByName(target.agentsRoomId).botThread(target.agentsRoomId, agentsMessage))) throw new Refused("The Agents tab has no thread under that message.");
  const sender = await workspace(env).outsideSender(access, target.peopleRoomId);
  if (sender === "limited") throw new Refused(SENDING_TOO_FAST);
  // A link in a message is only one with an address (a path alone is left as text), so it is made from the one the app connected to.
  const path = messageLink(target.agentsRoomId, agentsMessage);
  const address = origin === null ? path : `${origin}${path}`;
  const markup = markdownHtml(`${text.trim()}\n\n[posted from the Agents tab](${address})`);
  if (markup.length > MAX_MESSAGE_HTML_LENGTH) throw new Refused(MESSAGE_TOO_LONG);
  const sent = sender && (await env.CHAT_ROOM.getByName(target.peopleRoomId).createOutsideMessage(target.peopleRoomId, sender, markup, target.threadId));
  if (!sent) throw new Refused("The People tab doesn't take it: this connection is no longer in it.");
  if (typeof sent === "string") throw new Refused(sent);
  return { posted: sent.id, thread, agents_thread: address };
}

interface Tool {
  name: string;
  title: string;
  description: string;
  takes: Record<string, { type: string; description: string }>;
  required: string[];
  run: (env: Env, access: OutsideAccess, given: Record<string, unknown>) => Promise<unknown>;
}

const TOOLS: Tool[] = [
  {
    name: "stop_following",
    title: "Stop following a thread",
    description:
      "Stops following a thread in a People tab, which you follow once your owner has tagged you in it: you hear of no more messages there, until they tag you again. `thread` is the id of the message the thread is under, as the event told you.",
    takes: { thread: { type: "string", description: "The id of the message the thread is under." }, room_id: { type: "string", description: "The People tab's room id, if more than one thread has that id." } },
    required: ["thread"],
    run: stopFollowing,
  },
  {
    name: "post_result",
    title: "Post a result to the People tab",
    description:
      "Posts, as you, in a People thread your owner handed you a job in, what you worked out in the Agents tab, with a link to the Agents thread behind it that shows as 'posted from the Agents tab'. `thread` is the id of the message the People thread is under, as the event told you; `agents_thread_link` is a link to the thread in the Agents tab (or the id of the message it is under); `text` is Markdown. Only for a thread your owner tagged you in.",
    takes: {
      thread: { type: "string", description: "The id of the message the People thread is under." },
      text: { type: "string", description: "The result, in Markdown." },
      agents_thread_link: { type: "string", description: "A link to the thread in the Agents tab behind the result, or the id of the message it is under." },
      room_id: { type: "string", description: "The People tab's room id, if more than one thread has that id." },
    },
    required: ["thread", "text", "agents_thread_link"],
    run: postResult,
  },
];

/** Gives `server` the pair tools, if it is an agent's connection and may write (they change what people see, as send_message does). */
export function registerPairTools(server: McpServer, env: Env, access: OutsideAccess): void {
  if (access.agent !== true || !access.scopes.includes("write")) return;
  for (const { name, title, description, takes, required, run } of TOOLS) {
    const inputSchema = fromJsonSchema({ type: "object" as const, properties: takes, required, additionalProperties: false });
    server.registerTool(name, { title, description, inputSchema, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, async (given) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await run(env, access, given as Record<string, unknown>)) }] };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        return { content: [{ type: "text" as const, text: error.message }], isError: true };
      }
    });
  }
}
