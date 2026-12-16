import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The tripwire for the Forspring Agent Chat branding (docs/forspring-layer.md, "Branding"): the page's title
// and icons come from apps/web/index.html and public/brand/. A merge of Ember's index.html that puts the stock
// ones back fails here, naming the rows to restore.

const web = resolve(__dirname, "..");
const html = readFileSync(resolve(web, "index.html"), "utf8");

describe("Forspring Agent Chat branding", () => {
  it("index.html: the page is titled Forspring Agent Chat", () => {
    expect(html, "UPSTREAM SYNC: index.html's <title> is no longer the Forspring one: restore it (docs/forspring-layer.md, Branding)").toContain("<title>Forspring Agent Chat</title>");
  });

  it("index.html: the icons are the Forspring mark's, and the files exist", () => {
    for (const href of ["/brand/favicon-32.png", "/brand/favicon.svg", "/brand/apple-touch-icon-180.png"]) {
      expect(html, `UPSTREAM SYNC: index.html no longer links ${href}`).toContain(`href="${href}"`);
      expect(existsSync(resolve(web, "public", href.slice(1))), `${href} is missing from apps/web/public/brand`).toBe(true);
    }
    expect(html).not.toContain("/logos/app-icon");
    expect(existsSync(resolve(web, "public/brand/maskable-512.png")), "the manifest's maskable icon is missing").toBe(true);
    expect(html).toContain('content="#f3f1ec"');
  });
});
