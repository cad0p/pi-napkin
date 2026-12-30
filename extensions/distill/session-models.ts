/**
 * The chat's own list of models, for the distill child.
 *
 * The child is a new pi (`pi --session <fork> -p`), so without `--models` it
 * goes on with the settings' list when its model fails, also when the chat is
 * limited to fewer: by `pi --models`, by `/scoped-models` or by an agent
 * profile. In a chat without a limit the live list IS the settings' one, so
 * passing it changes nothing there. A `distill.model` is still asked first:
 * `--model` picks the start, this list is what follows it.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isUsableSessionName } from "./distill-session-name";

/** `pi --models` for this chat, or undefined when it has no list (or a pi before 0.86 doesn't tell). */
export function sessionModels(
  ctx: Partial<Pick<ExtensionContext, "scopedModels">>,
): string | undefined {
  let list: ExtensionContext["scopedModels"] | undefined;
  try {
    list = ctx.scopedModels;
  } catch {
    // A shutdown handler that outlived its session: pi's getters throw.
  }
  const models = (list ?? [])
    .map(
      ({ model, thinkingLevel }) =>
        `${model.provider}/${model.id}${thinkingLevel ? `:${thinkingLevel}` : ""}`,
    )
    .join(",");
  return isUsableSessionName(models) ? models : undefined;
}
