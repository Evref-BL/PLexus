# PLexus

PLexus makes, starts, stops and deletes Pharo images that answer MCP, and
forwards tool calls to a running one.

An image is a directory, a running image is a VM process on its image file,
and every call looks at both when it is made.

## Requirements

- Node.js 22.15 or later. On Windows, prefer 24.16 or later of Node.js 24:
  before it, Node.js can end without a word as it opens a connection.
- Network access to create an image, and to start one whose VM is not
  installed: the template catalog, the template, its VM and MCP are
  downloaded.
- A home directory the images can write to: Pharo keeps its preferences there,
  and PLexus its images, unless `PLEXUS_HOME` names another directory for them.

## Install

```sh
npm install --global @evref-bl/plexus
```

## Use

`plexus mcp` is a stdio MCP server for an agent host. A host passes its
project directory, which scopes the images it sees:

```json
{ "mcpServers": { "plexus": { "command": "plexus", "args": ["mcp", "--project", "/path/to/MyProject"] } } }
```

A host that sets the directory in the server's environment names the variable
with `--project-env` instead. Given neither, the server learns the project
from the host (see [MCP server](docs/mcp-server.md)).

It offers `image_templates`, `image_create`, `image_start`, `image_stop`,
`image_delete` and `image_list`, followed by the tools of every running image
in its scope, each of which takes an `image` argument naming the image to
call. A host that does not list the tools again when they change, such as
Codex, is also offered `image_call`, which reaches the same tools.

The same work is a command, `plexus image templates`, `create`, `start`,
`stop`, `delete` and `list`, whose results are JSON; `plexus --help` says what
each takes. `plexus image logs` also says what an image logged in a time
range, and `plexus image call dev evaluate '{"code": "6 * 7"}'` calls a tool
of a running image. And a library:

```ts
import { Images, listTools } from "@evref-bl/plexus";

const images = new Images({ scope: "MyProject" });
await images.create("dev", { template: "Pharo 14.0 - 64bit" });
await images.start("dev");
const tools = await listTools(await images.endpoint("dev"));
await images.stop("dev");
```

## Documentation

- [Images](docs/images.md): what an image and a running image are, scopes,
  and how MCP gets into an image.
- [Commands](docs/commands.md): every command, its options, and what it
  answers.
- [`plexus mcp`](docs/mcp-server.md): the server's tools and their answers.
- [Observability](docs/observability.md): the spans PLexus records with
  OpenTelemetry, and its settings.
- [Library](docs/library.md): the library, and what semver covers.

## Development

```sh
npm install
npm run check            # typecheck, build, unit tests
npm run verify:env       # whether the commands and the template catalog are there
npm run smoke:start-route-stop -- --template "Pharo 14.0 - 64bit"
```

The smoke runs a real image through create, start, a tool listing, a stop
that saves, a start that finds what was saved, stop and delete, in a scratch
scope of its own (`plexus_smoke_<run>`), so it never names
an image anyone works in. It is not part of `npm run check`.

On Linux and macOS, another check closes real servers as hosts do, and looks
from outside at the processes and files that are left:

```sh
npm run build
node scripts/check-mcp-close.mjs --home /tmp/plexus-check                       # this checkout's build
node scripts/check-mcp-close.mjs --home /tmp/plexus-check --npx <package or tarball>   # through npx
```

Give it a home of its own. Its other options, at the top of the script, choose
what the host sends, the state of the image, and its template. `--close kill`
leaves VMs on purpose, to show that the check sees them, then ends them.
