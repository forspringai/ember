import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUpdated } from "@/hooks/use-updated";
import { joinedHang } from "@/lib/hang-store";
import { reloadPage } from "@/lib/page";
import { AutoReloadOnUpdate, LOOK_AGAIN_MS, RELOAD_AGAIN_AFTER_MS, holdsUnsent, safeToReload } from "./app-version";

vi.mock("@/hooks/use-updated", () => ({ useUpdated: vi.fn() }));
vi.mock("@/lib/page", () => ({ reloadPage: vi.fn() }));
vi.mock("@/lib/hang-store", () => ({ joinedHang: vi.fn() }));

/** A `<lexxy-editor>` holding `value`, as far as this reads one. */
function editor(value: string) {
  const element = document.createElement("lexxy-editor");
  Object.defineProperty(element, "value", { value });
  document.body.append(element);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(useUpdated).mockReturnValue(true);
  vi.mocked(joinedHang).mockReturnValue(null);
  sessionStorage.clear();
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("AutoReloadOnUpdate", () => {
  it("does nothing while Ember is as it's deployed", () => {
    vi.mocked(useUpdated).mockReturnValue(false);
    render(<AutoReloadOnUpdate />);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reloads the page at once when Ember has been updated and nothing would be lost", () => {
    render(<AutoReloadOnUpdate />);
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("never reloads over text that isn't sent, and does once it's sent", async () => {
    editor("<p>Half a message</p>");
    render(<AutoReloadOnUpdate />);
    await act(() => vi.advanceTimersByTimeAsync(LOOK_AGAIN_MS * 3));
    expect(reloadPage).not.toHaveBeenCalled();
    document.body.innerHTML = "";
    await act(() => vi.advanceTimersByTimeAsync(LOOK_AGAIN_MS));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("never reloads during a call", async () => {
    vi.mocked(joinedHang).mockReturnValue({} as ReturnType<typeof joinedHang>);
    render(<AutoReloadOnUpdate />);
    await act(() => vi.advanceTimersByTimeAsync(LOOK_AGAIN_MS * 3));
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("never reloads with a dialog open", () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    render(<AutoReloadOnUpdate />);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("does not reload again within minutes of reloading, so a version that never matches can't loop", () => {
    sessionStorage.setItem("app-version.reloaded-at", String(Date.now() - 1000));
    render(<AutoReloadOnUpdate />);
    expect(reloadPage).not.toHaveBeenCalled();
    expect(safeToReload(Date.now() + RELOAD_AGAIN_AFTER_MS + 1)).toBe(true);
  });
});

describe("holdsUnsent", () => {
  it("is false for an empty editor and true for text, an attachment or a typed field", () => {
    expect(holdsUnsent()).toBe(false);
    editor("<p><br></p>");
    expect(holdsUnsent()).toBe(false);
    document.body.innerHTML = "";
    editor("<action-text-attachment sgid='x'></action-text-attachment>");
    expect(holdsUnsent()).toBe(true);
    document.body.innerHTML = '<input type="text" value="abc">';
    expect(holdsUnsent()).toBe(true);
  });
});

// The tripwire for the hook (docs/forspring-layer.md, "A tab left open"): the workspace mounts it beside the notice.
describe("the hook", () => {
  it("is mounted in the workspace", () => {
    const source = readFileSync(resolve(__dirname, "../components/workspace/workspace.tsx"), "utf8");
    expect(source, "UPSTREAM SYNC: workspace.tsx no longer mounts <AutoReloadOnUpdate />: put it back beside <UpdatedNotice /> (docs/forspring-layer.md, A tab left open)").toContain("<AutoReloadOnUpdate />");
  });
});
