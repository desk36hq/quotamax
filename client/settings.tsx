import {
  type PluginSurfaceProps,
  openExternalUrl,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  type CostWindow,
  type PanelDensity,
  type QuotaAdvisorSnapshot,
  type SectionDisplayMode,
  type SkillStatusResult,
  type SkillVariant,
  type SyncAaResult,
  type TaskTier,
  getSkillStatusRpc,
  getSnapshotRpc,
  setSkillVariantRpc,
  syncAaRpc,
} from "../shared/contract";
import { advisorSettings } from "../shared/settings";
import { QUOTA_THEME_PRESETS } from "../shared/themes";

const SECTION_MODES: Array<{ id: SectionDisplayMode; label: string }> = [
  { id: "expanded", label: "Expanded" },
  { id: "collapsed", label: "Collapsed" },
  { id: "hidden", label: "Hidden" },
];

const TIER_OPTIONS: Array<{ id: TaskTier; label: string }> = [
  { id: "quick", label: "Quick" },
  { id: "standard", label: "Standard" },
  { id: "hard", label: "Hard" },
  { id: "frontier", label: "Frontier" },
];

const COST_WINDOW_OPTIONS: Array<{ id: CostWindow; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
];

const CACHE_THRESHOLDS = [25, 50, 100, 150] as const;

export function QuotaAdvisorSettings({ theme }: PluginSurfaceProps) {
  const colors = theme.colors;
  const settings = useSettings(advisorSettings);
  const runSyncAa = useRpc(syncAaRpc);
  const fetchSnapshot = useRpc(getSnapshotRpc);
  const fetchSkillStatus = useRpc(getSkillStatusRpc);
  const applySkillVariant = useRpc(setSkillVariantRpc);

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [revealKey, setRevealKey] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncAaResult | null>(null);
  const [knownPools, setKnownPools] = useState<Array<{ pool: string; label: string }>>([]);
  const [skillStatus, setSkillStatus] = useState<SkillStatusResult | null>(null);
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);
  const syncingRef = useRef(false);
  const lastSavedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetchSnapshot({ refresh: false })
      .then((snap: QuotaAdvisorSnapshot) => {
        if (!active || !snap?.pools) return;
        setKnownPools(snap.pools.map((p) => ({ pool: p.pool, label: p.label })));
      })
      .catch(() => {});
    void fetchSkillStatus({})
      .then((res: SkillStatusResult) => {
        if (!active) return;
        setSkillStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [fetchSnapshot, fetchSkillStatus]);

  const savedAaKey = settings.status === "ready" ? settings.values.aaApiKey : null;
  useEffect(() => {
    if (savedAaKey === null) return;
    setApiKeyDraft((prev) => {
      if (lastSavedKeyRef.current === null || prev === lastSavedKeyRef.current) {
        return savedAaKey;
      }
      return prev;
    });
    lastSavedKeyRef.current = savedAaKey;
  }, [savedAaKey]);

  const muted = { color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 18 };

  if (settings.status === "loading") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={muted}>Loading QuotaMax settings…</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="QuotaMax Settings">
        <Text style={muted}>{settings.error}</Text>
        <SettingsCard>
          <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
          {settings.status === "invalid" ? (
            <SettingsAction label="Reset to defaults" actionLabel="Reset" onPress={settings.reset} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const dirty = apiKeyDraft.trim() !== values.aaApiKey;

  const handleSetSkill = async (variant: SkillVariant) => {
    if (skillBusy) return;
    setSkillBusy(true);
    setSkillError(null);
    try {
      const next = await applySkillVariant({ variant });
      setSkillStatus(next);
      if (next.error) setSkillError(next.error);
    } catch (err) {
      setSkillError(err instanceof Error ? err.message : String(err));
    } finally {
      setSkillBusy(false);
    }
  };

  const patchSettings = (patch: Partial<typeof values>) => {
    void settings.save({ ...values, ...patch }, settings.revision).catch(() => {});
  };

  const handleSaveKey = async (): Promise<boolean> => {
    setSavedNotice(null);
    try {
      const trimmed = apiKeyDraft.trim();
      const ok = await settings.save({ ...values, aaApiKey: trimmed }, settings.revision);
      if (ok) {
        lastSavedKeyRef.current = trimmed;
        setSavedNotice(trimmed ? "API key saved locally on this host." : "API key cleared.");
      }
      return ok;
    } catch {
      return false;
    }
  };

  const handleSyncNow = async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setSyncResult(null);
    try {
      if (dirty) {
        const saved = await handleSaveKey();
        if (!saved) {
          setSyncResult({
            ok: false,
            matched: 0,
            total: 0,
            updatedAt: "-",
            message: "Could not save API key before syncing. Please try saving again.",
          });
          return;
        }
      }
      const res = await runSyncAa({ recalibrate: values.recalibrateOnSync });
      setSyncResult(res);
    } catch (err) {
      setSyncResult({
        ok: false,
        matched: 0,
        total: 0,
        updatedAt: "-",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const togglePoolVisibility = (poolKey: string) => {
    const hidden = new Set(values.hiddenPools);
    if (hidden.has(poolKey)) hidden.delete(poolKey);
    else hidden.add(poolKey);
    patchSettings({ hiddenPools: [...hidden] });
  };

  const renderSegmented = <T extends string | number>(
    options: readonly { id: T; label: string }[],
    current: T,
    onSelect: (id: T) => void
  ) => (
    <View
      style={{
        flexDirection: "row",
        backgroundColor: colors.surface0,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        padding: 2,
        gap: 2,
      }}
    >
      {options.map((opt) => {
        const active = opt.id === current;
        return (
          <Pressable
            key={String(opt.id)}
            disabled={settings.saving}
            onPress={() => onSelect(opt.id)}
            style={{
              paddingHorizontal: 9,
              paddingVertical: 4.5,
              borderRadius: 6,
              backgroundColor: active ? colors.surface2 : "transparent",
            }}
          >
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: active ? "700" : "500",
                color: active ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const rowStyle = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    flexWrap: "wrap" as const,
    padding: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: 10,
  };

  return (
    <View style={{ gap: 18 }}>
      {/* ── Agent Skill Installer (Paseo MCP) ─────────────────────────────────── */}
      <SettingsSection title="Agent Skill (Paseo MCP)">
        <SettingsCard>
          <View style={{ padding: 14, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Agent Skill (Optional)
              </Text>
              {skillStatus ? (
                <View
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 999,
                    backgroundColor:
                      skillStatus.state === "outdated"
                        ? `${colors.statusWarning}22`
                        : skillStatus.active !== "none"
                          ? `${colors.statusSuccess}22`
                          : colors.surface2,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "600",
                      color:
                        skillStatus.state === "outdated"
                          ? colors.statusWarning
                          : skillStatus.active !== "none"
                            ? colors.statusSuccess
                            : colors.foregroundMuted,
                    }}
                  >
                    {skillStatus.state === "outdated"
                      ? `${skillStatus.active === "pro" ? "Pro" : "Lightweight"} (outdated)`
                      : skillStatus.active === "pro"
                        ? "Pro active"
                        : skillStatus.active === "standard"
                          ? "Lightweight active"
                          : skillStatus.state === "foreign"
                            ? "Custom folder present"
                            : "Not installed"}
                  </Text>
                </View>
              ) : null}
            </View>

            <Text style={muted}>
              Symlinks into ~/.agents, ~/.claude, and ~/.codex so plugin updates reach your agents automatically. QuotaMax&apos;s 3 MCP tools work even without a skill; install one to teach terminology or proactive subagent routing.
            </Text>

            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>Lightweight (quotamax):</Text> Explains HAMMER/PUSH/CONSERVE, PEAK 2x, and banked resets without dictating when to call tools.
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                <Text style={{ color: colors.foreground, fontWeight: "600" }}>Pro (quotamax-pro):</Text> Proactively routes subagents by tier, spreads parallel work across pools, and checks peak cache breakeven.
              </Text>
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
              <Pressable
                onPress={() => void handleSetSkill("standard")}
                disabled={skillBusy || (skillStatus?.active === "standard" && skillStatus?.state === "current")}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: skillStatus?.active === "standard" ? colors.accent : colors.border,
                  backgroundColor: skillStatus?.active === "standard" ? colors.accent : colors.surface2,
                  opacity: skillBusy ? 0.65 : 1,
                }}
              >
                {skillBusy ? <ActivityIndicator size="small" color={colors.foreground} /> : null}
                <Text
                  style={{
                    color: skillStatus?.active === "standard" ? colors.accentForeground : colors.foreground,
                    fontSize: 12.5,
                    fontWeight: "600",
                  }}
                >
                  {skillStatus?.active === "standard" && skillStatus?.state === "outdated"
                    ? "Relink Lightweight"
                    : skillStatus?.active === "standard"
                      ? "Lightweight Installed"
                      : "Install Lightweight"}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => void handleSetSkill("pro")}
                disabled={skillBusy || (skillStatus?.active === "pro" && skillStatus?.state === "current")}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: skillStatus?.active === "pro" ? colors.accent : colors.border,
                  backgroundColor: skillStatus?.active === "pro" ? colors.accent : colors.surface2,
                  opacity: skillBusy ? 0.65 : 1,
                }}
              >
                <Text
                  style={{
                    color: skillStatus?.active === "pro" ? colors.accentForeground : colors.foreground,
                    fontSize: 12.5,
                    fontWeight: "600",
                  }}
                >
                  {skillStatus?.active === "pro" && skillStatus?.state === "outdated"
                    ? "Relink Pro"
                    : skillStatus?.active === "pro"
                      ? "Pro Installed"
                      : "Install Pro"}
                </Text>
              </Pressable>

              {skillStatus && skillStatus.active !== "none" ? (
                <Pressable
                  onPress={() => void handleSetSkill("none")}
                  disabled={skillBusy}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    opacity: skillBusy ? 0.65 : 1,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, fontWeight: "600" }}>
                    Uninstall
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {skillError ? (
              <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{skillError}</Text>
            ) : null}
            {skillStatus?.legacyQuotaAdvisorFound ? (
              <Text style={{ color: colors.statusWarning, fontSize: 11.5, lineHeight: 16 }}>
                Note: Legacy ~/.agents/skills/quota-advisor folder detected — you can delete it once you install one of the MCP skills above.
              </Text>
            ) : null}
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Section 0: Contrast & Accessibility */}
      <SettingsSection title="Contrast &amp; Accessibility">
        <SettingsCard>
          <View style={{ padding: 12, gap: 10 }}>
            <Text style={muted}>
              Always follows Paseo&apos;s Light/Dark surfaces, with optional contrast and color-blind-safe status palettes.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {QUOTA_THEME_PRESETS.map((preset) => {
                const active = values.colorTheme === preset.id;
                return (
                  <Pressable
                    key={preset.id}
                    disabled={settings.saving}
                    onPress={() => patchSettings({ colorTheme: preset.id })}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                      backgroundColor: active ? "rgba(59, 130, 246, 0.14)" : colors.surface0,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                      {preset.swatches.map((hex, i) => (
                        <View
                          key={`${preset.id}-${i}`}
                          style={{
                            width: 9,
                            height: 9,
                            borderRadius: 4.5,
                            backgroundColor: hex,
                          }}
                        />
                      ))}
                    </View>
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: active ? "700" : "500",
                        color: active ? colors.accent : colors.foreground,
                      }}
                    >
                      {preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                8-Bit Pixel Art Style
              </Text>
              <Text style={muted}>
                Pixel font (Silkscreen &amp; Press Start 2P), sharp 0px corners, chunky borders, and 10-block HP bars — works with any contrast or color-blind palette above.
              </Text>
            </View>
            <Switch
              value={values.pixelStyle}
              disabled={settings.saving}
              onValueChange={(pixelStyle) => patchSettings({ pixelStyle })}
            />
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Section 1: Panel Layout & Sections */}
      <SettingsSection title="Panel Layout & Sections">
        <SettingsCard>
          <View style={{ ...rowStyle, borderTopWidth: 0 }}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Recommended Models
              </Text>
              <Text style={muted}>Default startup state for the model picker card.</Text>
            </View>
            {renderSegmented(SECTION_MODES, values.modelsSection, (modelsSection) =>
              patchSettings({ modelsSection })
            )}
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Banked Resets Ready
              </Text>
              <Text style={muted}>Show, collapse, or hide the top banked-resets summary.</Text>
            </View>
            {renderSegmented(SECTION_MODES, values.bankedResetsSection, (bankedResetsSection) =>
              patchSettings({ bankedResetsSection })
            )}
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                API-Equivalent Cost
              </Text>
              <Text style={muted}>Default startup state for local transcript cost estimates.</Text>
            </View>
            {renderSegmented(SECTION_MODES, values.costsSection, (costsSection) =>
              patchSettings({ costsSection })
            )}
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Compact pool cards
              </Text>
              <Text style={muted}>
                Hide the 15m burn rate and per-pool cost footer on each pool card for a tighter view.
              </Text>
            </View>
            <Switch
              value={values.density === "compact"}
              disabled={settings.saving}
              onValueChange={(compact) =>
                patchSettings({ density: (compact ? "compact" : "detailed") as PanelDensity })
              }
            />
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Show untracked pools
              </Text>
              <Text style={muted}>
                Display the footer list of catalog pools without live quota data.
              </Text>
            </View>
            <Switch
              value={values.showUntrackedPools}
              disabled={settings.saving}
              onValueChange={(showUntrackedPools) => patchSettings({ showUntrackedPools })}
            />
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Section 2: Defaults & Peak-Hour Awareness */}
      <SettingsSection title="Defaults & Peak-Hour Awareness">
        <SettingsCard>
          <View style={{ ...rowStyle, borderTopWidth: 0 }}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Default task tier
              </Text>
              <Text style={muted}>Initial tier selected in Recommended Models.</Text>
            </View>
            {renderSegmented(TIER_OPTIONS, values.defaultTier, (defaultTier) =>
              patchSettings({ defaultTier })
            )}
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Default cost window
              </Text>
              <Text style={muted}>Initial time range for API-equivalent cost estimates.</Text>
            </View>
            {renderSegmented(COST_WINDOW_OPTIONS, values.defaultCostWindow, (defaultCostWindow) =>
              patchSettings({ defaultCostWindow })
            )}
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Peak-hour badges &amp; ranking
              </Text>
              <Text style={muted}>
                Show peak/off-peak status (e.g. GLM 2x peak) and prefer off-peak pools for new tasks.
              </Text>
            </View>
            <Switch
              value={values.peakAware}
              disabled={settings.saving}
              onValueChange={(peakAware) => patchSettings({ peakAware })}
            />
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Auto-resume on 5h limit
              </Text>
              <Text style={muted}>
                Automatically queue and resume agents whose turn fails on a 5-hour quota limit once the window resets.
              </Text>
            </View>
            <Switch
              value={values.autoResumeOnLimit}
              disabled={settings.saving}
              onValueChange={(autoResumeOnLimit) => patchSettings({ autoResumeOnLimit })}
            />
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Cached-context stick threshold
              </Text>
              <Text style={muted}>
                Minimum cached tokens where sticking across a peak boundary beats cold-starting off-peak.
              </Text>
            </View>
            {renderSegmented(
              CACHE_THRESHOLDS.map((k) => ({ id: k, label: `${k}k` })),
              values.cacheStickThresholdK,
              (cacheStickThresholdK) => patchSettings({ cacheStickThresholdK })
            )}
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Section 3: Visible Pools */}
      {knownPools.length > 0 ? (
        <SettingsSection title="Visible Pools">
          <SettingsCard>
            <View style={{ padding: 12, gap: 10 }}>
              <Text style={muted}>
                Tap a pool to hide or show it in QuotaMax. Hidden pools won&apos;t clutter your burn list.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {knownPools.map((p) => {
                  const visible = !values.hiddenPools.includes(p.pool);
                  return (
                    <Pressable
                      key={p.pool}
                      disabled={settings.saving}
                      onPress={() => togglePoolVisibility(p.pool)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 7,
                        borderWidth: 1,
                        borderColor: visible ? colors.accent : colors.border,
                        backgroundColor: visible ? "rgba(59, 130, 246, 0.14)" : colors.surface0,
                        opacity: visible ? 1 : 0.65,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: visible ? "700" : "500",
                          color: visible ? colors.accent : colors.foregroundMuted,
                        }}
                      >
                        {visible ? "✓ " : ""}
                        {p.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {/* Section 4: Artificial Analysis Benchmarks */}
      <SettingsSection title="Artificial Analysis Benchmarks">
        <SettingsCard>
          <View style={{ padding: 12, gap: 10 }}>
            <View style={{ gap: 3 }}>
              <Text style={{ color: colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
                Artificial Analysis API Key
              </Text>
              <Text style={muted}>
                Stored locally in Paseo plugin settings on this host. Used to pull live Intelligence Index, Coding Index, and pricing into your shared models.json catalog.
              </Text>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <TextInput
                value={apiKeyDraft}
                onChangeText={setApiKeyDraft}
                placeholder="Paste free API key from artificialanalysis.ai/api-reference"
                placeholderTextColor={colors.foregroundMuted}
                secureTextEntry={!revealKey}
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  backgroundColor: colors.surface0,
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  fontSize: 13,
                }}
              />
              <Pressable
                onPress={() => setRevealKey((v) => !v)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {revealKey ? "Hide" : "Show"}
                </Text>
              </Pressable>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Pressable
                onPress={() => void handleSaveKey()}
                disabled={settings.saving || !dirty}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  backgroundColor: dirty ? colors.accent : colors.surface2,
                  opacity: settings.saving || !dirty ? 0.6 : 1,
                }}
              >
                <Text
                  style={{
                    color: dirty ? colors.accentForeground : colors.foregroundMuted,
                    fontSize: 12.5,
                    fontWeight: "600",
                  }}
                >
                  {settings.saving ? "Saving…" : "Save Key"}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => void handleSyncNow()}
                disabled={syncing}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface2,
                  opacity: syncing ? 0.7 : 1,
                }}
              >
                {syncing ? <ActivityIndicator size="small" color={colors.foreground} /> : null}
                <Text style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                  {syncing ? "Syncing…" : "Sync AA Now"}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => void openExternalUrl("https://artificialanalysis.ai/api-reference")}
                style={{ paddingHorizontal: 6, paddingVertical: 7 }}
              >
                <Text style={{ color: colors.accent, fontSize: 12.5, fontWeight: "600" }}>
                  Get free key ↗
                </Text>
              </Pressable>
            </View>

            {settings.saveError ? (
              <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
            ) : null}
            {savedNotice ? (
              <Text style={{ color: colors.statusSuccess, fontSize: 12 }}>{savedNotice}</Text>
            ) : null}
            {syncResult ? (
              <Text
                style={{
                  color: syncResult.ok ? colors.statusSuccess : colors.statusDanger,
                  fontSize: 12,
                  lineHeight: 17,
                }}
              >
                {syncResult.message}
              </Text>
            ) : null}

            <Pressable
              onPress={() => void openExternalUrl("https://artificialanalysis.ai/")}
              style={{ alignSelf: "flex-start", paddingTop: 2 }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                Benchmark data provided by{" "}
                <Text style={{ color: colors.accent, fontWeight: "600" }}>
                  artificialanalysis.ai ↗
                </Text>
              </Text>
            </Pressable>
          </View>

          <View style={rowStyle}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Recalibrate IQ &amp; Efficiency scores on sync
              </Text>
              <Text style={muted}>
                When on, Sync AA updates each matched model&apos;s intelligence, coding, and efficiency scores from AA&apos;s live index and blended price.
              </Text>
            </View>
            <Switch
              value={values.recalibrateOnSync}
              disabled={settings.saving}
              onValueChange={(recalibrateOnSync) => patchSettings({ recalibrateOnSync })}
            />
          </View>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
