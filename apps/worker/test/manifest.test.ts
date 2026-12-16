import { beforeEach, describe, expect, it } from "vitest";
import { api, apiWith, builtPages, cookieOf, freshDeploy } from "./support";

const manifest = async (path = "/webmanifest.json") => (await (await api(path)).json()) as Record<string, unknown>;

beforeEach(freshDeploy);

describe("Web app manifest", () => {
  it("answers JSON without sign-in, naming the app Ember until the workspace is set up", async () => {
    const response = await api("/webmanifest.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(await response.json()).toMatchObject({ name: "Ember" });
  });

  it("names the app after the workspace", async () => {
    const setUp = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "12345678" }) });
    expect(setUp.status).toBe(201);
    expect(await manifest()).toMatchObject({ name: "Ember" });

    const rename = await api("/api/account", { method: "PATCH", headers: { Cookie: cookieOf(setUp) }, body: JSON.stringify({ name: "Analytical Engines" }) });
    expect(rename.status).toBe(200);
    expect(await manifest()).toMatchObject({ name: "Analytical Engines" });
  });

  it("lists Ember's icons, Campfire's shortcuts and categories, with the Forspring branding on top (branding.ts): short name, the mark's maskable icon and colors, our description, no stock screenshots", async () => {
    expect(await manifest()).toEqual({
      name: "Ember",
      short_name: "Ember",
      icons: [
        { src: "/logos/app-icon-192.png", type: "image/png", sizes: "192x192" },
        { src: "/logos/app-icon.png", type: "image/png", sizes: "512x512" },
        { src: "/brand/maskable-512.png", type: "image/png", sizes: "512x512", purpose: "maskable" },
      ],
      start_url: "/",
      display: "standalone",
      scope: "/",
      description: "Ember: chat for people and their AI agents.",
      categories: ["social", "business", "productivity"],
      theme_color: "#f3f1ec",
      background_color: "#f3f1ec",
      shortcuts: [
        { name: "New chat room", description: "Open Ember and start a new chat room", url: "rooms/opens/new", icons: [{ src: "/shortcuts/plus.svg", sizes: "any" }] },
        { name: "My profile", description: "Open Ember and view your profile", url: "/users/me/profile", icons: [{ src: "/shortcuts/user.svg", sizes: "any" }] },
      ],
    });
  });

  it("branding.ts: Forspring Agent Chat is short-named Forspring Chat, its shortcuts say so, and an uploaded logo keeps its own two icons while the maskable one is the mark's", async () => {
    const { brandManifest } = await import("../src/branding");
    const { webManifest } = await import("../src/manifest");
    const branded = brandManifest(webManifest("Forspring Agent Chat", "/account/logo?v=1"));
    expect(branded.short_name, "UPSTREAM SYNC: branding.ts no longer short-names the workspace").toBe("Forspring Chat");
    expect(branded.icons.map(({ src }) => src)).toEqual(["/account/logo?v=1&size=small", "/account/logo?v=1", "/brand/maskable-512.png"]);
    expect(branded.shortcuts?.map(({ description }) => description)).toEqual(["Open Forspring Agent Chat and start a new chat room", "Open Forspring Agent Chat and view your profile"]);
    expect("screenshots" in branded).toBe(false);
  });

  it("answers at /webmanifest too, and refuses any format but JSON", async () => {
    expect(await manifest("/webmanifest")).toEqual(await manifest());
    for (const path of ["/webmanifest.html", "/webmanifest.xml", "/webmanifest.js"]) {
      const response = await api(path);
      expect(response.status, path).toBe(406);
      expect(await response.text(), path).toBe("");
    }
  });

  it("leaves addresses that only start like it to the app", async () => {
    for (const path of ["/webmanifests", "/webmanifest/"]) {
      const response = await apiWith({ ASSETS: builtPages }, path);
      expect(await response.text(), path).toBe(`page ${path}`);
    }
  });
});
