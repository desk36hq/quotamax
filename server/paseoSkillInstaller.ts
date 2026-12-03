/**
 * One-click Agent Skill installer for Paseo (mirrors paseo-progress's symlink pattern).
 * Links `skills/quotamax` (Lightweight) or `skills/quotamax-pro` (Pro Orchestrator)
 * into ~/.agents/skills, ~/.claude/skills, and ~/.codex/skills so plugin updates
 * reach agents automatically without reinstalling.
 *
 * Paseo-only module; never imported by Orca.
 */

import { exec, execFile } from "node:child_process";
import { access, lstat, mkdir, readdir, readlink, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const PLUGIN_IDS = new Set(["quotamax", "quota-advisor"]);
const SKILL_FOLDERS = [".agents", ".claude", ".codex"] as const;

export type SkillVariant = "none" | "standard" | "pro";
export type SkillInstallState = "missing" | "current" | "outdated" | "foreign";

export interface SkillStatusResult {
  active: SkillVariant;
  state: SkillInstallState;
  pluginDirectory: string | null;
  legacyQuotaAdvisorFound: boolean;
  error?: string;
}

const VARIANT_TO_NAME: Record<Exclude<SkillVariant, "none">, string> = {
  standard: "quotamax",
  pro: "quotamax-pro",
};

function skillPathsFor(skillName: string, home = homedir()): string[] {
  return SKILL_FOLDERS.map((folder) => join(home, folder, "skills", skillName));
}

function skillSource(pluginDirectory: string, skillName: string): string {
  return join(pluginDirectory, "skills", skillName);
}

async function checkSinglePath(
  linkPath: string,
  skillName: string,
  pluginDirectory: string
): Promise<SkillInstallState> {
  const stats = await lstat(linkPath).catch(() => null);
  if (!stats) return "missing";
  if (!stats.isSymbolicLink()) return "foreign";
  const target = resolve(dirname(linkPath), await readlink(linkPath));
  if (target === resolve(skillSource(pluginDirectory, skillName))) return "current";
  return basename(target) === skillName && basename(dirname(target)) === "skills"
    ? "outdated"
    : "foreign";
}

async function checkVariantState(
  skillName: string,
  pluginDirectory: string,
  home = homedir()
): Promise<{ state: SkillInstallState; paths: Array<{ path: string; state: SkillInstallState }> }> {
  const paths = await Promise.all(
    skillPathsFor(skillName, home).map(async (p) => ({
      path: p,
      state: await checkSinglePath(p, skillName, pluginDirectory),
    }))
  );
  const states = paths.map((entry) => entry.state);
  const state: SkillInstallState = states.includes("outdated")
    ? "outdated"
    : states.includes("current") && states.includes("missing")
      ? "outdated"
      : states.includes("current")
        ? "current"
        : states.every((s) => s === "foreign")
          ? "foreign"
          : "missing";
  return { state, paths };
}

function paseoCommandCandidates(): string[] {
  const home = homedir();
  if (process.platform === "win32") {
    return ["paseo.cmd", "paseo"];
  }
  return [
    "paseo",
    join(home, ".local", "bin", "paseo"),
    "/usr/local/bin/paseo",
    "/opt/homebrew/bin/paseo",
  ];
}

function askPaseo(cli: string) {
  return process.platform === "win32"
    ? promisify(exec)(`"${cli}" plugin ls --json`)
    : promisify(execFile)(cli, ["plugin", "ls", "--json"]);
}

async function hasBundledSkills(dir: string): Promise<boolean> {
  try {
    await access(join(dir, "skills", "quotamax", "SKILL.md"));
    return true;
  } catch {
    return false;
  }
}

async function findPluginDirectoryFromFilesystem(home = homedir()): Promise<string | null> {
  const pluginsRoot = join(home, ".paseo", "plugins");
  let entries: string[];
  try {
    entries = await readdir(pluginsRoot);
  } catch {
    return null;
  }

  // Prefer quotamax / quota-advisor folders first, then any folder containing skills/quotamax/SKILL.md
  const ordered = [
    ...entries.filter((e) => PLUGIN_IDS.has(e)),
    ...entries.filter((e) => !PLUGIN_IDS.has(e)),
  ];

  const candidates: Array<{ dir: string; mtimeMs: number }> = [];
  for (const name of ordered) {
    const base = join(pluginsRoot, name);
    if (await hasBundledSkills(base)) {
      const st = await stat(base).catch(() => null);
      candidates.push({ dir: base, mtimeMs: st?.mtimeMs ?? 0 });
      continue;
    }
    const children = await readdir(base).catch(() => [] as string[]);
    for (const child of children) {
      for (const rel of [join(base, child, "checkout"), join(base, child)]) {
        if (await hasBundledSkills(rel)) {
          const st = await stat(rel).catch(() => null);
          candidates.push({ dir: rel, mtimeMs: st?.mtimeMs ?? 0 });
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.dir ?? null;
}

export async function findPluginDirectory(): Promise<string> {
  for (const cli of paseoCommandCandidates()) {
    try {
      const { stdout } = await askPaseo(cli);
      const parsed = JSON.parse(stdout) as Array<{ id?: string; name?: string; path?: string }>;
      const entry =
        parsed.find((p) => p.id && PLUGIN_IDS.has(p.id) && p.path) ??
        parsed.find((p) => p.name === "QuotaMax" && p.path);
      if (entry?.path && (await hasBundledSkills(entry.path))) {
        return entry.path;
      }
      // Fallback: check any listed plugin whose path actually holds our bundled skills
      for (const p of parsed) {
        if (p.path && (await hasBundledSkills(p.path))) {
          return p.path;
        }
      }
    } catch {
      // Try next candidate
    }
  }

  // Fallback when running under a desktop app whose PATH omits the paseo CLI
  const fsHit = await findPluginDirectoryFromFilesystem();
  if (fsHit) return fsHit;

  throw new Error("Could not find where QuotaMax is installed.");
}

async function hasLegacyQuotaAdvisorSkill(home = homedir()): Promise<boolean> {
  const legacyPath = join(home, ".agents", "skills", "quota-advisor");
  try {
    await access(legacyPath);
    return true;
  } catch {
    return false;
  }
}

async function unlinkManagedLinks(
  skillName: string,
  pluginDirectory: string,
  home = homedir()
): Promise<void> {
  const { paths } = await checkVariantState(skillName, pluginDirectory, home);
  for (const entry of paths) {
    if (entry.state === "current" || entry.state === "outdated") {
      await unlink(entry.path).catch(() => {});
    }
  }
}

async function linkVariant(
  skillName: string,
  pluginDirectory: string,
  home = homedir()
): Promise<void> {
  const src = skillSource(pluginDirectory, skillName);
  await access(src).catch(() => {
    throw new Error(`Bundled skill folder not found at ${src}`);
  });
  const { paths } = await checkVariantState(skillName, pluginDirectory, home);
  if (paths.every((entry) => entry.state === "foreign")) {
    throw new Error(
      `Skill paths for "${skillName}" already exist and were not created by QuotaMax.`
    );
  }
  for (const entry of paths) {
    if (entry.state !== "missing" && entry.state !== "outdated") continue;
    if (entry.state === "outdated") await unlink(entry.path);
    await mkdir(dirname(entry.path), { recursive: true });
    await symlink(src, entry.path, "junction");
  }
}

export async function getSkillStatus(home = homedir()): Promise<SkillStatusResult> {
  const legacyQuotaAdvisorFound = await hasLegacyQuotaAdvisorSkill(home);
  let pluginDirectory: string;
  try {
    pluginDirectory = await findPluginDirectory();
  } catch (err) {
    return {
      active: "none",
      state: "missing",
      pluginDirectory: null,
      legacyQuotaAdvisorFound,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const [std, pro] = await Promise.all([
    checkVariantState(VARIANT_TO_NAME.standard, pluginDirectory, home),
    checkVariantState(VARIANT_TO_NAME.pro, pluginDirectory, home),
  ]);

  if (pro.state === "current" || pro.state === "outdated") {
    return {
      active: "pro",
      state: pro.state,
      pluginDirectory,
      legacyQuotaAdvisorFound,
    };
  }
  if (std.state === "current" || std.state === "outdated") {
    return {
      active: "standard",
      state: std.state,
      pluginDirectory,
      legacyQuotaAdvisorFound,
    };
  }
  if (std.state === "foreign" || pro.state === "foreign") {
    return {
      active: "none",
      state: "foreign",
      pluginDirectory,
      legacyQuotaAdvisorFound,
    };
  }
  return {
    active: "none",
    state: "missing",
    pluginDirectory,
    legacyQuotaAdvisorFound,
  };
}

export async function setSkillVariant(
  variant: SkillVariant,
  home = homedir()
): Promise<SkillStatusResult> {
  const pluginDirectory = await findPluginDirectory();

  if (variant === "none") {
    await unlinkManagedLinks(VARIANT_TO_NAME.standard, pluginDirectory, home);
    await unlinkManagedLinks(VARIANT_TO_NAME.pro, pluginDirectory, home);
  } else if (variant === "standard") {
    await unlinkManagedLinks(VARIANT_TO_NAME.pro, pluginDirectory, home);
    await linkVariant(VARIANT_TO_NAME.standard, pluginDirectory, home);
  } else if (variant === "pro") {
    await unlinkManagedLinks(VARIANT_TO_NAME.standard, pluginDirectory, home);
    await linkVariant(VARIANT_TO_NAME.pro, pluginDirectory, home);
  }

  return getSkillStatus(home);
}
