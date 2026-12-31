# Tutorial: Build Your First Prompt

<!-- illustrative-prompts: release_note -->

By the end of this page, one line turns any code change into a release-note
bullet:

```text
%clean >>release_note change:'Retry a failed card payment once before showing an error'
```

> - **Payments:** A failed card payment is now tried once more before you see an error.

`release_note` is a prompt you are about to make. Claude Prompts keeps its
instructions, so you write them once, run them by name, and change them with a
preview and a version history. Every step is a message you send in Claude Code,
and Claude calls the Claude Prompts tools for you. The replies below are from
one recorded session; Claude will word yours differently.

## 1. Install the plugin

Send these two commands, one at a time:

```text
/plugin marketplace add minipuft/minipuft-plugins
```

```text
/plugin install claude-prompts@minipuft
```

If the install summary tells you to run `/reload-plugins`, run it.

The plugin adds the Claude Prompts server and a set of hooks. One of them
watches for a line with `>>` before a prompt's id and tells Claude to pass that
line to the server.

The plugin runs on Node.js 22.13.0 or later and Python 3.10 or later. If
nothing in step 2 comes back from the server,
[check both](../guides/troubleshooting.md#check-nodejs-and-python-first).

## 2. Make the prompt

Before each Claude Prompts tool call, Claude Code asks you first. The call that
saves your prompt shows the whole draft, so that is where you read it and say
yes or no. Send:

```text
>>create_prompt purpose:'A prompt named release_note that turns a code change, given as an argument named change, into one release-note bullet'
```

`create_prompt` comes with the server. Claude drafts your prompt and has the
server check it, and Claude Code asks before each of those calls. The check
just before the save shows the same draft; the save is the question that reads
`action: "create"`, which may be scrolled above the choices. Shortened, with
`...` at each cut:

```text
...
 claude-prompts — Resource Manager Tool: (MCP)
...
 resource_type: "prompt"
 action: "create"
 id: "release_note"
 name: "Release Note"
 category: "documentation"
 description: "Turns a code change into one release-note bullet."
 user_message_template:
   │ Write one release-note bullet for this code change:
   │
   │ {{change}}
 ...
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for this tool in this project
   3. No
...
```

Choose `1. Yes` to save it, or `3. No` and tell Claude what to change. If the
draft uses an id other than `release_note` or an argument other than `change`,
ask for those names so the rest of this page matches. `2.` stops the questions
for that tool, and the same tool checks and saves, so choosing it early means
the draft is not shown before it is saved. The recorded session answered `1.`
each time, ten times in all.

Claude then reports:

> I created `release_note`. It takes one required argument, `change`, and a
> test render put the sample text into the template correctly. …

The files are in `<plugin data>/resources/prompts`, in a folder for the category
Claude chose (here `documentation`). `<plugin data>` is
`~/.claude/plugins/data/claude-prompts-minipuft`, a folder plugin updates leave
in place.

## 3. Run it

<!-- illustrative-prompts: release_note -->

Send:

```text
%clean >>release_note change:'Paginate /search results, 50 per page'
```

The server fills `change` into the template you made and hands it to Claude.
`%clean` asks for that template alone, without the guidance the server
otherwise adds (step 5). Claude answers:

> - Search results now come in pages of 50.

No bold yet. Step 4 adds it.

If you mistype the id, the hook gives Claude the closest prompt ids to offer
you.

## 4. Change it

<!-- illustrative-prompts: release_note -->

A reader scans release notes for the part of the product they use. Send:

```text
Update release_note so each bullet starts with the part of the product it changes, in bold. Show me a preview first.
```

Claude asks the server for a preview, which writes nothing, and answers:

> Here's the preview. Nothing has been written yet, and `release_note` is still
> at version 1.
>
> ```diff
>  Rules:
> -- Output exactly one bullet, starting with "- ", with no heading or commentary.
> +- Output exactly one bullet, with no heading or commentary.
> +- Start it with "- ", then the part of the product it changes in bold, like "- **Search:** ".
>  - Say what is now true for the person using the software, not what was edited.
>  - Use everyday words and one sentence.
>  - Claim only what the change shows.
> ```
>
> With this change, your last example should come out something like:
>
> - **Search:** Results now come in pages of 50.
>
> Should I apply it?

Send `Yes, apply it.` Claude saves version 2 and keeps version 1 in the
prompt's history. Nothing was restarted. Now give it a change of your own, such
as the line from the top of this page:

```text
%clean >>release_note change:'Retry a failed card payment once before showing an error'
```

> - **Payments:** A failed card payment is now tried once more before you see an error.

## 5. Without `%clean`

<!-- illustrative-prompts: release_note -->

```text
>>release_note change:'Retry a failed card payment once before showing an error'
```

Without `%clean`, the server wraps your template in a reasoning framework, a
set of steps it asks Claude to think in. Depending on the folder the prompt is
saved in, it can also add gates, criteria for the answer, and sometimes a
list of headings to answer under and a `Continue` line Claude uses to send its
answer back. For a one-line answer like this bullet, keep `%clean`. Leave it off for
work you want Claude to reason through in steps.

## Next

- **Two steps in a row.** [Chains](../concepts/chains-lifecycle.md) starts
  from `release_note` and hands its bullet to a second prompt.
- **The files behind it.** [Where Your Prompt Lives](../guides/prompt-files.md)
  shows what the server wrote and how to ask where any prompt is kept.
- **Criteria of your own.** The [Gates Guide](../guides/gates.md) shows how to
  add gates of your own.
