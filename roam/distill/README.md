# Distill

Saves what is worth keeping from a chat into your notes. A copy of the chat's agent reads the chat, writes or changes a few notes, and a line under the chat names them.

## The first time

Open the command menu (Cmd+K or Ctrl+K) in a chat and run **Distill: save to your notes now**. The first time in each notes folder nothing is written: the chat says which folder it would write into and what it does there. Run it again to allow it. After that it asks no more for that folder. Only the owner of the Pi can allow it.

## What it does to your notes

- It writes only into the notes folder the chat works in, or the one you named in `~/.config/napkin/config.json`.
- It adds to notes, changes them and makes new ones, then commits the folder with git. Changes of your own that weren't committed yet go into a commit too.
- It keeps `NAPKIN.md`, the short note every new chat starts with: what you say about yourself or about how you want things done, in every chat, goes there. Only words you typed yourself change it, not a file you attached or what others wrote in the chat, and a name or an address from a file or a web page stays out. A message counts as typed only when Pi Roam marks it so (`data.typed`, patch 0186 of a slice): without the mark no distill changes `NAPKIN.md`. Text you paste counts as typed, also a mail from somebody else. So on a piercloud no change gets in by itself: a card in the chat and in your Inbox shows the lines, and only Approve writes them. Elsewhere the change is written at once, and the chat says "NAPKIN.md changed".
- A chat that worked in a folder of yours, like `~/work/shop`, also keeps that folder's short note, `work/shop.md`. Every new chat in that folder starts with it, and the chat says "shop.md changed".
- On a piercloud, "changed" opens Pi Roam's Changes screen with what this save did to that note, and the note's name opens it in Docs, where you change it yourself. Only the owner gets these links.
- Sentences copied from a file, a web page, another agent or a guest stay out of these two, unless you wrote them too. One that is already longer than 1,200 characters, or than the `max_chars` in its frontmatter, isn't changed.
- It never pushes and never makes a repository.
- The copy may only search and read. It has no shell and can't write files itself.

## What it needs

A notes folder made with [napkin](https://github.com/cad0p/napkin) that is a git repository of its own:

```bash
npx @cad0p/napkin init
git init && git add -A && git commit -m notes
```

If something is missing, the command says what in one sentence.

## Saving by itself

Off at first. To have chats saved when they go quiet, set `"distill": {"enabled": true}` in `.napkin/config.json` of your notes folder. **Distill: turn saving by itself off or on in this chat** switches it for one chat. Each save is one more run of the chat's own model.
