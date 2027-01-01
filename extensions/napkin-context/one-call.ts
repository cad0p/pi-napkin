/**
 * This extension, one call per process: for an agent that isn't the pi CLI (Pi Roam, bb), run where its tools run.
 *
 * IT IS THE SAME EXTENSION. index.ts is loaded as pi loads it, against an API object that only keeps what it registers:
 * its tools, its section of the system prompt and its message come out as they do in pi, texts included. Nothing about
 * a vault is decided here, also not which one: that is findVault from the working folder, as in pi.
 *
 *   node context-tool.mjs '{"op":"tools"}'                                   {"tools": [...]}   its declarations
 *   node context-tool.mjs '{"op":"prompt"}'                                  {"section": "..."} for the system prompt
 *   node context-tool.mjs '{"op":"notes"}'                                   {"messages": ["..."]} what a session starts with at once: its folders' notes; "notes" has them one by one, when there is a vault, and "kept" says which of them a distill keeps, also before they exist
 *   node context-tool.mjs '{"op":"message"}'                                 {"messages": ["..."]} and once it is built: the overview, or {"error": "..."}; "warnings" beside it when its database failed;
 *                                                                            without a vault none, and "person": "..." when one is set that can't be opened
 *   node context-tool.mjs '{"op":"call","tool":"kb_read","params":{...}}'    {"content": [...]} or {"error": "..."}
 *
 * Built into context-tool.mjs by scripts/build-helper.mjs: plain node can't load this package's TypeScript.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { findVault, globalConfigPath } from "@cad0p/napkin/vault";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderNotes } from "../shared/context-refresh";
import {
  NAPKIN_CONTEXT_CUSTOM_TYPE,
  NAPKIN_NOTES_CUSTOM_TYPE,
} from "../shared/custom-types";
import { keptNotes, readNotes } from "../shared/folder-notes";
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

/**
 * What a person is told of a vault that can't be opened, and nothing where none is set. NOT FOR THE MODEL: the pi CLI
 * gives it napkin's own words before the first message, but an app's message can arrive in the middle of a task, and a
 * model that read "run napkin init" there dropped what it was doing. The tools still answer with those words.
 */
function unusable(error: unknown): { person?: string } {
  if (!(error instanceof Error) || error.name !== "VaultNotFoundError")
    return {};
  if (!error.message.startsWith("No napkin vault found"))
    return {
      person:
        "The notes folder of this chat was set up by an old napkin and can't be opened. Ask your agent to search your notes: what it gets back says how to repair them.",
    };
  const file = globalConfigPath();
  let named: unknown;
  try {
    named = JSON.parse(fs.readFileSync(file, "utf-8")).vault;
  } catch {
    // No such file, or one napkin can't read either: no vault is set.
  }
  if (typeof named !== "string" || named === "") return {};
  const folder = /^~(?=\/|$)/.test(named)
    ? named
    : path.resolve(path.dirname(file), named);
  return {
    person: `Your notes folder, ${folder}, is gone or holds no napkin vault. Ask your agent to find your notes and to correct ${file}.`,
  };
}

/**
 * The vault one chat reads — and, in a shared room, ONLY the room's own.
 *
 * A chat of a shared room works in the room's folder, and the room's notes are the room's own. Napkin's rule is the
 * folder a chat is inside, wherever that is: in a room that rule walks up out of the room and can land in a vault above
 * it, which on a piercloud is the owner's — and a guest would then be read the owner's notes. So under the piercloud's
 * shared base (PC_SHARED_BASE, where rooms live) the vault is the room's folder or below it, or there is none. Every
 * other chat keeps napkin's rule untouched, an ordinary chat's vault being anywhere at all.
 *
 * (pc-tenant's zone file pc-napkin-context says the opposite for a folder with no vault — "A VAULT ABOVE THE CHAT IS THE
 * CLI'S OWN ANSWER" — because a chat in ~/work should find the vault at ~. That stays true for an ordinary chat; this
 * rule is only about a room, whose folder is the whole of what a guest may read.)
 *
 * EVERY answer of this tool goes through here (every op but "tools", which reads no vault at all): the notes, the
 * overview, the system-prompt section and the tools' own calls. A wall that only stopped two of them would leave
 * `kb_search` and `kb_read` reading what the other two refuse.
 *
 * Paths are compared AFTER resolving links (a room's folder or a vault can be a symlink, and a base that is one would
 * otherwise fail open), and the room is the FIRST FOLDER UNDER THE BASE, not the chat's own folder: a chat working in a
 * subfolder of a room still reads the room's vault. A path that can't be resolved answers like no vault (closed, never
 * open).
 */
const vaultOf = (cwd: string): string | undefined => {
  const found = findVault(cwd).contentPath;
  const base = process.env.PC_SHARED_BASE ?? "";
  if (base === "") return found;
  const real = (one: string): string | undefined => {
    try {
      return fs.realpathSync.native(one);
    } catch {
      return undefined;
    }
  };
  const room = real(base);
  const at = real(cwd);
  if (room === undefined || at === undefined) return undefined;
  const under = (child: string, parent: string): boolean =>
    child === parent ||
    child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  // Outside the shared base this is an ordinary chat: napkin's own answer, anywhere.
  if (!under(at, room)) return found;
  const rest = at === room ? "" : at.slice(room.length).replace(/^\/+/u, "");
  const ofRoom = rest === "" ? room : path.join(room, rest.split(path.sep)[0]);
  const vault = real(found);
  return vault !== undefined && under(vault, ofRoom) ? found : undefined;
};

/** What a room's chat is told when its own folder holds no vault: no notes are searched or read here, and a vault
 * made in this folder is the room's own. */
const ROOM_NO_VAULT =
  "This folder holds no napkin vault of its own, and a shared room reads only its own notes. Nothing was searched or read.";

export async function answer(
  request: { op?: string; tool?: string; params?: unknown },
  cwd: string,
): Promise<Record<string, unknown>> {
  const tools: Tool[] = [];
  const handlers = new Map<string, Handler>();
  const messages: string[] = [];
  // What the extension warns a person of: no overview, or one whose database failed.
  const warnings: string[] = [];
  napkinContext({
    registerTool: (tool: Tool) => tools.push(tool),
    registerMessageRenderer: () => {},
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    sendMessage: (sent: { customType: string; content: string }) => {
      if (sent.customType !== NAPKIN_NOTES_CUSTOM_TYPE)
        messages.push(sent.content);
    },
  } as unknown as ExtensionAPI);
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
  // THE WALL, asked once for every op that reads a vault (see vaultOf): a shared room's chat with no vault of its own is
  // told nothing of any vault, by any of its answers — the notes, the overview, the system-prompt section, a tool call.
  let vault: string | undefined;
  let person: string | undefined;
  try {
    vault = vaultOf(cwd);
  } catch (error) {
    person = unusable(error).person;
  }
  if (vault === undefined) {
    if (request.op === "prompt") return { section: undefined };
    if (request.op === "call") return { error: person ?? ROOM_NO_VAULT };
    return person === undefined ? { messages: [] } : { messages: [], person };
  }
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
  if (request.op === "notes") {
    const notes = readNotes(cwd, vault);
    const text = renderNotes(notes);
    return {
      messages: text === "" ? [] : [text],
      notes,
      kept: keptNotes(cwd, vault),
    };
  }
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
    if (warnings.length === 0) return { messages };
    return messages.length > 0
      ? { messages, warnings }
      : { error: warnings.join("; ") };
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
