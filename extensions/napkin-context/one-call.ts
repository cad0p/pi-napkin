/**
 * This extension, one call per process: for an agent that isn't the pi CLI (Pi Roam, bb), run where its tools run.
 *
 * IT IS THE SAME EXTENSION. index.ts is loaded as pi loads it, against an API object that only keeps what it registers:
 * its tools, its section of the system prompt and its message come out as they do in pi, texts included. Nothing about
 * a vault is decided here, also not which one: that is findVault from the working folder, as in pi.
 *
 *   node context-tool.mjs '{"op":"tools"}'                                   {"tools": [...]}   its declarations
 *   node context-tool.mjs '{"op":"prompt"}'                                  {"section": "..."} for the system prompt
 *   node context-tool.mjs '{"op":"message"}'                                 {"messages": ["..."]} what a session starts with, once a chat, or {"error": "..."}
 *   node context-tool.mjs '{"op":"call","tool":"kb_read","params":{...}}'    {"content": [...]} or {"error": "..."}
 *
 * Built into context-tool.mjs by scripts/build-helper.mjs: plain node can't load this package's TypeScript.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NAPKIN_CONTEXT_CUSTOM_TYPE } from "../shared/custom-types";
import napkinContext, { __overviewBuildsPending } from "./index";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Tool = {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  parameters: unknown;
  execute(
    id: string,
    params: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ): Promise<{ content: unknown }>;
};

export async function answer(
  request: { op?: string; tool?: string; params?: unknown },
  cwd: string,
): Promise<Record<string, unknown>> {
  const tools: Tool[] = [];
  const handlers = new Map<string, Handler>();
  const messages: string[] = [];
  // What the extension warns a person of: here, that the overview could not be built or placed.
  const warnings: string[] = [];
  napkinContext({
    registerTool: (tool: Tool) => tools.push(tool),
    registerMessageRenderer: () => {},
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    sendMessage: (sent: { content: string }) => {
      messages.push(sent.content);
    },
  } as unknown as ExtensionAPI);
  /** A session's start; one that already has the overview builds none. */
  const start = (had: boolean) =>
    handlers.get("session_start")?.(
      {},
      {
        cwd,
        hasUI: true,
        ui: {
          notify: (text: string) => warnings.push(text),
          setStatus: () => {},
          theme: { fg: (_color: string, text: string) => text },
        },
        sessionManager: {
          getEntries: () =>
            had
              ? [
                  {
                    type: "custom_message",
                    customType: NAPKIN_CONTEXT_CUSTOM_TYPE,
                  },
                ]
              : [],
        },
      },
    );
  if (request.op === "tools")
    return {
      tools: tools.map(
        ({ name, label, description, promptSnippet, parameters }) => ({
          name,
          label,
          description,
          promptSnippet,
          parameters,
        }),
      ),
    };
  if (request.op === "prompt") {
    await start(true);
    const sections: { napkin?: string } = {};
    handlers.get("before_agent_start")?.(
      { systemPromptOptions: { sections } },
      {},
    );
    return { section: sections.napkin };
  }
  if (request.op === "message") {
    await start(false);
    while (__overviewBuildsPending.count > 0)
      await new Promise((resolve) => setTimeout(resolve, 20));
    // Also with other messages there: the host asks again and gives them all at once.
    return warnings.length > 0 ? { error: warnings.join("; ") } : { messages };
  }
  const tool = tools.find((one) => one.name === request.tool);
  if (request.op !== "call" || tool === undefined)
    return { error: "no such call" };
  try {
    const { content } = await tool.execute(
      "",
      request.params ?? {},
      undefined,
      undefined,
      { cwd },
    );
    return { content };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
