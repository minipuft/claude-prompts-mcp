<!-- diataxis: explanation -->

# Chains: the next prompt starts from the last answer

In [the first tutorial](../tutorials/build-first-prompt.md) you made `release_note`, which turns a
code change into one bullet. Now you want a short post about the same change.

You could copy the bullet and paste it into a second prompt. A chain carries it for you.

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
```

Read `-->` as "then". `%clean` keeps the replies short. This page follows that one bullet from the
first prompt to the second, and shows you how to step in between.

## Make the second prompt

Send Claude this:

```text
Write me a prompt called announcement that turns a release note into a two-sentence post.
It takes no arguments. Put {{previous_step_output}} where the release note goes.
```

Claude writes the wording and saves it. Yours will differ from the one on this page, which is:

```text
Turn this release note into a two-sentence post for the people who use the software:

{{previous_step_output}}
```

The line that matters is the last one. `{{previous_step_output}}` is where the last answer lands. If
it is missing from yours, ask Claude to put it back.

## Follow the bullet

Send the chain line from the top of the page. The server gives Claude the first prompt and nothing
of the second. Shortened, its reply reads:

```text
Write one release-note bullet of at most 20 words for this change, in words a user of the software would recognize:

Search results now load in pages of 50
...
Chain: chain-release_note#1
→ Progress 1/2
```

The `Chain:` line holds a name. Claude sends it back with each answer, so the server knows where the
answer belongs.

Claude writes the bullet and sends it back. Suppose it wrote:

```text
- Search results now load 50 at a time, so long lists open faster.
```

The server keeps that answer, and replies with the second prompt. The bullet is already in it:

```text
Turn this release note into a two-sentence post for the people who use the software:

- Search results now load 50 at a time, so long lists open faster.
...
Chain: chain-release_note#1
→ Progress 2/2
```

Claude writes the post and sends that back too, and the server closes the chain:

```text
✓ Chain complete (2/2)
```

In Claude Code, Claude does all of this without stopping, then shows you both answers:

```text
Release note
- Search results now load 50 at a time, so long lists open faster.

Announcement
Search results now load 50 at a time. That means your long lists open faster.
```

Read that beside the change you typed. You said pages of 50. Nobody said faster. Claude added it to
the bullet, and the chain carried it into the post. You could have caught it in between.

## Catch it in between

Send the chain again, and this time ask Claude to wait:

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
Show me the first answer, and wait for me before you send it.
```

Suppose Claude shows you the same bullet. Now you can answer:

```text
Nobody timed it. Take out the part about opening faster, then send it.
```

The second prompt holds a different bullet:

```text
Turn this release note into a two-sentence post for the people who use the software:

- Search results now load 50 at a time.
```

And the post promises nothing you didn't say:

```text
Search results now load 50 at a time. When you run a search, you'll get the results in pages of 50.
```

It says the same thing twice, because the prompt asks for two sentences.

## Why Claude gets one prompt at a time

One pass through a chain is called a **run**. The name on the `Chain:` line is the run's name: your
first was `chain-release_note#1`, and sending the line again started `chain-release_note#2`.

The second prompt contains the first answer, so it cannot be written until that answer exists. The
server therefore keeps the rest of the chain to itself and hands over the next prompt when an answer
comes in.

That leaves a gap between every two steps, and you just used one. Most of what you can do with a
chain happens there: an answer can be checked, you can stop and talk, or the next step can go to
somebody else.

## What is carried, and what is not

- **Everything Claude sends for a step is carried**, not only the part you wanted. If it adds a
  summary under the bullet, the next prompt gets the summary too. `%clean` leaves out the reasoning
  framework and the review criteria you met in the tutorial. Without it, the tutorial's four headings
  (Context, Analysis, Goals and Execution) travel with the bullet as well.
- **The last answer goes only where a prompt asks for it.** If `announcement` had no
  `{{previous_step_output}}`, the server would not add the bullet, and would not warn you, because a
  prompt is allowed to ignore the last answer. Claude might still use the bullet, because it wrote
  it earlier in your conversation.
- **It is the answer just before.** In a chain of three, the third prompt gets the second answer. To
  reach further back, see [What a step can read](../reference/chain-runs.md#what-a-step-can-read).
- **If an answer is corrected, the next prompt gets the corrected one.** You can put a check on a
  step, called a [gate](../guides/gates.md). When the check sends the bullet back and Claude writes
  a better one, the better one is carried. There are a few exceptions, such as a check that has run
  out of attempts: [Which answer is carried after a
  correction](../reference/chain-runs.md#which-answer-is-carried-after-a-correction).

## While it is running

### If I talk to Claude, does that count as the answer?

What you type is not the answer. The answer is whatever Claude sends to the server, and the server
cannot tell a remark from a result. If Claude sent "Hmm, should it say pages or results?", that
question would become the release note. So when you want to talk a step over, say so first:

```text
Pause the chain. I want to talk about this step.
```

While a run is paused, the server refuses any answer to it. When you are ready, say "Resume the
chain." The step is still waiting, exactly as you left it.

### Can I stop it?

Say "Stop the chain." A stopped run cannot be picked up again, but you can send the line again to
start a new one.

### What if I close Claude Code?

A run that is not paused ends with it. A paused run is kept, and a token brings it back. Before you
close, ask Claude for that token and for the last answer:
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

`release_post` has to take `change` itself, because that is how the first step gets it. If it did
not, `release_note` would be sent with nothing where the change goes, again without a warning.

## When one prompt is enough

Each step is another trip to the server and back. If you would never read, check or stop between
two steps, write them as one prompt. Use a chain when the middle is worth something: a bullet you
want to keep, a point where you might step in, or a prompt you already use on its own.

## Next

- **Check a step before the next one starts:** [Gates](../guides/gates.md)
- **Give a step to a separate agent:** [How to hand a step to a sub-agent](../guides/delegation.md)
- **Look up a field:** [Chain Schema](../reference/chain-schema.md)
- **Find out exactly what a run does:** [Chain runs](../reference/chain-runs.md)
