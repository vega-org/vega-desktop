export type PlayerControlLabels = "full" | "short" | "hidden";
export type PlayerControlAlignment = "distributed" | "center" | "left" | "right";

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
};

export const defaultPlayerControlStyle = (): PlayerControlStyle => ({
  splitBottomBar: true,
  labels: "full",
  rightLabels: "full",
  alignment: "distributed",
});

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
  };
}
