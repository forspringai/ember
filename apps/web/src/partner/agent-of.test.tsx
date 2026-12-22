import type { DirectoryUser, Message } from "@ember/protocol";
import { bodyFromPlainText, displayBody } from "@ember/richtext/dom";
import { mentionPromptItem } from "@ember/richtext";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeopleContext } from "@/hooks/use-directory";
import { MessageBody } from "@/components/workspace/message-body";
import { MessageItem } from "@/components/workspace/message-item";
import { NewDirectDialog } from "@/components/workspace/new-direct-dialog";
import { PeopleList } from "@/components/workspace/people-list";
import { AvatarLink, UserAvatar } from "@/components/workspace/user-avatar";
import { readFileSync } from "node:fs";
import { AgentOfLine, AgentOfTag, AgentsAmong, agentOf } from "./agent-of";

// Agents are visibly distinct from people (docs/forspring-layer.md): each place that names someone shows
// "agent of <owner>" and the chip on the avatar for an account that belongs to a person, and nothing for a person.

const person = (id: string, name: string, more: Partial<DirectoryUser> = {}): DirectoryUser => ({ id, name, bio: null, role: "member", status: "active", avatarUrl: `/users/${id}/avatar?v=1`, ...more });
const ada = person("adalovelace00001", "Ada Lovelace");
const robot = person("robotofada000002", "Ada's Agent", { role: "member", agent: true, owner: { id: ada.id, name: ada.name } });
const directory = new Map([ada, robot].map((one) => [one.id, one]));
const withPeople = (node: React.ReactNode) => <PeopleContext value={directory}>{node}</PeopleContext>;

afterEach(cleanup);

describe("the words", () => {
  it("are English, or Danish for a Danish browser", () => {
    expect(agentOf("Ada", "en-GB")).toBe("agent of Ada");
    expect(agentOf("Ada", "da-DK")).toBe("agent af Ada");
  });
});

describe("AgentOfTag", () => {
  it("names an owned account by its owner, for screen readers too, and a person by nothing", () => {
    render(withPeople(<><AgentOfTag user={robot} /><AgentOfTag user={ada} /></>));
    expect(screen.getAllByRole("img", { name: "agent of Ada Lovelace" })).toHaveLength(1);
    expect(screen.getByText("agent of Ada Lovelace")).toBeInTheDocument();
  });
});

describe("the avatar", () => {
  it("has the chip on its corner for an owned account, in a link too, and not for a person", () => {
    const { container } = render(withPeople(<><UserAvatar user={robot} /><AvatarLink user={robot} /><UserAvatar user={ada} /><AvatarLink user={ada} /></>));
    expect(container.querySelectorAll("[data-agent-corner]")).toHaveLength(2);
    expect(container.querySelectorAll("img")).toHaveLength(4);
  });
  it("is named by its owner where the avatar itself is named", () => {
    render(withPeople(<UserAvatar user={robot} label="Profile avatar" />));
    expect(screen.getByRole("img", { name: "agent of Ada Lovelace" })).toBeInTheDocument();
  });
});

describe("a message's author line", () => {
  const message = (creator: DirectoryUser): Message => ({ id: "m1", clientMessageId: "c1", roomId: "general", creator, body: bodyFromPlainText("Hi"), plainText: "Hi", mentions: [], createdAt: "2026-12-05T10:00:00.000Z", updatedAt: "2026-12-05T10:00:00.000Z", editedAt: null, boosts: [] });
  const show = (creator: DirectoryUser) => {
    const actions = { boost: vi.fn(), unboost: vi.fn(), edit: vi.fn(), remove: vi.fn(), click: vi.fn() };
    const editors = { open: vi.fn(), close: vi.fn(), returnFocus: vi.fn(), attach: vi.fn(), reply: vi.fn() };
    render(withPeople(<MessageItem message={message(creator)} me={{ id: ada.id, name: ada.name, administrator: false }} threaded={false} editing={false} actions={actions} editors={editors} />));
  };
  it("says whose agent wrote it", () => {
    show(robot);
    expect(within(screen.getAllByRole("heading", { level: 3 })[0]!).getByRole("img", { name: "agent of Ada Lovelace" })).toBeInTheDocument();
  });
  it("says nothing of a person", () => {
    show(ada);
    expect(screen.queryByRole("img", { name: /^agent of/ })).toBeNull();
  });
});

describe("a mention chip", () => {
  const mention = (id: string) => `<p>Hello <action-text-attachment content-type="application/vnd.campfire.mention" sgid="${id}"></action-text-attachment></p>`;
  const chip = (id: string) => render(withPeople(<MessageBody nodes={displayBody(mention(id), "", location.hostname)} mentions={[]} />));
  it("says whose agent it names", () => {
    chip(robot.id);
    expect(screen.getAllByRole("img", { name: "agent of Ada Lovelace" }).length).toBeGreaterThan(0);
  });
  it("says nothing for a person", () => {
    chip(ada.id);
    expect(screen.queryByRole("img", { name: /^agent of/ })).toBeNull();
  });
});

describe("the member lists", () => {
  it("say whose agent a member is, and not of a person", () => {
    render(withPeople(<PeopleList people={directory} myId={ada.id} />));
    expect(screen.getAllByRole("img", { name: "agent of Ada Lovelace" })).toHaveLength(1);
  });
});

describe("the New direct message picker", () => {
  it("says whose agent a person to pick is", () => {
    const me = { id: ada.id, name: ada.name, administrator: false };
    render(withPeople(<NewDirectDialog opener={null} me={me} reloadPeople={async () => {}} askForRoom={vi.fn()} onClose={vi.fn()} onLeftOut={vi.fn()} onFailed={vi.fn()} />));
    const options = within(screen.getByRole("listbox", { name: "People" })).getAllByRole("option");
    expect(options.filter((option) => within(option).queryByRole("img", { name: "agent of Ada Lovelace" }))).toHaveLength(1);
  });
});

describe("the @ prompt", () => {
  const card = { id: robot.id, name: robot.name, avatarUrl: robot.avatarUrl, agent: true, owner: robot.owner };
  it("says whose agent, in the reader's language, and nothing for a person", () => {
    expect(mentionPromptItem(card)).toContain('aria-label="agent of Ada Lovelace"');
    expect(mentionPromptItem(card, "da-DK")).toContain("agent af Ada Lovelace");
    expect(mentionPromptItem({ ...card, owner: undefined })).not.toContain("agent of");
  });
});

describe("the chip's size", () => {
  it("is 45% of the avatar, hidden on one under 44px, with the icon filling most of it", () => {
    const { container } = render(withPeople(<UserAvatar user={robot} />));
    const chip = container.querySelector("[data-agent-corner]")!;
    expect(chip).toHaveClass("hidden", "@min-[44px]:grid", "size-[45%]", "ring-2", "ring-background");
    expect(chip.parentElement).toHaveClass("@container", "absolute", "inset-0");
    expect(chip.querySelector("svg")).toHaveClass("size-[80%]");
    expect(chip.querySelector("svg[data-spring-head]")?.getAttribute("viewBox")).toBe("-160 -192 320 320");
  });
  it("is measured by a layer of its own, not by the avatar, which would lose its baseline", () => {
    const { container } = render(withPeople(<><UserAvatar user={robot} /><AvatarLink user={robot} /></>));
    for (const avatar of container.children) expect(avatar).not.toHaveClass("@container");
    expect(container.querySelectorAll(".\\@container > [data-agent-corner]")).toHaveLength(2);
  });
  it("is left off a mention's avatar in a line of text, whose words say it", () => {
    const { container } = render(withPeople(<><UserAvatar user={robot} corner={false} /><AvatarLink user={robot} corner={false} /></>));
    expect(container.querySelectorAll("[data-agent-corner]")).toHaveLength(0);
  });
  it("shows on a mention chip's text, not its avatar", () => {
    const html = `<p>Hello <action-text-attachment content-type="application/vnd.campfire.mention" sgid="${robot.id}"></action-text-attachment></p>`;
    const { container } = render(withPeople(<MessageBody nodes={displayBody(html, "", location.hostname)} mentions={[]} />));
    expect(container.querySelectorAll("[data-agent-corner]")).toHaveLength(0);
    expect(screen.getByRole("img", { name: "agent of Ada Lovelace" })).toBeInTheDocument();
  });
});

describe("AgentOfLine", () => {
  it("is a small line of its own for an owned account, and nothing for a person", () => {
    const { container } = render(withPeople(<><AgentOfLine user={robot} /><AgentOfLine user={ada} /></>));
    const lines = container.querySelectorAll("[data-agent-of-line]");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent("agent of Ada Lovelace");
    expect(lines[0]).toHaveClass("flex");
    // The head is 16px tall, as the brand asks, and no part of the row's words.
    const head = lines[0]!.querySelector("svg[data-spring-head]")!;
    expect(head).toHaveClass("h-4", "w-5", "shrink-0");
    expect(head).toHaveAttribute("aria-hidden", "true");
  });
});

describe("the @ prompt's pill", () => {
  it("has no width cap and wraps rather than being cut", () => {
    const editorCss = readFileSync(`${process.cwd()}/src/components/workspace/rich-text-editor.css`, "utf8");
    const block = editorCss.slice(editorCss.indexOf(".autocompletable__owner {"));
    const rule = block.slice(0, block.indexOf("}"));
    expect(rule).not.toContain("max-inline-size");
    expect(rule).not.toContain("text-overflow");
    expect(rule).toContain("white-space: normal");
  });
});

describe("an avatar with no words beside it", () => {
  it("says whose agent it is in its tooltip and to screen readers, and nothing of a person", () => {
    const { container } = render(withPeople(<><a href="/robot"><UserAvatar user={robot} /> {robot.name}</a><UserAvatar user={ada} /></>));
    expect(container.querySelectorAll("[title]")).toHaveLength(1);
    expect(screen.getByRole("link", { name: /^agent of Ada Lovelace Ada's Agent$/ })).toBeInTheDocument();
  });
  it("leaves it to the words where the place has them", () => {
    const { container } = render(withPeople(<UserAvatar user={robot} said />));
    expect(container.querySelector("[title]")).toBeNull();
  });
  it("says it once in the New direct message picker", () => {
    const me = { id: ada.id, name: ada.name, administrator: false };
    render(withPeople(<NewDirectDialog opener={null} me={me} reloadPeople={async () => {}} askForRoom={vi.fn()} onClose={vi.fn()} onLeftOut={vi.fn()} onFailed={vi.fn()} />));
    const option = within(screen.getByRole("listbox", { name: "People" })).getAllByRole("option").find((one) => one.textContent?.includes(robot.name))!;
    expect(option.querySelector("[title]")).toBeNull();
  });
});

describe("a row of faces, which screen readers don't hear", () => {
  it("is followed by which are agents and whose, and by nothing where none is", () => {
    const { container, rerender } = render(withPeople(<AgentsAmong users={[ada, robot]} />));
    expect(container).toHaveTextContent(/^Ada's Agent: agent of Ada Lovelace$/);
    rerender(withPeople(<AgentsAmong users={[ada]} />));
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the pill in the name line", () => {
  it("leaves 2px above and below the head, and stands on its words' baseline", () => {
    const { container } = render(withPeople(<AgentOfTag user={robot} />));
    expect(container.firstElementChild).toHaveClass("py-0.5", "-my-px");
    expect(container.querySelector("svg[data-spring-head]")).toHaveClass("h-4");
    expect(screen.getByText("agent of Ada Lovelace")).toHaveClass("self-baseline");
  });
});
