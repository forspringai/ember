// Forspring Agent Chat's branding of the web app manifest (docs/forspring-layer.md, "Branding"): what an installed
// app, its icon, its shortcuts and its install dialog show. The name and the logo are workspace settings; this
// adds what no setting reaches. One hook: manifest.ts passes its manifest through `brandManifest`.

/** The Forspring mark's ground in the light theme (the kit's paper), the installed app's splash and title bar. */
export const BRAND_COLOR = "#f3f1ec";

type Icon = { src: string; type: string; sizes: string; purpose?: string };
type Manifest = { name: string; icons: Icon[]; description: string; theme_color: string; background_color: string; shortcuts?: Array<{ description: string }>; screenshots?: unknown } & Record<string, unknown>;

/** The manifest with a short name, the mark's maskable icon (inside the safe zone), the mark's colors, our description, shortcuts named after the workspace, and none of Ember's own screenshots. */
export function brandManifest<T extends Manifest>(manifest: T) {
  const { screenshots: _stock, ...rest } = manifest;
  return {
    ...rest,
    short_name: shortName(manifest.name),
    icons: manifest.icons.map((icon) => (icon.purpose === "maskable" ? { ...icon, src: "/brand/maskable-512.png" } : icon)),
    description: `${manifest.name}: chat for people and their AI agents.`,
    theme_color: BRAND_COLOR,
    background_color: BRAND_COLOR,
    shortcuts: manifest.shortcuts?.map((shortcut) => ({ ...shortcut, description: shortcut.description.replace(/^Open Ember /, `Open ${manifest.name} `) })),
  };
}

/** A name that fits under an icon: the workspace's own, or "Forspring Chat" for the stock long one. */
function shortName(name: string): string {
  return name === "Forspring Agent Chat" ? "Forspring Chat" : name.length > 12 ? name.slice(0, 12).trimEnd() : name;
}
