// Contrast & color-blind-safe status palettes for QuotaMax (host-neutral, zero external deps).
// Always preserves the host's native Light/Dark surfaces so the panel blends seamlessly with Paseo & Orca.
import type { ColorThemeId } from "./types";

export interface QuotaThemePalette {
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
  statusSuccess: string;
  statusWarning: string;
  statusDanger: string;
}

export interface QuotaPalettePreset {
  id: ColorThemeId;
  label: string;
  description: string;
  /** Preview swatch dots [accent, success, warning, danger] for Settings UI. */
  swatches: [string, string, string, string];
  /** Overrides applied on dark host surfaces. */
  darkOverrides: Partial<QuotaThemePalette> | null;
  /** Overrides applied on light host surfaces. */
  lightOverrides: Partial<QuotaThemePalette> | null;
}

export const QUOTA_THEME_PRESETS: readonly QuotaPalettePreset[] = [
  {
    id: "standard",
    label: "Standard",
    description: "Host default palette",
    swatches: ["#3b82f6", "#34d399", "#f59e0b", "#f87171"],
    darkOverrides: null,
    lightOverrides: null,
  },
  {
    id: "high-contrast",
    label: "High Contrast",
    description: "Sharper text, borders & vivid status colors",
    swatches: ["#60a5fa", "#4ade80", "#facc15", "#ff4d4f"],
    darkOverrides: {
      border: "#52525b",
      foreground: "#ffffff",
      foregroundMuted: "#d4d4d8",
      accent: "#60a5fa",
      accentForeground: "#09090b",
      statusSuccess: "#4ade80",
      statusWarning: "#facc15",
      statusDanger: "#ff4d4f",
    },
    lightOverrides: {
      border: "#52525b",
      foreground: "#09090b",
      foregroundMuted: "#27272a",
      accent: "#1d4ed8",
      accentForeground: "#ffffff",
      statusSuccess: "#15803d",
      statusWarning: "#b45309",
      statusDanger: "#b91c1c",
    },
  },
  {
    id: "low-contrast",
    label: "Low Contrast",
    description: "Softer muted tones for low-glare reading",
    swatches: ["#7da2ce", "#74b39b", "#c9a66b", "#c97b7b"],
    darkOverrides: {
      border: "#27272a",
      foreground: "#d4d4d8",
      foregroundMuted: "#868692",
      accent: "#7da2ce",
      accentForeground: "#111114",
      statusSuccess: "#74b39b",
      statusWarning: "#c9a66b",
      statusDanger: "#c97b7b",
    },
    lightOverrides: {
      border: "#d4d4d8",
      foreground: "#3f3f46",
      foregroundMuted: "#71717a",
      accent: "#5b7ea6",
      accentForeground: "#ffffff",
      statusSuccess: "#4d8b74",
      statusWarning: "#a6854c",
      statusDanger: "#a85d5d",
    },
  },
  {
    id: "cb-deuteranopia",
    label: "Deuteranopia / Protanopia",
    description: "Red-green safe (Okabe-Ito: blue, orange, magenta)",
    swatches: ["#56b4e9", "#009e73", "#e69f00", "#cc79a7"],
    darkOverrides: {
      accent: "#56b4e9",
      accentForeground: "#0a0a0c",
      statusSuccess: "#56b4e9",
      statusWarning: "#e69f00",
      statusDanger: "#d55e00",
    },
    lightOverrides: {
      accent: "#0072b2",
      accentForeground: "#ffffff",
      statusSuccess: "#0072b2",
      statusWarning: "#d97706",
      statusDanger: "#c2410c",
    },
  },
  {
    id: "cb-tritanopia",
    label: "Tritanopia",
    description: "Blue-yellow safe (teal, coral, rose)",
    swatches: ["#2dd4bf", "#14b8a6", "#fb7185", "#ef4444"],
    darkOverrides: {
      accent: "#2dd4bf",
      accentForeground: "#0a0a0c",
      statusSuccess: "#2dd4bf",
      statusWarning: "#f472b6",
      statusDanger: "#f43f5e",
    },
    lightOverrides: {
      accent: "#0f766e",
      accentForeground: "#ffffff",
      statusSuccess: "#0f766e",
      statusWarning: "#be185d",
      statusDanger: "#be123c",
    },
  },
];

const PRESET_BY_ID = new Map<ColorThemeId, QuotaPalettePreset>(
  QUOTA_THEME_PRESETS.map((p) => [p.id, p])
);

/** Rough luminance check for hex colors (#rgb or #rrggbb) to detect light vs dark host themes. */
export function isLightHexColor(color: string | undefined): boolean {
  if (!color) return false;
  const hex = color.trim().replace(/^#/, "");
  let r: number;
  let g: number;
  let b: number;
  if (hex.length === 3) {
    r = parseInt(hex[0]! + hex[0]!, 16);
    g = parseInt(hex[1]! + hex[1]!, 16);
    b = parseInt(hex[2]! + hex[2]!, 16);
  } else if (hex.length === 6) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    return false;
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55;
}

export function resolveThemeColors<T extends QuotaThemePalette>(
  hostColors: T,
  themeId: ColorThemeId | undefined
): { colors: T; isLight: boolean } {
  const isLight = isLightHexColor(hostColors.surface0);
  const preset = themeId ? PRESET_BY_ID.get(themeId) : undefined;
  const overrides = preset ? (isLight ? preset.lightOverrides : preset.darkOverrides) : null;
  if (!overrides) {
    return { colors: hostColors, isLight };
  }
  return {
    colors: { ...hostColors, ...overrides },
    isLight,
  };
}
