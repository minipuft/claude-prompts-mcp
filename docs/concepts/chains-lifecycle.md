<!-- diataxis: explanation -->

# Chains

This line writes a release note, then a short post from it:

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
```

`release_note` is the prompt from [the first tutorial](../tutorials/build-first-prompt.md), and you
make `announcement` below. `%clean` leaves out the reasoning framework and the review criteria.
Between the two steps you can read the note, change it, stop to talk, or give the post to another
agent.

## Make the second prompt

Send Claude this:

```text
Write me a prompt called announcement that turns a release note into a two-sentence post.
It takes no arguments. Put {{previous_step_output}} where the release note goes.
```

Claude writes the wording and saves it. Ours reads:

```text
Turn this release note into a two-sentence post for the people who use the software:

{{previous_step_output}}
```

If yours has no `{{previous_step_output}}`, ask Claude to put it in.

## Run it

Send the chain line. The server gives Claude the first prompt and nothing of the second. Shortened,
its reply reads:

```text
Write one release-note bullet of at most 20 words for this change, in words a user of the software would recognize:

Search results now load in pages of 50
...
Chain: chain-release_note#1
→ Progress 1/2
```

`chain-release_note#1` is the run ID, which Claude sends back with each answer. Suppose its first
answer is:

```text
- Search results now load 50 at a time, so long lists open faster.
```

The server replies with the second prompt:

```text
Turn this release note into a two-sentence post for the people who use the software:

- Search results now load 50 at a time, so long lists open faster.
...
Chain: chain-release_note#1
→ Progress 2/2
```

Claude sends the post, and the server closes the run with `✓ Chain complete (2/2)`. Claude Code does
all of this without stopping, then shows you both answers:

```text
Release note
- Search results now load 50 at a time, so long lists open faster.

Announcement
Search results now load 50 at a time. That means your long lists open faster.
```

You said pages of 50. Nobody said faster. Claude added it to the bullet, and it reached the post.

## Check the first answer before it goes on

Send the chain again, and this time ask Claude to wait:

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
Show me the first answer, and wait for me before you send it.
```

If Claude shows you the same bullet, answer:

```text
Nobody timed it. Take out the part about opening faster, then send it.
```

The post now reads:

```text
Search results now load 50 at a time. When you run a search, you'll get the results in pages of 50.
```

It says the same thing twice, because the prompt asks for two sentences.

## What can happen between two steps

The server sends the next prompt only when an answer comes in. Before that, you can edit the answer
or [pause the run](#talk-a-step-over). A [gate](../guides/gates.md) can check the answer and hold the
step until it passes. The next step can go to [a sub-agent](../guides/delegation.md).

One pass through a chain is a **run**. Sending the line again starts another, with its own ID:
`chain-release_note#2`.

## What the next step gets

- **Everything Claude sends for a step,** not only the part you wanted. If it adds a summary under
  the bullet, the next prompt gets the summary too. Without `%clean`, it also gets the tutorial's
  four headings (Context, Analysis, Goals and Execution).
- **Only what its prompt asks for.** If `announcement` had no `{{previous_step_output}}`, the server
  would leave the bullet out and would not warn you, because a prompt is allowed to ignore the last
  answer. Claude might still use the bullet, because it wrote it earlier in your conversation.
- **Earlier answers by number.** `{{step1_result}}` is the first step's answer, in any later step.
  See [What a step can read](../reference/chain-runs.md#what-a-step-can-read).
- **A corrected answer, if the server saved it.** When a gate sends the bullet back, Claude's
  correction usually replaces it. Not always: a gate that has run out of attempts keeps the first
  one. The reply says which, as in `Saved the corrected answer for step 1.` or
  `Step 1 kept its saved answer.` See
  [After a correction](../reference/chain-runs.md#after-a-correction).

## While it is running

### Talk a step over

What you type is not the answer. The answer is whatever Claude sends to the server, and the server
cannot tell a remark from a result. If Claude sent "Hmm, should it say pages or results?", that
question would become the release note. So when you want to talk a step over, say so first:

```text
Pause the chain. I want to talk about this step.
```

Until you say "Resume the chain," the server refuses any answer to the run.

### Stop it

Say "Stop the chain." A stopped run cannot be picked up again, but you can send the line again to
start a new one.

### Close Claude Code

A run that is not paused ends with it. A paused run is kept, and a token brings it back with its
answers. Ask Claude for that token before you close:
[How to pause a run, or move it](../guides/pause-or-move-a-run.md).

## Keep the chain

A chain you like can be a prompt of its own:

```text
Make a prompt called release_post. It takes one argument, change, and runs release_note, then announcement.
```

Then one name runs both:

```text
%clean >>release_post change:'Search results now load in pages of 50'
```

`release_post` has to take `change` itself. If it did not, `release_note` would be sent with nothing
where the change goes, and without a warning.

## When one prompt is enough

Each step is another trip to the server and back. If you would never read, check or stop between
two steps, write them as one prompt. Use a chain when the middle is worth something: a bullet you
want to keep, a point where you might step in, or a prompt you already use on its own.

## Next

- **Check a step before the next one starts:** [Gates](../guides/gates.md)
- **Give a step to another agent:** [How to delegate a step to a sub-agent](../guides/delegation.md)
- **Look up a field:** [Chain Schema](../reference/chain-schema.md)
- **Find out exactly what a run does:** [Chain runs](../reference/chain-runs.md)
