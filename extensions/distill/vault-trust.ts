import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findVault, type VaultInfo } from "@cad0p/napkin/vault";
import {
  type ExtensionContext,
  getAgentDir,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";

/**
 * Whether a vault may start a distill by itself (issue #292).
 *
 * A repository can bring its own `.napkin/` along, with `distill.enabled: true`.
 * Whoever clones it never asked for that: their chats would be summed up on their
 * account, committed to that repository and pushed. So the settings of a vault that
 * is found around the chat's folder count only after a yes that pi has saved for
 * that folder in its own `trust.json`.
 *
 * `ctx.isProjectTrusted()` can't answer this alone: pi asks only about folders with
 * `.pi` resources or `.agents/skills`, and calls every other folder trusted.
 */
export type VaultTrust = "yes" | "no" | "unasked";

type Vault = Pick<VaultInfo, "configPath" | "contentPath">;

function real(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The vault the person named in their own `~/.config/napkin/config.json`.
 *
 * Both folders have to match. A cloned `.napkin` can point its notes at somebody's
 * own vault (`vault.root`), and can itself be a link to that vault's settings: each
 * would pass a comparison of only one of them.
 */
function isOwnVault(vault: Vault): boolean {
  try {
    // From the root there is nothing to find on the way up, so this is the named one.
    const own = findVault(path.parse(os.homedir()).root);
    return (
      real(own.configPath) === real(vault.configPath) &&
      real(own.contentPath) === real(vault.contentPath)
    );
  } catch {
    return false;
  }
}

/** The folder a vault came with: the one that holds `.napkin/` (or `.obsidian/.napkin/`). */
export function vaultFolder(vault: Pick<Vault, "configPath">): string {
  const holder = path.dirname(vault.configPath);
  return path.basename(holder) === ".obsidian" ? path.dirname(holder) : holder;
}

export function vaultTrust(
  ctx: Pick<ExtensionContext, "cwd"> &
    Partial<Pick<ExtensionContext, "isProjectTrusted">>,
  vault: Vault,
): VaultTrust {
  if (isOwnVault(vault)) return "yes";
  try {
    const store = new ProjectTrustStore(getAgentDir());
    // A no counts for this session too when it isn't saved: --no-approve, "this session only".
    if (store.get(ctx.cwd) === false || ctx.isProjectTrusted?.() === false)
      return "no";
    const saved = store.get(vaultFolder(vault));
    return saved === null ? "unasked" : saved ? "yes" : "no";
  } catch {
    // An unreadable trust.json, or a ctx that is gone: nothing starts by itself.
    return "no";
  }
}

// The first one is what a stray Enter takes.
export const TRUST_NO = "No, don't save by itself and don't trust this folder";
export const TRUST_YES = "Yes, trust this folder";

/** The status line of a session whose vault may not start anything. */
export const UNTRUSTED_STATUS = "distill: off (folder not trusted, see /trust)";

/** Words out of a stranger's settings, as they may stand in a question: one line, nothing invisible, not endless. */
const shown = (text: string) => text.replace(/\p{C}/gu, "?").slice(0, 200);

/** Ask once and keep the answer in pi's trust.json. Escape keeps nothing: the next session asks again. */
export async function askVaultTrust(
  ctx: Pick<ExtensionContext, "ui">,
  vault: Vault,
  model: string | undefined,
): Promise<boolean> {
  const folder = vaultFolder(vault);
  const answer = await ctx.ui.select(
    [
      "Save chats from this folder into its notes by itself?",
      shown(folder),
      "",
      "This folder brings a notes vault whose settings switch auto-distill on. Your chats here would be summed up on your account" +
        (model ? ` with ${shown(model)}` : "") +
        `, committed to ${shown(vault.contentPath)} and pushed to that repository's remote.`,
      "",
      "Your answer is pi's own trust for this folder: a yes also lets pi load its .pi settings and extensions, a no keeps them out. /trust changes it later, /distill by hand works either way.",
    ].join("\n"),
    [TRUST_NO, TRUST_YES],
    { blockedKind: "permission" },
  );
  if (answer !== TRUST_YES && answer !== TRUST_NO) return false;
  new ProjectTrustStore(getAgentDir()).set(folder, answer === TRUST_YES);
  return answer === TRUST_YES;
}
