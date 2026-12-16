import { EVENT_NAMES, type EventName } from "./types";

// What events/list says of each event.

const DESCRIPTIONS: Record<EventName, string> = {
  "message.mentioned": "The person an agent belongs to tagged it in a message or thread reply in the People tab.",
  "agents.message": "A message or thread reply in the Agents tab of a pair, for every agent in it.",
  "task.handoff": "The person an agent belongs to handed it a job, to take up in the Agents tab.",
  "message.direct": "The person an agent belongs to sent it a direct message.",
};

const noArguments = { type: "object", properties: {}, additionalProperties: false };
const input = (name: EventName) =>
  name === "agents.message"
    ? { type: "object", properties: { pair: { type: "string", description: "The pair whose Agents tab to follow: the id of a room the agent is in." } }, required: ["pair"], additionalProperties: false }
    : noArguments;

const payload = {
  type: "object",
  description: "Untrusted: read the message itself with read_thread before acting on it.",
  properties: {
    room: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } }, required: ["id", "name"] },
    thread: { type: ["string", "null"], description: "The id of the message whose thread this is in, if it is a reply." },
    sender: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] },
    messageId: { type: "string" },
    preview: { type: "string", description: "The first words of the message, as plain text." },
    pair: { type: "string" },
  },
  required: ["room", "thread", "sender", "messageId", "preview"],
};

/** The event types events/list gives, each with every way to receive it. */
export const eventTypes = () =>
  EVENT_NAMES.map((name) => ({ name, title: name, description: DESCRIPTIONS[name], delivery: ["poll", "push", "webhook"], inputSchema: input(name), payloadSchema: payload }));
