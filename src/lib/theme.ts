export type AppTheme = "dark" | "light" | "penguin";

export const THEMES = [
  { id: "dark" as const, label: "Dark", color: "oklch(0.25 0.02 260)" },
  { id: "light" as const, label: "Light", color: "oklch(0.98 0.01 260)" },
  { id: "penguin" as const, label: "Penguin", color: "oklch(0.72 0.15 65)" },
] as const;

const THEME_IDS = new Set<AppTheme>(THEMES.map((theme) => theme.id));

/** A theme that was removed (duck, cat, …) is not one: a stored one falls back to the default. */
export function isAppTheme(value: string): value is AppTheme {
  return THEME_IDS.has(value as AppTheme);
}

/** Left-side layout (设置 → 外观 → 布局): tako = icon rail + site column (default), avren = one wide sidebar. */
export type AppLayout = "tako" | "avren";

export const LAYOUTS = ["tako", "avren"] as const;

export function isAppLayout(value: string): value is AppLayout {
  return (LAYOUTS as readonly string[]).includes(value);
}

export function isLightAppTheme(value: string | null | undefined): value is "light" | "penguin" {
  return value === "light" || value === "penguin";
}
