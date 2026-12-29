// SPDX-License-Identifier: MIT
// Part of pi-napkin.

import type { Plugin, PredicateShape } from "@cad0p/pi-steering";
import {
  noteFrontmatterValid,
  reconstructEdit,
  refusalReason,
  resolveTargetPath,
  resultingContent,
  targetsVaultNote,
} from "./frontmatter.ts";
import {
  addsSecret,
  addsSecretReason,
  opsRefused,
  opsRefusedReason,
} from "./note-gate.ts";
import { isNapkinVault, isNapkinVaultDir } from "./predicates.ts";

declare global {
  /**
   * `when.isNapkinVault` — true when the effective cwd is inside a
   * napkin vault (read-only `.napkin/`-marker walk-up). Registered
   * by the napkin steering plugin; usable by any config that lists
   * the plugin. Fail-closed: unknown cwd → `"unknown"` sentinel.
   */
  interface PiSteeringPredicates {
    isNapkinVault: PredicateShape<boolean>;
    /**
     * when.targetsVaultNote - the write/edit target path (resolved the way
     * pi resolves it: "@" stripped, Unicode spaces folded, "~" expanded)
     * lies inside a napkin vault. Registered by the napkin steering
     * plugin. Fail-closed: an unresolvable path is the "unknown"
     * sentinel, so the rule's onUnknown policy decides.
     */
    targetsVaultNote: PredicateShape<boolean>;
    /**
     * when.noteFrontmatterValid - the RESULTING content of the call
     * carries no error-class frontmatter issue per napkin's validator.
     * Registered by the napkin steering plugin.
     */
    noteFrontmatterValid: PredicateShape<boolean>;
    /**
     * when.addsSecret - the call puts a password or a key into the note
     * that was not in it (see ./note-rules.ts).
     */
    addsSecret: PredicateShape<boolean>;
    /**
     * when.opsRefused - the call leaves a distill ops file with a secret in
     * it, or with an op on a file agents obey.
     */
    opsRefused: PredicateShape<boolean>;
  }
}

/**
 * The napkin steering plugin for `@cad0p/pi-steering`.
 *
 * Subpath import: `@cad0p/pi-napkin/steering`.
 *
 * Registers (in the terms of `Plugin`):
 *
 *   - `predicates`     - `isNapkinVault` (see `./predicates.ts` for
 *                         the fail-closed contract).
 *   - `exemptions`     - carve-outs of the shipped git-plugin rules
 *                         `no-main-commit` / `no-main-commit-github`
 *                         when `when.isNapkinVault` matches. The
 *                         napkin workflow legitimately commits +
 *                         pushes to `main` inside vaults (note edits,
 *                         the distill pipeline's scratch worktrees),
 *                         so the guards stay ACTIVE everywhere else.
 *
 * This is the clean replacement for the hand-rolled global
 * carve-out pattern (`...rule, not: { cwd: VAULT_DIRS }` copies +
 * `disabledRules`), which did NOT compose across plugins: exemptions
 * ACCUMULATE (union) across plugins and config layers, and target
 * the shipped rule names — a stable public contract — so other tools
 * can carve the same guards for other repo types without touching
 * this plugin.
 *
 * Exemption clauses are STRICTLY fail-closed: `onUnknown` cannot be
 * written anywhere inside them (type-level ban + load-time
 * rejection), and unknown walker cwd never exempts — the target
 * rule's own `onUnknown:` policy decides, so the guard still fires
 * on an unresolvable cwd.
 *
 * No pi extension runtime involved: this module is a plain library
 * with a single non-builtin runtime import (`@cad0p/napkin`, itself
 * a plain library shipping compiled dist JS — all pi-steering
 * imports are type-only and erased by node's type stripping), so
 * the steering global config can import it without pi being
 * involved.
 *
 * Opt-in: nothing happens until the user lists this plugin next to
 * the git plugin:
 *
 * ```ts
 * import { defineConfig } from "@cad0p/pi-steering";
 * import gitPlugin from "@cad0p/pi-steering/plugins/git";
 * import napkinSteeringPlugin from "@cad0p/pi-napkin/steering";
 *
 * export default defineConfig({
 *   plugins: [gitPlugin, napkinSteeringPlugin],
 * });
 * ```
 *
 * `gitPlugin` MUST be listed alongside: the exemptions target its
 * rule names, and a missing target surfaces `exemption-orphan`
 * warnings with no carve-out.
 */
const napkinSteeringPlugin = {
  name: "napkin",
  predicates: {
    isNapkinVault,
    targetsVaultNote,
    noteFrontmatterValid,
    addsSecret,
    opsRefused,
  },
  rules: [
    {
      name: "no-secret-in-note-write",
      tool: "write",
      field: "path",
      pattern: /\.md$/i,
      when: { targetsVaultNote: true, addsSecret: true },
      reason: addsSecretReason,
    },
    {
      name: "no-secret-in-note-edit",
      tool: "edit",
      field: "path",
      pattern: /\.md$/i,
      when: { targetsVaultNote: true, addsSecret: true },
      reason: addsSecretReason,
    },
    {
      name: "no-refused-distill-ops-write",
      tool: "write",
      field: "path",
      pattern: /(?:^|\/)ops[^/]*\.json$/i,
      when: { opsRefused: true },
      reason: opsRefusedReason,
    },
    {
      name: "no-refused-distill-ops-edit",
      tool: "edit",
      field: "path",
      pattern: /(?:^|\/)ops[^/]*\.json$/i,
      when: { opsRefused: true },
      reason: opsRefusedReason,
    },
    {
      name: "no-invalid-frontmatter-write",
      tool: "write",
      field: "path",
      pattern: /\.md$/i,
      when: { targetsVaultNote: true, not: { noteFrontmatterValid: true } },
      reason: refusalReason,
    },
    {
      name: "no-invalid-frontmatter-edit",
      tool: "edit",
      field: "path",
      pattern: /\.md$/i,
      when: { targetsVaultNote: true, not: { noteFrontmatterValid: true } },
      reason: refusalReason,
    },
  ],
  exemptions: [
    { rule: "no-main-commit", when: { isNapkinVault: true } },
    { rule: "no-main-commit-github", when: { isNapkinVault: true } },
  ],
} as const satisfies Plugin;

export default napkinSteeringPlugin;

// Named re-exports for consumers that want to pick pieces (e.g. a
// test harness constructing a minimal config that uses only the
// predicate without the shipped exemptions).
export {
  isNapkinVault,
  isNapkinVaultDir,
  napkinSteeringPlugin,
  noteFrontmatterValid,
  reconstructEdit,
  refusalReason,
  resolveTargetPath,
  resultingContent,
  targetsVaultNote,
};
