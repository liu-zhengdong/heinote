import { COLOR_NAMES } from "../../schema";
import type { ColorName, ContentColor } from "./types";

/** Light-mode hex values for the nine content text colours (kept in sync with
 *  `styles/content-tokens.css` so copied HTML renders outside HeiNote without
 *  relying on CSS custom properties). */
export const CONTENT_TEXT_HEX: Record<ColorName, string> = {
  gray: "#787774",
  brown: "#9f6b53",
  orange: "#d9730d",
  yellow: "#cb912f",
  green: "#448361",
  blue: "#337ea9",
  purple: "#9065b0",
  pink: "#c14c8a",
  red: "#d44c47",
};

/** Light-mode hex values for the nine content highlight background colours. */
export const CONTENT_BG_HEX: Record<ColorName, string> = {
  gray: "#f1f1ef",
  brown: "#f4eeee",
  orange: "#fbecdd",
  yellow: "#fbf3db",
  green: "#edf3ec",
  blue: "#e7f3f8",
  purple: "#f4f0f7",
  pink: "#f9eef3",
  red: "#fdebec",
};

/** A colour a block or a run of text may take: one of schema.ts's nine, or
 *  the same name with `_background` for a highlight behind it. Anything
 *  else — pasted from anywhere — is no colour at all. */
export function isContentColor(value: unknown): value is ContentColor {
  if (typeof value !== "string") return false;
  const name = value.endsWith("_background") ? value.slice(0, -"_background".length) : value;
  return (COLOR_NAMES as readonly string[]).includes(name);
}

/** Inline CSS declaration for a content colour, for self-contained rich HTML
 *  placed on the system clipboard. */
export function contentColorCss(color?: string): string {
  if (!isContentColor(color)) return "";
  if (color.endsWith("_background")) {
    const name = color.slice(0, -"_background".length) as ColorName;
    return `background-color:${CONTENT_BG_HEX[name]}`;
  }
  return `color:${CONTENT_TEXT_HEX[color as ColorName]}`;
}
