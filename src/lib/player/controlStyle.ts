export type PlayerControlLabels = "full" | "short" | "hidden";
export type PlayerControlAlignment = "distributed" | "center" | "left" | "right";

export const CONTROL_OPACITY_MIN = 0.2;
export const CONTROL_OPACITY_MAX = 1;

const LABEL_OPTIONS: PlayerControlLabels[] = ["full", "short", "hidden"];
const ALIGNMENT_OPTIONS: PlayerControlAlignment[] = [
  "distributed",
  "center",
  "left",
  "right",
];

export type PlayerControlStyle = {
  splitBottomBar: boolean;
  labels: PlayerControlLabels;
  rightLabels: PlayerControlLabels;
  alignment: PlayerControlAlignment;
  controlOpacity: number;
  backgroundOpacity: number;
};

export const defaultPlayerControlStyle = (): PlayerControlStyle => ({
  splitBottomBar: true,
  labels: "full",
  rightLabels: "full",
  alignment: "distributed",
  controlOpacity: 1,
  backgroundOpacity: 0,
});

const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;

export function normalizePlayerControlStyle(
  value: unknown,
): PlayerControlStyle {
  const defaults = defaultPlayerControlStyle();
  if (!value || typeof value !== "object") return defaults;
  const saved = value as Partial<PlayerControlStyle>;
  const labels = LABEL_OPTIONS.includes(saved.labels as PlayerControlLabels)
    ? saved.labels!
    : defaults.labels;
  return {
    splitBottomBar:
      typeof saved.splitBottomBar === "boolean"
        ? saved.splitBottomBar
        : defaults.splitBottomBar,
    labels,
    rightLabels: LABEL_OPTIONS.includes(saved.rightLabels as PlayerControlLabels)
      ? saved.rightLabels!
      : labels,
    alignment: ALIGNMENT_OPTIONS.includes(
      saved.alignment as PlayerControlAlignment,
    )
      ? saved.alignment!
      : defaults.alignment,
    controlOpacity: clamp(
      saved.controlOpacity,
      CONTROL_OPACITY_MIN,
      CONTROL_OPACITY_MAX,
      defaults.controlOpacity,
    ),
    backgroundOpacity: clamp(
      saved.backgroundOpacity,
      0,
      1,
      defaults.backgroundOpacity,
    ),
  };
}
