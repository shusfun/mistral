export type PreviewTheme = "light" | "dark";

export function themeToggleLabel(theme: PreviewTheme): string {
  return theme === "dark" ? "切换到浅色" : "切换到深色";
}

export function resolvePreviewTheme(opts: {
  search?: string;
  datasetTheme?: string;
  prefersDark?: boolean;
}): PreviewTheme {
  const fromQuery = new URLSearchParams(opts.search || "").get("theme");
  if (fromQuery === "dark" || fromQuery === "light") return fromQuery;
  if (opts.datasetTheme === "dark" || opts.datasetTheme === "light") {
    return opts.datasetTheme;
  }
  return opts.prefersDark ? "dark" : "light";
}
