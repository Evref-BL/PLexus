# Commands

`plexus --help` lists the commands, and `plexus image <command> --help` says
what one takes:

```sh
plexus image create dev --template 14
plexus image start dev
plexus image stop dev --save
```

Every command takes `--home <dir>` (`PLEXUS_HOME`), `--scope <prefix>`
(`PLEXUS_SCOPE`), `--project <dir>` or `--project-env <name>`, `--telemetry`
(`PLEXUS_TELEMETRY`, see [Observability](observability.md)), and `--help`. The
scope is `--scope`, else `PLEXUS_SCOPE`, else the one the project directory
makes (see [Images](images.md)), else none, except for `plexus mcp`,
which then learns the project from the host (see
[MCP server](mcp-server.md)). `--project-env` names the environment variable
that holds the project directory.

## Results

A command prints what the library call of the same name answers, as JSON on
stdout, and exits 0; only **call** prints text. A refusal prints
`{"ok":false,"code":...,"error":...}` and exits 1: `code` is the refusal's `PlexusError` code, absent for an error
PLexus did not foresee, and `details`, when there, holds the pids, the pid or
the categories the refusal is about. A command line that cannot be read is
said on stderr with the command's usage, and exits 2. `plexus --version`
prints the version.

## Each command

- **templates** lists the catalog's templates with their category. A name in
  more than one category is marked `ambiguous`: a create from it takes the
  one in `Official distributions`, else in `Deprecated distributions`, and
  otherwise needs `--category`.
- **create** refuses a name that is taken, and never starts the image. It
  creates from the current stable Pharo unless given a template, which it
  finds as [Images](images.md#templates) says. With `--disposable`, the image
  is one every stop deletes; nothing changes that later. With `--fresh`, it is
  built from the template's archive as it is now rather than copied from the
  base kept, as [Images](images.md#mcp-in-an-image) says. With `--from`, it
  is a copy of another image instead, as [Images](images.md#copies-of-other-images)
  says, and takes no template, category or `--fresh`. A VM that has not
  reached PLexus's script five minutes after it started, held by an error of
  the image's startup for instance, is stopped, and that preparation fails.
- **start** launches the image headless unless `--display interactive`, or
  `PLEXUS_DISPLAY=interactive` when it names no display, opens its window. It
  answers once its MCP server does, with its pid and endpoint, within 300 seconds
  unless `--timeout` says. An image a VM already runs, whose server wrote
  where it answers, is left as it is and answered the same way with
  `alreadyRunning: true`; one a VM runs that took no calls yet is refused
  (`starting`), and one that never will through PLexus too (`no-endpoint`).
  A start that finds another start at work on the image waits for it, within
  its own time. A headless VM that hangs before it runs PLexus's start script
  is ended after a minute, and the image started once more within the same
  time: the answer then has `startedAgain: true`. On Windows, a VM that
  crashes before it runs that script is started again at once, up to three times, and
  `vmCrashes` says how many crashed: see
  [A start soon after another](images.md#a-start-soon-after-another). It fails
  as soon as the VM reports a failure or exits, saying how the VM ended, or the
  error the image quit on, and naming the logs of its VM, which PLexus keeps for
  the image's last few starts. It never creates: a missing image is refused.
- **stop** does not save: the image starts again as it was last saved. The
  image is asked to quit, by evaluating `Smalltalk snapshot: false andQuit:
  true` with the `evaluate` tool its MCP server lists, so that it does what it
  does before it goes, such as sending the telemetry it still holds; every VM
  still running it a few seconds later is killed, as is one that takes no
  calls. A VM that is still there five seconds after it was asked to stop
  is killed outright. Once it is gone, the processes it started are asked to
  stop in turn, which lets a daemon among them unmount what it mounted, and
  are killed outright ten seconds later.
  With `--save`, the image first saves itself with the `save` tool its MCP
  server has from 4.8.0 on, and once its image file was written it is
  stopped as above. An image whose MCP server has no `save` tool saves itself
  and quits instead, by evaluating `Smalltalk snapshot: true andQuit: true`
  with the same `evaluate` tool, and the stop answers once its VM is gone and
  its image file was written. An image that answers the save with an error,
  does not save in time, takes no calls, or has neither tool is left running.
  The image's `save` tool saves it without stopping it. An image that is not
  running is already stopped, and one a create is still making is refused.
  A disposable image is deleted once stopped, running or not, and answered
  with `deleted: true`; `--save` refuses it (`invalid-arguments`) and leaves
  it as it was. Processes of the image that failed, and that no answer has
  given yet, are in `processFailures`; a start gives those of the last run so
  (see [A process that fails](images.md#a-process-that-fails)).
- **delete** removes the image's directory and the logs of its
  starts, and refuses while a VM runs it or a create or a start is still at
  work on it.
- **list** shows each image, its state, its pids, its endpoint, its
  template, Pharo version, how MCP got into it, and whether it records its
  calls when that is known (see [Observability](observability.md)). It pings
  nothing and writes nothing. The state is `creating` (a create is still at
  work), `unfinished` (the create that made it ended before it was done, and
  only delete takes it), `stopped`, `starting` (a start of this PLexus
  launched it and its server has not said where it answers yet), `running`,
  or `unreachable` (a VM runs it and it takes no calls through PLexus,
  `endpointProblem` says why). A call to a starting image is refused with the
  code `starting`, to an unreachable one with `no-endpoint`.
- **logs** says what each image logged, or the one named: the entries of its
  debug log, `PharoDebug.log` beside its image file, each an error the image
  did not handle with its stack, and what the VM of each of its starts
  printed, which PLexus keeps for its last few starts. When the PLexus that
  started a VM still ran as the VM ended, a line that starts with `[PLexus]`
  says how it ended. `--from` and `--to`,
  each an ISO date and time, keep the entries dated between them, and the
  starts that began before `--to` and printed after `--from`. The debug log's
  dates are this machine's local time, and so are a time without an offset
  and a day alone, from its start or to its end. It answers the last ten
  entries, the earliest first, each cut to its head, with `earlierEntries`
  counting those before, and the end of each start's output. Of a debug log
  longer than 16 MiB it reads the end, and `debugLogFrom` says from when.
  It reads files, and pings and writes nothing.
- **call** calls a tool of a running image and prints the text of its answer,
  as the image wrote it. It exits 1 when the tool answers an error. The
  arguments are a JSON object, or `-` to read it from stdin, which keeps the
  quotes of Smalltalk code from the shell:

  ```sh
  plexus image call dev evaluate - <<'JSON'
  {"code": "'hello' asUppercase"}
  JSON
  ```

  `tool_search` finds the image's tools, and `tool_get` says what arguments
  one takes. What a tool answers that is no text, such as a picture, is
  printed as JSON.
