# Notes for the agent

The agent in a chat searches and reads your notes: a folder of Markdown files, such as an Obsidian vault, set up with [napkin](https://github.com/cad0p/napkin).

- **What it gets by itself.** A new chat starts with your `NAPKIN.md`, the notes about the folder it works in, and an overview of the rest. An overview that takes longer to build comes when the agent has finished its first answer. When the agent goes back to an earlier point of the chat ([pi-tree-navigator](https://github.com/cad0p/pi-tree-navigator)), it is told what has changed in them since.
- **What it can do.** It has three tools: `kb_search` finds notes, `kb_read` reads one, `kb_outline` lists a note's headings. They only read.
- **Which notes.** Those of the folder the chat works in, or of a folder above it. If there are none, those of the folder you named in `~/.config/napkin/config.json`.

## Make a notes folder

In the folder for your notes, on the machine Pi Roam runs on:

```bash
npx @cad0p/napkin init
```

The first folder you make this way is also the one for chats that work elsewhere.

Without a notes folder nothing happens, and the tools say so. If the folder you named is gone, one line in a chat says that, once. A chat that runs on another machine can't read your notes, and says that in one line.
