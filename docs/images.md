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
where its running VM answers, and the claim a create or a start holds on it
while at work.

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
- A whole mainline name whose label has moved names its version, so `Pharo
  14.0 - 64bit (next stable)` still finds Pharo 14 once it is labelled
  `stable`.

A 32-bit template, a variant such as `Moose Suite 13 (stable) - Pharo 14`,
and every other template are found by their name only. When several fit,
Pharo comes before Moose and Moose before the others. A name in several
categories is taken from the category given, else from `Official
distributions`, then `Deprecated distributions`; otherwise a name given whole
is refused as ambiguous, and a version or a label takes the first category
listing it. A template given with its category is taken as it is, without
reading the catalog, so a create from a base already built needs no
network.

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
  first image of that version, and kept there. A home Pharo Launcher filled
  keeps its VMs; its `profiles/launcher`, `profiles/init-scripts` and the
  `.zip` files of `profiles/vms` are read by nothing now, and can be deleted.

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

Before anything loads, PLexus has Iceberg clone `github://` repositories over
HTTPS (`Iceberg remoteTypeSelector: #httpsUrl`), which a public repository
needs no credentials for; the image keeps that setting. An image whose
projects clone private repositories over SSH sets `#scpUrl` back.

An image runs the user's stored Pharo settings and startup scripts at every
start, as any Pharo does: a proxy or credentials set there apply to it. One
does not: whatever the settings say, a build and every start turn off
Iceberg's "Share repositories between images" before anything clones, so an
image never clones into, or checks out in, the clones the user's own images
share. A script that wants them shared turns it on again with
`--every-start`.

With `--script`, the image is built from the template and the script is filed
in once instead, which is how an image gets MCP from a checkout or an older
Pharo gets a version that loads on it. With `--every-start` as well, every
start files the script in again before the server starts, so an image follows
the checkout it loads from.

## Copies of other images

`create` with `from` copies an image rather than a template: a Pharo
Launcher image, any directory that holds one, or an image of the same scope,
named by its `.image` file, its directory, or its name. A path may start with
`~`, and a link is followed to the image it leads to. The image copied is
only read, never written, started, stopped or saved.

- **Which image**: the `.image` file given; given a directory, the image
  named after it, as Pharo Launcher names it beside the images "Save as"
  leaves there, else the only one. A directory holding several, none named
  after it, is refused, naming them, as is one that holds PLexus's own home,
  and an image PLexus is still creating.
- **What is copied**: an image in a directory named after it, as Pharo
  Launcher and PLexus keep theirs, takes all of that directory but a
  `plexus` folder and the other images there. An image in any other
  directory, such as a download folder or a checkout, takes only its own
  files: its image and changes files, the `.sources` files, `pharo.version`,
  `meta-inf.ston` and `pharo-local`, and the answer says so. The image and
  changes files take the new image's name. Files are cloned where the
  filesystem can.
- **Links**: a link to a file is copied as that file, so the copy writes only
  its own. A link to a directory inside the one copied becomes a link to the
  copy's; one leading outside it, or nowhere, is left out, and the answer
  names it.
- **What is refused first**: a 32-bit image, one whose Pharo version nothing
  says (its `pharo.version`, its `meta-inf.ston`, its template), and one older
  than Pharo 10, on which MCP does not load. Writing the version, such as
  `130` for Pharo 13, into a `pharo.version` file beside the image gives it
  one. A copy takes no template, category or `fresh`: the image decides them.
- **An image a VM runs** is copied as it was last saved, and the answer says
  so: PLexus reads the process list, as for its own images, and acts on
  nothing. One saved while it was copied is refused, and nothing is kept.
- **Servers**: the web servers the image was saved running, its own MCP
  server among them, are stopped in the copy and saved stopped, so that the
  copy never serves on the ports of the image copied. A start serves the
  copy's MCP on a port of its own, as for any image.
- **Local directory**: the copy's local directory (`pharo-local`) and
  Monticello's package cache are its own, whatever path the image copied had
  set for them.
- **Clones**: in the copy, repositories whose clone was copied are pointed at
  the copy's clone. The others, which other images may use, are forgotten,
  so the copy writes only its own clones and the checkout attached to it.
  `image_create` attaches the checkout holding the project once the copy
  starts: a repository of the same name in the image copied is forgotten in
  the copy, and its clone there deleted, so that the checkout takes its
  place. The copy clones over HTTPS, as every image PLexus prepares does.
- **MCP**: an MCP the image has is kept, and recorded with its version when
  it says one; the answer warns when it is older than the pinned release. One
  older than 2.0.0, which never says the port it serves on, is refused. An
  image without one gets the pinned release, loaded as a base loads it; when
  its `Telemetry` group fails to load, the image is copied again without it,
  and the copy records why (`load-failed`). `--script` files a script in
  instead, as for a template.
- **Its record** names the image copied (`from`), and the template that
  image recorded, if any.
