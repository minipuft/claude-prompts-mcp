<!-- diataxis: explanation -->
<!-- illustrative-prompts: release_note announcement -->

# Chains

The [first tutorial](../tutorials/build-first-prompt.md) gives you a prompt called `release_note`.
Here you’ll turn its answer into an announcement and catch a claim before it reaches your readers.

## Make the second prompt

Send this in Claude Code.

```text
>>create_prompt purpose:'A prompt named announcement that takes no arguments. Turn this release note into a two-sentence post for the people who use the software.'
```

Review the draft before approving the save. The prompt can be as short as this.

```text
Turn this release note into a two-sentence post for the people who use the software.
```

## Run it

`-->` passes the first answer to the next prompt. `%clean` leaves out the reasoning framework
and review criteria. Send this line.

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
```

Suppose Claude adds a guess to the bullet. When Claude submits it, the server sends the second
prompt with the bullet attached. Here’s the relevant part of that reply.

```text
Turn this release note into a two-sentence post for the people who use the software.

### Input

- **Search:** Results now load 50 at a time, so long lists open faster.
```

The announcement might read “Search results now load 50 at a time. That means your long lists
open faster.” The run ends with `✓ Chain complete (2/2)` after Claude submits the announcement.
The change said nothing about speed. Both answers did.

## Check the first answer before it goes on

Send the chain again, and this time ask Claude to wait:

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
Show me the first answer, and wait for me before you send it.
```

Check the bullet against the change you gave Claude. If you see the same guess, say this.

```text
Nobody timed it. Take out the part about opening faster, then send it.
```

Claude can now submit “Search results now load 50 at a time.” The post can keep the fact and
drop the promise.

> Search results now come in pages of 50. Open the next page to see more results.

Asking Claude to wait is enough for this edit. If you want the server to refuse answers until
you resume, [pause the run](#talk-a-step-over).

## Place the answer in the prompt

To put the note between two instructions, edit `announcement` and run the same chain again.
The server puts the answer at `{{input}}` and leaves off the separate Input section.

```text
Turn this release note into a two-sentence post for the people who use the software.

{{input}}

Keep every number as written.
```

## What can happen between two steps

The server sends the next prompt only when an answer comes in. Before that, you can edit the answer
or [pause the run](#talk-a-step-over). A [gate](../guides/gates.md) can check the answer and hold the
step until it passes. The next step can go to [a sub-agent](../guides/delegation.md).

One pass through a chain is a **run**. Sending the line again starts another, with its own ID:
`chain-release_note#2`.

## What the next step gets

- **The last available answer by default.** The server passes what Claude submits. If Claude sends
  a summary under the bullet, the next prompt gets the summary too.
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
