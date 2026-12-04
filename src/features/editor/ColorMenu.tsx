import { MenuItem, MenuList } from "../../components/Menu";
import { COLOR_NAMES } from "../../../schema";
import type { ColorName, ContentColor } from "../../core/types";

const COLOR_LABELS: Record<ColorName, string> = {
  gray: "灰色",
  brown: "棕色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  purple: "紫色",
  pink: "粉色",
  red: "红色",
};

/** Notion's "A" swatch: the letter in a text colour, or on a background. */
function Swatch({ color }: { color?: ContentColor | "background" }) {
  return <span className="swatch" data-color={color === "background" ? undefined : color} data-kind={color === "background" || color?.endsWith("_background") ? "background" : "text"} aria-hidden="true">A</span>;
}

/** The colours Notion offers a block or a stretch of text: nine text colours
 *  and nine backgrounds, each with a way back to none. `autoFocus` is off for
 *  a menu that hangs off a text selection, which must keep its selection.
 *  A menu that paints two things at once — a cell's words and the cell
 *  itself — names them in `backgroundLabel` and reports which section the
 *  pick came from. */
export function ColorMenu({
  current,
  currentBackground,
  backgroundLabel = "背景颜色",
  autoFocus = true,
  onPick,
}: {
  current?: ContentColor;
  currentBackground?: ContentColor;
  /** What the background section paints, where "cell" reads better than
   *  "background" — the words' highlight otherwise. */
  backgroundLabel?: string;
  autoFocus?: boolean;
  onPick(color: ContentColor | undefined, where: "text" | "background"): void;
}) {
  const background = currentBackground === undefined ? current : currentBackground;
  return (
    <MenuList label="颜色" autoFocus={autoFocus}>
      <div className="menu__section-title">文字颜色</div>
      <MenuItem icon={<Swatch />} label="默认" selected={!current} onSelect={() => onPick(undefined, "text")} />
      {COLOR_NAMES.map((name) => (
        <MenuItem key={name} icon={<Swatch color={name} />} label={COLOR_LABELS[name]} selected={current === name} onSelect={() => onPick(name, "text")} />
      ))}
      <div className="menu__section-title">{backgroundLabel}</div>
      <MenuItem icon={<Swatch color="background" />} label="默认背景" selected={!background} onSelect={() => onPick(undefined, "background")} />
      {COLOR_NAMES.map((name) => (
        <MenuItem
          key={`${name}_background`}
          icon={<Swatch color={`${name}_background`} />}
          label={`${COLOR_LABELS[name]}背景`}
          selected={background === `${name}_background`}
          onSelect={() => onPick(`${name}_background`, "background")}
        />
      ))}
    </MenuList>
  );
}
