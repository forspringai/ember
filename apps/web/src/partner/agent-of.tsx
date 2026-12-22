import { useContext } from "react";
import type { DirectoryUser, User } from "@ember/protocol";
import { PeopleContext } from "@/hooks/use-directory";
import { cn } from "@/lib/utils";
import { SpringHead } from "./spring-head";

// Agents are visibly distinct from people (docs/forspring-layer.md): an account that belongs to a person, which
// the people directory gives an `owner`, shows the Spring head on its avatar's corner and "agent of <owner>" wherever
// its name is. The words follow the browser's language, Danish or English, as the web app has no other way
// to choose one.

type Owner = NonNullable<DirectoryUser["owner"]>;

/** The words "agent of <owner>", in Danish for a browser whose language is Danish, and in English for any other. */
export function agentOf(ownerName: string, language: string = typeof navigator === "undefined" ? "en" : navigator.language): string {
  return language.toLowerCase().startsWith("da") ? `agent af ${ownerName}` : `agent of ${ownerName}`;
}

/** Whom `user` belongs to, as the people directory lists them, if they're an account that belongs to a person. */
export function useOwnerOf(user: Pick<User, "id">): Owner | undefined {
  return useContext(PeopleContext).get(user.id)?.owner;
}

/**
 * "agent of <owner>" after an agent's name, a pill of the ink at 8% with the Spring head before it, or nothing
 * for anyone who isn't one. Named by its words for screen readers.
 */
export function AgentOfTag({ user, owner: given, className }: { user: Pick<User, "id">; owner?: Owner; className?: string }) {
  const listed = useOwnerOf(user);
  const owner = given ?? listed;
  if (!owner) return null;
  const words = agentOf(owner.name);
  return (
    <span
      role="img"
      aria-label={words}
      className={cn("ms-1 inline-flex max-w-full items-center gap-1 rounded-full bg-foreground/8 px-1.5 align-[1px] text-[11px] leading-4 font-medium whitespace-nowrap text-message-muted", className)}
    >
      <SpringHead shape="tight" className="h-4 w-5 shrink-0" />
      <span aria-hidden="true" className="truncate">
        {words}
      </span>
    </span>
  );
}

/**
 * The chip on an agent's avatar's corner: the Spring head on the primary color, ringed in the background's so
 * it reads on any picture and in both themes. The avatar must be `relative` and an `@container`. It's 45% of
 * the avatar's size, and hidden on an avatar under 36px, where it would be under 16px and its face a dot: there
 * the head beside the "agent of" words says it. It's left off an avatar in a line of text (a mention's) too.
 * It's named only where `labelled`.
 */
export function AgentCorner({ owner, labelled = false }: { owner: Owner; labelled?: boolean }) {
  return (
    <span
      {...(labelled ? { role: "img", "aria-label": agentOf(owner.name) } : { "aria-hidden": true })}
      data-agent-corner=""
      className="pointer-events-none absolute -end-[14%] -bottom-[14%] z-[1] hidden size-[45%] place-items-center rounded-full bg-primary text-primary-foreground ring-2 ring-background @min-[36px]:grid"
    >
      <SpringHead shape="square" className="size-[80%]" />
    </span>
  );
}

/** The Spring head and "agent of <owner>" on a line of its own, small, under an agent's name, wrapping rather than cut; nothing for a person. */
export function AgentOfLine({ user }: { user: Pick<User, "id"> }) {
  const owner = useOwnerOf(user);
  if (!owner) return null;
  return (
    <span data-agent-of-line="" className="flex items-start gap-1 text-[11px] leading-4 font-normal text-message-muted">
      <SpringHead shape="tight" className="h-4 w-5 shrink-0" />
      <span className="min-w-0">{agentOf(owner.name)}</span>
    </span>
  );
}
