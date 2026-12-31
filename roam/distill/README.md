# Distill

Saves what is worth keeping from a chat into your notes. A copy of the chat's agent reads the chat, writes or changes a few notes, and a line under the chat names them.

## The first time

Open the command menu (Cmd+K or Ctrl+K) in a chat and run **Distill: save to your notes now**. The first time in each notes folder nothing is written: the chat says which folder it would write into and what it does there. Run it again to allow it. After that it asks no more for that folder. Only the owner of the Pi can allow it.

## What it does to your notes

- It writes only into the notes folder the chat works in, or the one you named in `~/.config/napkin/config.json`.
- It adds to notes, changes them and makes new ones, then commits the folder with git. Changes of your own that weren't committed yet go into a commit too.
- A chat that worked in a folder of yours, like `~/work/shop`, also keeps that folder's short note, `work/shop.md`. Every new chat in that folder starts with it. Sentences copied from a file, a web page, another agent or a guest stay out of it, unless you wrote them too. A note of yours that is already longer than 1,200 characters is never shortened.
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
