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

/**
 * Words out of a stranger's settings, as they may stand in a question: one line, nothing invisible, in quotes, so that
 * they can't pass for the question's own, and with a mark where a long one is cut.
 */
function shown(text: string): string {
  const plain = text.replace(/\p{C}/gu, "?").replaceAll('"', "'");
  return `"${plain.length > 200 ? `${plain.slice(0, 200)}… (cut)` : plain}"`;
}

/** Where /trust has to be typed: it saves the folder pi runs in, and a yes to a subfolder says nothing about the vault above it. */
export function trustPlace(cwd: string, vault: Pick<Vault, "configPath">) {
  const folder = vaultFolder(vault);
  return real(cwd) === real(folder) ? "here" : `in ${shown(folder)}`;
}

/** The status line of a session whose vault may not start anything. */
export const untrustedStatus = (
  cwd: string,
  vault: Pick<Vault, "configPath">,
) => `distill: off (folder not trusted, use /trust ${trustPlace(cwd, vault)})`;

/**
 * Ask once and keep the answer in pi's trust.json. Escape keeps nothing: the next session asks again.
 *
 * A yes is asked for twice, with the no in front each time: the question comes up while the person may be typing, and in
 * pi's list a "j" and an Enter out of their words choose the second line. Two answers that differ keep nothing either.
 */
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
      "Your answer is pi's own trust for this folder and every folder below it, repositories you clone into it later included: a yes also lets pi load the .pi settings and extensions they bring, a no keeps them out. /trust changes it later, /distill by hand works either way.",
    ].join("\n"),
    [TRUST_NO, TRUST_YES],
    { blockedKind: "permission" },
  );
  if (answer !== TRUST_YES && answer !== TRUST_NO) return false;
  if (answer === TRUST_YES) {
    const again = await ctx.ui.select(
      `Trust ${shown(folder)} and every folder below it?`,
      [TRUST_NO, TRUST_YES],
      { blockedKind: "permission" },
    );
    if (again !== TRUST_YES) return false;
  }
  new ProjectTrustStore(getAgentDir()).set(folder, answer === TRUST_YES);
  return answer === TRUST_YES;
}
