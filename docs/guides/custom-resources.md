# Your Own Resources

Your prompts, gates, frameworks and styles live in a **profile**: a folder with a `config.jsonc` and a `resources/` directory, selected per client with one variable. The shipped resources load underneath it unless you say otherwise.

## Set up a profile

1. **Make the folder.** `claude-prompts --init=~/prompts/dev` scaffolds `config.jsonc` and three example prompts under `resources/prompts/`. Any folder with that layout works.
2. **Point your client at it.** Put `MCP_WORKSPACE` in the `env` block of your client's server entry; the [install section](../../README.md#quick-start) shows each client's file.
   ```json
   "env": { "MCP_WORKSPACE": "/home/you/prompts/dev" }
   ```
   The Claude Code plugin needs no setting until you want one: it uses its own data folder.
3. **Name it.** `cpm workspace add dev ~/prompts/dev -w ~/prompts/dev` records the label in `workspaces.jsonc` beside the folder; run `cpm workspace` from inside a profile or pass `-w`. `use dev` prints the line from step 2 for another profile; `list` and `show` read the file; `remove` drops a label and leaves the folder.

**Verify:** `system_control status` shows `profile: dev` and a **Resource locations** list with your folder first and `bundled` last.

## Read from a second library

List it in the profile's config. Earlier entries win a shared id; `"bundled"` is the shipped set and goes where you put it. Leave `"bundled"` out and only your folders serve, plus the six frameworks the server needs to run, and the server prints the prompt count per location at startup.

```jsonc
{ "paths": { "resources": ["../shared/resources", "bundled"] } }
```

There is no command for this; the list is the whole mechanism.

## Where a new resource is saved

A created or updated resource lands in the profile's `resources/<type>/`, or in `paths.writeTarget` when the config names one of the listed folders. Inside a repository that has a `.claude-prompts/` folder (STDIO only), it lands there instead. Every write answers with its last line, `saved: <path>`; a rollback does too.

A call can name the folder itself with `location`: `project`, `profile`, or the absolute path of a listed folder. An update that names none and would copy a resource served from another folder is refused, and the reply lists the folders you may name. `inspect` shows which folders hold an id and where a write would go. Details: [MCP Tools](../reference/mcp-tools.md#where-a-call-acts-location).

## Share a project copy with every project

Your project has its own copy of `design_muse` and you want every project on this profile to use it. This assumes the profile has no copy yet; if it does, send `update` with `location:"profile"` instead.

1. Copy it to the profile:
   ```bash
   resource_manager(resource_type:"prompt", action:"copy", id:"design_muse", location:"profile")
   ```
2. Delete the project copy, so this project reads the profile's one:
   ```bash
   resource_manager(resource_type:"prompt", action:"delete", id:"design_muse", location:"project", confirm:true)
   ```
   The reply ends by naming what serves now:
   ```text
   Removed the copy of "design_muse" at <project>/.claude-prompts/resources/prompts/development/design_muse. "design_muse" is now served from ~/prompts/dev/resources/prompts.
   ```

## Go back to the shipped resource

A copy of yours hides the one that ships with the server. To drop it:

1. Find the folder that holds your copy. The reply's `locations` mark each folder that has the id:
   ```bash
   resource_manager(resource_type:"prompt", action:"inspect", id:"design_muse")
   ```
2. Check what would be served afterwards, naming that folder (`project` here):
   ```bash
   resource_manager(resource_type:"prompt", action:"preview", preview_action:"delete", id:"design_muse", location:"project")
   ```
3. Delete it:
   ```bash
   resource_manager(resource_type:"prompt", action:"delete", id:"design_muse", location:"project", confirm:true)
   ```
4. If another folder of yours also holds a copy, the reply says it now serves. Repeat for that folder until the reply names the server's folder.

## Change a resource for the package itself

The package's own folder is replaced on upgrade, so `location:"bundled"` is refused. Work on a git checkout of the package instead.

1. List the checkout's `resources` folder ahead of `"bundled"` in your profile's `config.jsonc`:
   ```jsonc
   {
     "paths": {
       "resources": [
         "/home/you/claude-prompts-mcp/server/resources",
         "bundled",
       ],
     },
   }
   ```
2. Name that folder's absolute path as `location`:
   ```bash
   resource_manager(resource_type:"prompt", action:"update", id:"design_muse", description:"A shorter description.", location:"/home/you/claude-prompts-mcp/server/resources")
   ```
3. Check the first line of the reply. It names the file's folder in the checkout, which you can then commit:
   ```text
   "design_muse" is edited in place at /home/you/claude-prompts-mcp/server/resources/prompts.
   ```

A copy in your project or profile ranks above a listed folder, so delete it first or the server keeps serving it.

## Edit files by hand

A file you change on disk gets a version and a rollback point exactly as a tool write does. A file the server cannot load is listed under **Refused files** in `system_control status` and in `changes list` with the reason, while the previous definition keeps serving.

## A project's own resources

A repository can carry `.claude-prompts/resources/<type>/`; over STDIO those load above your profile and the shipped set, and that folder receives writes. Its `config.jsonc` may carry prompt settings but not `paths.*`: the list is a machine setting, and a committed file must not point a collaborator's server at a path.

## Plugin installs

The Claude Code plugin ships no path setting. With `MCP_WORKSPACE` unset it uses `~/.claude/plugins/data/<plugin>/`, which survives updates; uninstalling deletes that folder unless you pass `--keep-data`. The Codex manifest keeps `${PLUGIN_ROOT}` because Codex passes no data folder.

## Reference

Settings and every startup refusal: [Configuration](../reference/configuration.md#where-resources-come-from). Tool output shapes: [MCP Tools](../reference/mcp-tools.md). `MCP_RUNTIME_ROOT` moves state and logs; `MCP_CONFIG_PATH` names a config file outside the profile.
