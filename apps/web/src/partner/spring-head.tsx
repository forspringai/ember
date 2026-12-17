import type { SVGProps } from "react";

// The generic "agent" mark: the Spring head alone, as lead-brand supplies it (areas/brand/ember-agent-mark-
// 2026-12-17: spring-head.svg and spring-head-square.svg), not redrawn. The path is the supplied one, character
// for character, with the eyes as holes so the badge's colour shows through; it takes the text colour.

/** The head's outline and its two eyes, as supplied. */
export const SPRING_HEAD_PATH =
  "M -146.98 63.23 A 160 160 0 1 1 146.98 63.23 A 346 346 0 0 1 -146.98 63.23 Z M -89 -44 a 28 28 0 1 0 56 0 a 28 28 0 1 0 -56 0 M 33 -44 a 28 28 0 1 0 56 0 a 28 28 0 1 0 -56 0";

/**
 * The head. `tight` (aspect 1.25:1) sits in a line of text, as after a name; `square` fills a square or round
 * slot, as the avatar's corner. Size it with the class (`h-4` for tight, `size-4` for square).
 */
export function SpringHead({ shape, ...props }: { shape: "tight" | "square" } & SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox={shape === "tight" ? "-160 -160 320 256" : "-160 -192 320 320"} aria-hidden="true" focusable="false" data-spring-head="" {...props}>
      <path fill="currentColor" fillRule="evenodd" d={SPRING_HEAD_PATH} />
    </svg>
  );
}
