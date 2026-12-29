# Images

## Images are directories, running images are processes

- **An image is a directory** of PLexus's store:
  `$PLEXUS_HOME/profiles/images/<name>/<name>.image`, with `PLEXUS_HOME`
  defaulting to `~/.plexus`. It exists when that file does. Nothing declares
  it first and nothing remembers it after.
- **A running image is a process**: a VM whose command line names that image
  file, compared on the real path. Every call asks the host's process list,
  the way `ps` does, so an answer is as old as the call that gave it.
  Nothing tells PLexus that a VM stopped, so nothing records that one started.
  The one exception is a call `plexus mcp` forwards: it goes without asking
  while the VM an earlier look of the same server saw answering for the image
  still runs, and, for a call naming no image, the endpoint files name no
  other image that answers.
- **A scope is a name prefix.** With scope `Proj`, image `dev` is the directory
  `Proj-dev`, and only `Proj-` directories are listed, without the prefix.
  A scope holds no dash, so the first dash of a directory name ends its scope:
  `shop` never lists `shop_api-dev`, which is `shop_api`'s. PLexus stores no
  scope: the caller passes one, and without one an image is named by its
  directory, so `shop-dev` is image `dev` of `shop`, and every image is
  listed.
- **Case does not count**, in a scope or a name, as macOS and Windows do not
  count it in a path: scopes `Shop` and `shop` are one, and `Dev` finds
  `dev`, on every system.
- **A project's scope is its directory's name and a hash of its path**, as
  in `MyProject.3fa9c1d2`: the name with each run of characters a scope
  cannot hold made one `_`, `default` when nothing is left, cut to leave room;
  then 8 hex digits of the SHA-256 of the directory's real path, links
  resolved, in lower case on macOS and Windows. Two directories of the same
  name are two scopes, and a directory moved or renamed is another.
- **A project still reaches the images it made while its scope was its
  directory's name alone**, which same-named directories shared: it lists,
  starts, stops and deletes them by name as its own, but for a name its scope
  holds an image of. Every image it makes goes in its scope.

An image keeps what PLexus knows about it in `<image>/plexus/`, which goes
with it: how it was made, the script every start files in when it has one,
where its running VM answers, the claim a create or a start holds on it
while at work, and the sessions that used it, as [MCP
server](mcp-server.md#whose-session-uses-an-image) says.

A create with a script builds the image under a name of its own and renames it
in with its claim. While that create runs, start, stop and delete refuse the
image and list shows it `creating`; once its process is gone, the image is
`unfinished`, and delete is how it goes. What a PLexus that was killed left elsewhere, a base it was
building or a directory it was copying or removing, is named after its
process, and the next create removes it.

## Templates

A create names its template, or takes the current stable Pharo: the mainline
Pharo template the catalog labels `stable`, else the newest one
labelled neither development, latest nor next.

A template is found by its exact name, else by that name in another case or
spacing, a `-` or `_` read as a space.
Only then is it read more loosely, and only for mainline Pharo and Moose,
the templates the catalog names `Pharo <major>.<minor>[ - 64bit][ (<label>)]`
and `Moose Suite <major>[.<minor>][ (<label>)]`:

- A version names the newest template of its major, or of its minor when
  that is listed: `14`, `14.0`, `Pharo 14`, and `140` as files.pharo.org
  writes a series, all name Pharo 14, and `13.0` names 13.1 when only 13.1
  is listed. `Moose` or `Moose Suite` before a version means Moose.
- A label names the template that carries it: `stable`, `old stable`,
  `development`, `latest`, with `Moose` before it for Moose's.
- A mainline name with another label, or with none, names its version:
  `Pharo 14.0 - 64bit (next stable)`, `Pharo 14.0 - 64bit` and `Pharo 14 -
  64bit` all find Pharo 14 once it is labelled `stable`.

A variant such as `Moose Suite 13 (stable) - Pharo 14`, and every other
template, is found by its name only, which may leave out the label in
parentheses or have another, when a single template has the rest of the name.
A 32-bit template is found only when its name says `32bit`, and is then
refused. When several fit,
Pharo comes before Moose and Moose before the others. A name in several
categories is taken from the category given, else from `Official
distributions`, then `Deprecated distributions`; otherwise a name given whole
is refused as ambiguous, and a version or a label takes the first category
listing it. A template given with its category is taken as it is, without
reading the catalog, so a create from a base already built needs no
network.

A list of templates leaves out those that cannot work:

- one made with a Pharo older than 9, on which MCP does not load, or with 32
  bits. The name or the URL of most templates says it. For the others, the
  list reads the end of the archive, which names the files in it, when its
  server gives a part of a file;
- one whose archive is not there: its server answers 404 or 410.

It asks all the servers at once, and waits one second at most. A template
whose server did not answer by then is listed. A create asks nothing of these
servers before its download. It refuses a template whose name or URL says a
Pharo that PLexus does not run.

## Where templates and VMs come from

PLexus follows what Pharo Launcher's maintainers publish and runs none of the
launcher's code:

- **The catalog** is the launcher's sources list,
  `https://files.pharo.org/pharo-launcher/sources.list`: its groups are the
  template categories, each template a name and the URL of a zip archive. Its
  HTTP listings, which list every build of a version, are not read. A listing
  of templates fetches it; when that fails, the list the home kept is used.
- **A template** is unpacked into the image's directory, laid out as the
  launcher lays one out: `<name>.image`, `<name>.changes`, the `.sources`,
  `pharo.version` and a `meta-inf.ston` naming the template.
- **A VM** is the one files.pharo.org publishes for the image's Pharo version
  and the host, installed in `$PLEXUS_HOME/profiles/vms/<version>-x64` by the
  first image of that version, and kept there. Pharo 9 on Windows gets
  PharoVM 9.0.22 instead, in `profiles/vms/90-x64-9.0.22`: the stable VM
  files.pharo.org gives it there crashes when a Pharo 9 image loads code into
  a Spec presenter. A home Pharo Launcher filled keeps its VMs; its
  `profiles/launcher`, `profiles/init-scripts` and the `.zip` files of
  `profiles/vms` are read by nothing now, and can be deleted.

## MCP in an image

Without a script, an image is a copy of a **base**: its template with the MCP
release PLexus pins loaded and saved. The first create from a template builds
the base, which takes minutes; later creates copy it, cloning blocks where the
filesystem can. A base is a directory of `$PLEXUS_HOME/bases/shared` named
after its template, category and pin, and whether it holds MCP's `Telemetry`
group. It is built under a temporary name and renamed when complete, so its
existence is its record. Beside it, `<base>.used` holds when a create last
copied it, written before the copy.

A base holds the build of its template's archive it was built from, which
files.pharo.org rebuilds as the version is developed; `<base>.build` names it,
as the archive's server does (its `ETag`, else when it was last modified). A
template not released yet, one labelled `development`, `latest` or `next`,
follows its builds: each create asks the archive's server which build it has,
and builds the base again when that changed. A create given `fresh` builds
the base again for any template. The new base is built beside the old one,
which creates copy meanwhile, and replaces it once whole. When it fails to
build, the create copies the old one and says why, and later creates copy it
without trying that build again, until the archive changes or `fresh` asks.
Offline, or when the server says nothing, the base kept is copied.

Releases with other pins share the bases, as when an agent host runs an older
PLexus beside a newer one, so a base is never removed for its pin. A create
without a script removes the bases no create has used for 30 days and, while
the bases hold more than 5 GiB, the least recently used first, but never one
used within the last day. Bases directly in `$PLEXUS_HOME/bases`, where older
releases kept them, are neither copied nor removed; they can be deleted by
hand once no such release runs.

A base forgets the Iceberg repositories its load cloned into the image's directory and
deletes their clones, so that a project loading MCP under another repository
spec, a fork or a branch, clones it anew.

On Windows, the pinned MCP is cloned into a directory with a short path, in
`$PLEXUS_HOME/tmp` or in the system's temporary directory when its path is
shorter, and that directory is deleted once MCP is loaded: Iceberg refuses a
path of more than 260 characters, which a clone inside the image could reach.
What a `--script` build or a running image clones stays in the image, which
reaches it by a short path: see [Long paths on Windows](#long-paths-on-windows).

Before anything loads, PLexus has Iceberg clone `github://` repositories over
HTTPS (`Iceberg remoteTypeSelector: #httpsUrl`), which a public repository
needs no credentials for; a base keeps that setting, and a copy puts the
image's own back once loaded. An image made from a template whose projects
clone private repositories over SSH sets `#scpUrl` back.

An image runs the user's stored Pharo settings and startup scripts at every
start, as any Pharo does: a proxy, credentials or Iceberg's "Share
repositories between images" set there apply to it. Only the loads PLexus
runs turn sharing off before anything clones, a base's, a `--script`
build's and a copy's, so that what they clone is never registered in the
clones the user's own images share; every image of a template copies its
base.

With `--script`, the image is built from the template and the script is filed
in once instead, which is how an image gets MCP from a checkout or an older
Pharo gets a version that loads on it. With `--every-start` as well, every
start files the script in again before the server starts, so an image follows
the checkout it loads from.

## Long paths on Windows

Iceberg clones a project into the image's own directory, in
`pharo-local/iceberg`. On Windows it refuses a path of more than 260
characters, for a file of the project and for the name of a remote branch.
The path of an image's directory holds the home, the scope and the name, so
little is left for the project.

So PLexus makes a link, `$PLEXUS_HOME/l/<8 characters>`, to the image's
`pharo-local`, and the image uses the link as its local directory:

- The clones stay in the image's directory. Each image has its own, a copy
  takes them with it, and a delete removes them and the link.
- The link is a directory junction, which any user may make. Its name comes
  from the image's name on disk, so it is the same at every start.
- The image uses the link from the start script on, for that run. No setting
  of Pharo or Iceberg changes, and an image opened without PLexus uses
  `pharo-local` by its own path. Iceberg registers a clone by its place in the
  local directory, so it finds the clone both ways.
- An image made by an older PLexus gets its link at its next start.
- A local directory that the user sets in the image, before or during the run,
  is used in place of the link, and has no short path.
- An image on a disk that has no links uses `pharo-local` by its own path.

macOS and Linux have no such limit, and no links.

## A process that fails

A headless Pharo quits when no handler takes an error, in whatever process it
happens, and loses what was not saved. In an image that PLexus starts, only the
process that failed ends:

- Pharo logs the error in `PharoDebug.log` as it does before it quits. The same
  error is logged a few times, and the log takes a bounded number of such errors
  in one run of the image.
- The process ends as `Process>>terminate` ends it: its `ensure:` blocks run.
  When one of them fails too, the blocks after it still run.
- The answer of the call that ran, or of the next one, gives the error once,
  through `plexus mcp` or `plexus image call`. When no call follows, the answer
  of the stop gives it, or that of the next start.
- The process of the user interface is started again. So is the MCP server when
  it no longer takes calls, and the image quits when that fails.

The image still quits, as Pharo does:

- on an error in its start script, or in a process that the script a start
  files in forked, before the image takes calls;
- on an error in the process that runs the delays, at the timing priority,
  without which nothing in the image wakes.

This is the start script's work, for the run of the image it started. Nothing
of it is in effect in an image saved, then opened by a person or without
PLexus: it behaves as any Pharo. A save in the image takes it away too, for
about half a second. An image started with a window opens its debugger, as
before.

## A start soon after another

On Windows, an image that was saved while its MCP server ran, and is started
again within a few seconds, may crash its VM as it opens. The cause is in the
VM. It gives each run a session number, and keeps this number with each socket,
to know the sockets of an earlier run. The number is the time in seconds plus
the milliseconds since the VM started, so two runs a few seconds apart can get
the same one. The VM then uses the socket of the earlier run that the image was
saved with, and reads memory that is not its own.

This happens before the start script runs, and the image file is only read, so
PLexus starts the image again. The next run gets another number. A copy of such
an image can crash the same way when it is prepared, and is started again too.

On macOS and Linux, PLexus says that the VM crashed and does not start the
image again: nothing shows that it would help there.

## Copies of other images

`create` with `from` copies an image rather than a template: a Pharo
Launcher image, any directory that holds one, or an image of the same scope,
named by its `.image` file, its directory (`~` and links allowed), or its
name. The image copied is only read, never written, started, stopped or
saved.

- **Which image**: the file given; in a directory, the image named after
  it, as Pharo Launcher names it beside the images "Save as" leaves there,
  else the only one. A directory holding several, none named after it, is
  refused, naming them.
- **What is copied**: the whole directory when it is named after the image,
  as Pharo Launcher's and PLexus's are, but a `plexus` folder and the other
  images; otherwise, such as a download folder or a checkout, only the
  image's own files: image, changes, `.sources`, `pharo.version`,
  `meta-inf.ston` and `pharo-local`. A link is copied as what it leads to,
  so the copy writes only its own files. Files are cloned where the
  filesystem can.
- **What is refused first**: a 32-bit image, one whose Pharo version nothing
  says (its `pharo.version`, its `meta-inf.ston`, its template, or the name
  of its sources file, such as `Pharo9.0-64bit-e1bb0fb.sources` in an image
  from get.pharo.org), one older than Pharo 9, one PLexus has not finished
  creating, and a directory that holds PLexus's own home. A copy takes no
  template, category or `fresh`.
- **An image a VM runs** is copied as it was last saved, and the answer says
  so. One saved while it was copied is refused, and nothing is kept.
- **An image that prints Zinc's log** (`ZnLogEvent logToTranscript`) can be
  copied and started after a save too. Zinc fails to print the end of a
  connection that the image was saved with, and that error ended the image as it
  opened. So the server PLexus starts does not log the end of connections. The
  servers the image starts itself log as the image set them.
- **In the copy**, before it is saved: the servers the image was saved
  running are stopped, so the copy never serves on its ports; a local
  directory or package cache in the directory copied is the copy's, and
  one elsewhere, a setting of the user's, is kept. Every repository stays
  registered: one whose clone was copied points at the copy's clone, and
  the others in the directory copied, such as a worktree's, lose their
  location, as Iceberg shows a local repository missing, so the copy never
  writes the image copied. Those outside it stay as the image had them: a
  clone other images may use too, or a location with no clone on this
  machine, such as a CI's, which Iceberg can repair and scripts bind. The
  answer says how many point outside the copy. Of the checkout
  `image_create` attaches, a repository of its repository's name, or
  one at its place, is forgotten, as the attach takes its place, and one holding one of its
  packages under another name loses its location. While the pinned MCP
  loads, the repositories not in the copy are set aside, so that the load
  never checks code out in their clones nor forgets one with no clone,
  sharing is off and Iceberg clones over HTTPS; all are put back after,
  unless a script changed the setting.
- **MCP**: an MCP the image has is kept, and recorded with its version when
  it says one; the answer warns when it is not the pinned release. One older
  than 2.0.0, which never says the port it serves on, is refused. An image
  without one gets the pinned release, as a base does; when its `Telemetry`
  group fails to load, the image is copied again without it (`load-failed`).
  `--script` files a script in instead, as for a template.
- **Its record** names the image copied (`from`), and the template that
  image recorded, if any.
