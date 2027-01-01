# `plexus mcp`

A stdio MCP server for an agent host, in the scope given when it starts. A
host passes its project directory, which gives the scope (see
[Images](images.md)):

```json
{ "mcpServers": { "plexus": { "command": "plexus", "args": ["mcp", "--project", "/path/to/MyProject"] } } }
```

A host that sets the project directory in the server's environment names the
variable instead, with `--project-env`:

```json
{ "mcpServers": { "plexus": { "command": "plexus", "args": ["mcp", "--project-env", "PROJECT_DIR"] } } }
```

An empty `--project`, or one holding a `${...}` variable the host did not
expand, is refused and the server does not start, rather than give every
project the same scope. So is a `--project-env` variable holding one. A
`--project-env` variable the host did not set, or left empty, gives no
project: a host that does not name the project this way is asked, as below.
Other commands, with no host to ask, refuse it.

Given neither, nor a scope (`--scope`, `PLEXUS_SCOPE`), the server learns the
project from the host at the first call to a tool:

- when the host declares roots, the first of them that is a directory, asked
  once;
- else the call's `project` argument, the absolute path of the directory the
  agent works in. A call without it is refused, saying so.

The session keeps the project it learned, and refuses a `project` naming
another directory. A host may share one server between sessions, as Codex does
between the chats of one process. When the project comes from the calls, and a
host of the 2026-07-28 revision names the session in each, each session has a
project of its own, and its calls reach the images of that project only. A
listing names no session, so the server's own tools go on requiring `project`,
and a host [told of tool changes](#hosts-not-told-of-tool-changes) is listed
the tools of the images running in every session's project.

Until it knows a project, the server lists no tool of a running image. Its own
tools require `project` while the host declares no roots, or once its roots
named no directory, and the host is told when that changes: a host whose roots
answer never sees the argument.

It offers `image_templates`, `image_create`, `image_start`, `image_stop`,
`image_delete` and `image_list`, followed by the tools of every image in scope
that runs with an endpoint. Each of those takes an `image` argument naming the
image to call. A call naming none goes to the only image running; while
several run, to the only one that lists the tool when every one could be
asked, and it is refused naming them otherwise. After a create that starts its
image, a start, a stop or a delete, the server tells the host its tool list
changed, unless the list is the one the host has; an image started or stopped
elsewhere is seen at the next listing. The server also listens to each running
image its listing finds, on a `subscriptions/listen` stream, and tells the host
the same way when the image says its own tools changed, as a load into the
image can make them.

A host that searches its tools shows its agent their names, and a tool's schema
only when the agent looks for it. To such a host, the server also lists the
tools of the MCP release it creates images with, whether or not an image runs
and before it knows the project. The list then loses none of them when an image
stops, nor in another session:

- A tool that a running image lists is listed as that image defines it, and an
  image's own tools are listed while it runs.
- A call to a tool while no image runs is refused, and the refusal says to start
  or create one. A call to a tool that the image called does not have is
  refused too.
- The hosts are Claude Code, Antigravity, and Codex from 0.142.2: those to which
  that MCP release lists every tool. Any other host is listed only the tools of
  the running images.

Sessions that work in one project share what the server knows of its images:
an image is asked for its tools once at each listing, and has one stream.

A listing holds one tool for each name. When the running images define a tool
differently, it is listed as it is true of each of them: it takes the
arguments any of them takes, requires those all of them require, and is marked
read-only only if all of them are, and destructive if one of them is. Its
description says so, and the server lists
[`image_call`](#hosts-not-told-of-tool-changes) too, which says what the tool
of one image does and takes.

The server names the host to the images in its own place, as the host's
`clientInfo` gives it, so that an image lists the tools and gives the
instructions it would give that host connected directly.
Its instructions, which the host reads when a session starts, say how to work
with images. Codex shows its agent their first line alone, so that line says
what the tools do and when to use them.

Its own tools name the image with an `image` argument too. `image_create`
starts the image it made unless given `start: false`, and creates from the
current stable Pharo unless given a template, which it finds as
[Images](images.md#templates) says; its answer names the template when the
call named another or none. Given `from`, it copies that image instead, as
[Images](images.md#copies-of-other-images) says, and its answer names the
image copied, the MCP the copy holds, and whether a VM ran the image copied. `image_delete` refuses a running image unless
given `stop: true`, which stops it without saving first. `image_stop` and
`image_delete` take one image or several: several are handled in turn, and
the answer says what each did and why any was not done.

Given a project directory inside a git checkout, `image_create` has the
image it starts attach that checkout, through the image's
`repository_attach`, so that what the image exports reaches the project. It
loads none of the project's code. Its answer carries the image's: the
repository it attached, or why it did not, which leaves the image made and
running.

A refusal of several lines is given whole at the end of the answer, under the
name the attach was tried with. It may hold Git commands to run first, as for
a partial clone that lacks files. PLexus does not run them: run them, then
call the image's `repository_attach` with that name.

The checkout is attached under the name of its repository, which code that
looks its own repository up by name needs. A linked worktree has the name of
its clone, whatever its directory is called:

- the last part of the URL of its remote: `origin`, or the only one;
- without a remote, the directory of its main worktree;
- otherwise, the checkout's own directory.

The answer also says the checkout's place and branch, which tell two
worktrees of one project apart. When the image has a repository of that name
already, the checkout is attached under the name of its directory, and the
answer says why. When that fails too, it gives both reasons, and what to run
once when it is the same.

A checkout and a new image can differ though nobody changed either. The
answer has a warning for each case, and none when they fit:

- The checkout is sparse, so some of its packages are not on disk. The
  warning counts them.
- The image was made with another commit of the project, an older one in most
  cases. Pharo registers the commit of each project it is built from. PLexus
  looks for these commits in the clone, and compares the one it finds with the
  checkout's. The warning says which is older, and which packages differ. It
  is not given for a copy of another image, which may hold other code than its
  repositories say, nor when the clone does not have the commit.

PLexus reads both with `git`, fetches nothing, and says nothing without it.

`image_create` and `image_start` start an image headless unless given
`display: interactive`, which opens its window. A server whose environment
sets `PLEXUS_DISPLAY=interactive` opens it unless given `display: headless`,
and its tools say so. An image already running headless keeps running so,
since a running image cannot open its window: the answer says to stop it with
`save: true` and start it with `display: interactive`.

Each of its own tools has a title and tells the host what it does to images:
`image_templates` and `image_list` only read, `image_create` and
`image_start` only add, and `image_stop` and `image_delete` can lose what an
image holds, so a host may ask before calling them.

Images outlive the project directory their scope was made from. Given
`all: true`, `image_list` lists the images of every scope, each of another
scope with its scope, and given that `scope`, or the project's path,
`image_delete` deletes an image of it. It refuses one that runs there, `stop: true` or not, since a session of
that project is likely using it. The tools of another scope's images are
never offered.

`image_create` given `disposable: true` makes an image for a check that will
hold no work to keep: every stop deletes it, `image_stop` refuses to save it,
and `image_list` marks it. So does the server, for those it launched,
[when it closes](#when-the-server-closes). To keep the work of such an image
after all, save it with its own tool, then copy it with `image_create` and
`from`.

Its own tools answer in plain text, for a model: what happened first, then
what it found. `image_list` gives each image one line under its state, running
images first, with what tells it from the usual, and for a stopped image when
it was last used and how large it is; named, an image is given whole, with its
path. A warning that holds for several images is said once, naming them. A refusal, a call whose arguments break the tool's schema
among them, is an error result that says what happened and what to do. A
forwarded call waits as long as the call's own time limit allows, and at least
a minute; whatever the image answers, as a JSON body or an event stream,
passes through as it is, and a call that gets no answer says what became of
the image.

A headless Pharo quits when no handler takes an error, in whatever process it
happens. PLexus ends that process instead, and [keeps the
image](images.md#a-process-that-fails). The answer of the call that ran, or of
the next one, then gives the error once: the process it ended, the first
frames of its stack, and how many times it happened. When no call follows,
`image_stop`, `image_delete` with `stop: true` or the next `image_start` gives
it. An image can still quit on
an error, which it first writes to its `PharoDebug.log`, then the stacks of all
its processes. When it did so while the call ran, the answer gives that error
and the first frames of its stack.

When an image stopped while a call ran, the answer says what is known of the
cause, and nothing else. `plexus image call` says the same.

- **Its VM crashed.** The VM writes a report in `crash.dmp`, beside the image
  file. The answer gives the signal, its date, the path of the file, and the
  first frames of the C stack and of the active Smalltalk process. It reads
  only what was written after the call was sent. On Windows a report can also
  be of an exception that the VM survived, when code in the image raised the
  VM's log level. So the answer says that the VM crashed when the code it
  exited with is that exception's, and otherwise only that the VM reported the
  exception while the call ran.
- **Its VM ended without a report.** The answer gives the code the VM exited
  with, or the signal that ended it. Only the PLexus process that started the
  VM learns this. It writes it at the end of the start's error output, where
  every other PLexus process reads it. An image started by `plexus image
  start`, which ends once the image answers, has no such line. On Windows,
  the exit code of a process ended by another is the one the other chose.

PLexus starts a VM with `--maxFramesToLog=200`, so that the report of a deep
recursion does not delay the answer. A VM that does not know this option is
started without it.

A VM on Windows writes no report by itself. The script that starts the image's
MCP server asks Windows to have the VM write one for an exception that nothing
handled. An exception that a library handles is not reported and costs nothing
more. These crashes there leave no report, and the answer gives only the exit
code:

- One before that script runs.
- One that ends the process at once, such as a call to `abort()`.
- One in a primitive that code the VM compiled calls directly, such as a loop
  that reads memory at a wrong address.
- One of a Pharo 9 image.

## When the server closes

The server closes when its host closes its input, or sends it a signal:
SIGTERM, SIGINT, SIGHUP or SIGQUIT. It then ends the disposable images it
launched, and only those:

- It stops the VMs it launched, with the processes they started. It does not
  ask the images to quit. An image whose start has not answered yet is ended
  too, and one whose start or create ends too late is not left running.
- It deletes each of those images, unless something else runs it. It waits for
  a stop or a delete already under way. A start that another server makes
  meanwhile waits for the delete, and then finds no image.
- It goes by the VM it launched, not by the image's name. An image that
  another server started again, or created again under the same name, stays.
  So do the images that are not disposable, and those of other servers.
- A disposable image whose VM had already ended by itself stays, stopped.

After a signal, all this has a second and a half. What still runs then is
killed outright, and the server exits before the two seconds after which
hosts usually kill it, even when the process list, the host or an
OpenTelemetry collector does not answer.

A second signal changes nothing: the close goes on, in the same time. One
action of a host often sends two. A host that signals the process group of
`npx` reaches the server directly and through npm, which passes the signal
on, and Claude Code sends SIGTERM shortly after SIGINT. To end the server at
once, send SIGQUIT after a signal of another kind: it then kills the VMs outright and
exits, and may leave their images, stopped.

Some things no close can do:

- A server killed with SIGKILL, or that crashes with its machine, cleans up
  nothing. Its VMs may go on running and its disposable images stay, marked
  in `image_list`: `image_stop` stops and deletes them.
- An image stays, stopped, when time runs out before its files are deleted,
  as on a machine too busy to list its processes in time.
- A create cut short leaves a partial image, which a later create removes.
- A process that a VM started, and that moved to a process group of its own,
  is not ended.
- Windows has no such signals. A host there closes the server's input: the
  server then ends the process tree of each VM. A host that ends the server's
  process instead leaves the VMs running.

## Hosts not told of tool changes

An agent can only call the tools its host lists. An image's tools come after
the session started, so the host must hear that the list changed and list
again. A host of the 2026-07-28 revision hears it only on a
`subscriptions/listen` stream that asks for `toolsListChanged`. Codex opens
none, and lists the tools once.

To such a host, the server lists one more tool, `image_call`, which other
hosts are listed only while the running images define a tool differently. A
host that searches its tools, as Codex does, can call most tools directly. It
needs `image_call` for a tool that only the image has, or that the image defines
otherwise than the MCP release whose tools are listed:

- given `image`, it lists the image's tools: their arguments' names and what
  each does;
- given `tool` too, it says all that tool does and its input schema, and does
  not call it;
- given `arguments` too, `{}` for a tool that needs none, it calls it. The
  call is then the same as a direct one: the same time limit, the same
  refusals, the same records and spans under the tool's own name.

The answers of `image_create` and `image_start` then say to use it, when the
image has a tool that the session does not list as it is.
`image_call` can call any tool of an image, so it tells the host it can lose
what an image holds, and a host may ask before each call.

The server decides at each listing, from the protocol and not from the host's
name: `image_call` goes away while the host has such a stream open, which it
has from the server's acknowledgement until it cancels it. A host of an earlier
revision is always sent the notice, so it counts as told, whether or not it
follows the notice.

## Whose session uses an image

The server records, with each image, the sessions that create it, start it or
call one of its tools:

- `image_list` marks an image `session=this` when the session that asks used
  it, `session=another` when another one that still runs did, and
  `session="this and another"` when both did. A session's subagents are the
  same session.
- Named, an image says its latest sessions, and always those still running and
  the one that created it: the host, the session's id, whether it created or
  started the image, and when it last used it.
- `image_start` on an image already running says when another session that still
  runs last used it, and in which host.
- `plexus image list` and the library's `list` give them all as `sessions`. A
  session has a `pid` while its server runs. The library gives its latest
  `calls` too: the tool, when it was called, and when and how it ended.

A session is the one its host names:

- Codex names it in each call.
- Claude Code names it as it starts the server. A session resumed is the same
  one. After `/clear`, the server still has the session it started in.
- For any other host, a session lasts as long as its server.

The records are in `<image>/plexus/sessions/`: the session's id, the host's name
and version, the project's directory, the server's pid, the times, and the
names of the tools called, without their arguments. They stay on the machine
and go with the image. An image keeps its twenty latest sessions, and those
still running; a session, its twenty latest calls, and those still running.
