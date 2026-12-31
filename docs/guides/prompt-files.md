# Where Your Prompt Lives

You made `release_note` in [the first tutorial](../tutorials/build-first-prompt.md).
This page shows the files the server saved for it, so you can read them or edit
them by hand, and how to ask where any prompt is kept.

Your prompts live in the Claude Code plugin's data folder,
`~/.claude/plugins/data/claude-prompts-minipuft`, written `<plugin data>` below.
Claude Code replaces the folder it installed the plugin into on every update,
and leaves this one in place. If your project has a `.claude-prompts/` folder,
prompts you make there are saved in it instead
([Your Own Resources](custom-resources.md#where-a-new-resource-is-saved)).

## The folder the server wrote

The server files each prompt under a folder for its category, then a folder for
its id. In the tutorial's recorded session, Claude chose `documentation`:

```text
<plugin data>/resources/prompts/documentation/release_note/
├── prompt.yaml
└── user-message.md
```

`prompt.yaml` holds the prompt's settings and names the template file:

```yaml
id: release_note
name: Release Note
description: Turns a code change into one release-note bullet.
category: documentation
userMessageTemplateFile: user-message.md
arguments:
  - name: change
    type: string
    description: "The code change: a diff, commit message or plain description."
    required: true
```

`user-message.md` holds the template. `{{change}}` marks where the argument's
value goes. After the tutorial's step 4 it reads:

```markdown
Write one release-note bullet for this code change:

{{change}}

Rules:

- Output exactly one bullet, with no heading or commentary.
- Start it with "- ", then the part of the product it changes in bold, like "- **Search:** ".
- Say what is now true for the person using the software, not what was edited.
- Use everyday words and one sentence.
- Claim only what the change shows.
```

More fields are described in the
[Prompt YAML Schema](../reference/prompt-yaml-schema.md).

## One file per prompt

The server also loads a prompt kept in a single file named after its id, with
the template inline. Here is the same prompt as
`<plugin data>/resources/prompts/documentation/release_note.yaml`:

```yaml
id: release_note
name: Release Note
description: Turns a code change into one release-note bullet.
userMessageTemplate: |-
  Write one release-note bullet for this code change:

  {{change}}

  Rules:
  - Output exactly one bullet, with no heading or commentary.
  - Start it with "- ", then the part of the product it changes in bold, like "- **Search:** ".
  - Say what is now true for the person using the software, not what was edited.
  - Use everyday words and one sentence.
  - Claim only what the change shows.
arguments:
  - name: change
    type: string
    description: "The code change: a diff, commit message or plain description."
    required: true
```

Use one layout per prompt. While the folder exists, the server serves the
folder and passes over the file without saying so. A change made through Claude
turns a single file back into a folder.

## Editing the files by hand

A file you change under `<plugin data>/resources/prompts` reloads while the
server runs, usually within ten seconds, and gets a version as a tool write
does. It skips the preview. To see a change before it is saved, ask Claude to
make it. More in [Your Own Resources](custom-resources.md#edit-files-by-hand).

## Ask where a prompt is kept

Send:

```text
Inspect the release_note prompt. Where is it kept, and where would a change to it be written?
```

Claude calls `resource_manager` with `action:"inspect"`. For `release_note` the
reply ends:

```text
Write forecast (default location): "release_note" would be edited in place at <plugin data>/resources/prompts.
```

The same reply carries these fields for Claude to read:

| Field            | What it tells you                                                                 |
| ---------------- | --------------------------------------------------------------------------------- |
| `resource_root`  | The directory the server writes new and changed prompts to                        |
| `source_root`    | The directory this prompt was loaded from                                         |
| `write_forecast` | Whether a change would edit this prompt in place or copy it; `summary` says which |
| `locations`      | Each folder prompts load from, and whether it holds this one                      |

## A prompt that ships with the server

Prompts such as `create_prompt` load from the plugin's install folder, which an
update replaces. So the server will not change one there. To change one, ask
Claude to save your copy with `location:"profile"`: the copy goes in your data
folder and is served in place of the shipped prompt. An update that names no
location is refused, and the reply lists the folders you may name.
[Your Own Resources](custom-resources.md#go-back-to-the-shipped-resource) shows
how to go back to the shipped prompt.
