import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  COLOR_THEMES,
  COST_WINDOWS,
  PANEL_DENSITIES,
  SECTION_DISPLAY_MODES,
  TASK_TIERS,
} from "./types";

export const advisorSettings = defineSettings({
  id: "advisor",
  scope: "host",
  version: 1,
  schema: z.object({
    aaApiKey: z.string().default(""),
    recalibrateOnSync: z.boolean().default(true),
    modelsSection: z.enum(SECTION_DISPLAY_MODES).default("collapsed"),
    bankedResetsSection: z.enum(SECTION_DISPLAY_MODES).default("expanded"),
    costsSection: z.enum(SECTION_DISPLAY_MODES).default("collapsed"),
    showUntrackedPools: z.boolean().default(true),
    density: z.enum(PANEL_DENSITIES).default("detailed"),
    defaultTier: z.enum(TASK_TIERS).default("standard"),
    defaultCostWindow: z.enum(COST_WINDOWS).default("7d"),
    peakAware: z.boolean().default(true),
    cacheStickThresholdK: z.number().int().min(10).max(300).default(50),
    hiddenPools: z.array(z.string()).default([]),
    colorTheme: z.enum(COLOR_THEMES).default("standard").catch("standard"),
    pixelStyle: z.boolean().default(false),
    autoResumeOnLimit: z.boolean().default(true),
  }),
});
