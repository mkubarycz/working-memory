# working-memory

**Working Memory is a desktop context-storage and workflow engine that treats
agentic workflows as a first-class citizen.** It gives AI agents (and you) a
durable, structured place to record what's happening, why decisions were made,
and what's left to do — so context survives across chats instead of
evaporating when a chat ends.

It does two things at once:

- **Context storage** — a portable SQLite database of durable **workstreams**,
For   **topics**, topic types, Agent Messages, and related control-plane documents.
- **Workflow engine** — agents drive the store through typed MCP tools
  (`ws-*` and `wm-document-*`). The standalone desktop app surfaces the live
  state so you can watch and steer.

## How it works

- **Storage:** the control plane owns a SQLite database opened through Node
  22's built-in `node:sqlite`. Schema changes are tracked in append-only
  migrations and applied automatically.
- **Agent access:** typed MCP tools expose the document store without requiring
  agents to touch SQL.
- **You see it:** the standalone Working Memory desktop app owns the Active
  rail, document editor, Markdown preview, chat, and settings UI. VS Code
  connects directly to the external MCP endpoint; no Working Memory extension
  is required.
- **Create workstreams:** use **NEW WORKSTREAM** beside **In Progress**
  in the Active rail. The topic creation editor includes a **New workstream**
  field under Workstreams. Describe the first topic to suggest its title, type,
  and the broader workstream name using the existing Simple / fast model.
  Manually edited fields are preserved. **Create Workstream & Topic** creates
  an In Progress workstream and saves the description as its first topic;
  nothing is created until you confirm. If the topic save fails after workstream
  creation, the draft keeps that workstream for retry rather than creating another.
- **Close a workstream:** right-click its row in the Active rail and choose
  **Close Workstream**. It moves to the archive; its topics, memberships, and
  authored content remain unchanged. **Reopen Workstream** returns it to
  In Progress.
- **Move or copy a topic tree:** right-click a topic in the left navigation or
  a workstream's document tree, including either Backlog view. **Move to...**
  and **Copy to...** each offer existing destinations and **New Workstream...**.
  Copy adds membership to the same topic IDs and retains all existing memberships
  and focus pins, including Inbox and other Backlog Workstreams; it does not clone
  documents. Move removes the source and consumes prior Backlog Workstream
  memberships as ordinary assignment does. Both preserve hierarchy, topic types,
  statuses, and authored content. New Workstream immediately creates an In Progress
  workstream named `<topic title> Workstream`, without a naming prompt or AI wait.
  Only the generated name is shortened to fit 120 characters, keeping the
  ` Workstream` suffix and leaving the topic unchanged. Failures show retry
  controls; retries, including reselecting the same move/copy action, reuse an
  already-created destination. Standalone workstream creation is unchanged. **Remove from
  workstream** removes only the selected topic's membership in the actual source
  workstream, not its other memberships or parent links.
- **Link targets:** hover over an internal or external link to see its target
  URL in a tooltip, including links in live Markdown, document previews, and chat.
  Authored Markdown is not changed.
- **Topic identifiers:** topic headers show creation and update times without
  the resource ID. Hover over a topic tab to see its full resource locator.
- **Draft autocomplete:** suggestions start after an idle pause once the body
  contains at least 24 characters; punctuation is not required. Changes during
  the ten-second request cooldown are queued, and stale responses are ignored.
  Model errors are shown with **Retry suggestions**; manual edits are preserved.
- **Built for recovery:** resources use explicit status and relationship
  fields, while the SQLite store remains portable and independently backed up.

## Development agents

The repository's [Coding Agent](.github/agents/coding-agent.agent.md) follows
the existing repository instructions and implements one bounded topic at a time.
It returns changes, validation results, and a short chat digest; it does not
integrate sibling changes or install into shared local environments.

The user-level **Coding Agent Commander** lives at
`~/.copilot/agents/coding-agent-commander.agent.md` and is reusable across
repositories on that machine. In a Copilot session, select it from the agent
picker and identify the repository, workstream/topics, and local environment.
The Commander creates an interactive nested Coding Agent chat per assigned topic.
The child starts with a Situation Report covering its task, existing delivery,
verified status, uncertainties, and next step. Discuss the topic in that chat;
the child sends blockers, requirement changes, and completion/digest updates to
the Commander through session messaging. A background subagent transcript is not
a substitute for this interactive conversation.

The Commander reviews and integrates
the result, validates and delivers locally, and proposes retrospective-driven
instruction improvements for user approval. It starts with one worker;
additional concurrency requires a user request.

This first iteration is human-started. Agent definitions do not establish a
persistent workstream watch or scheduler. Delivery does not close topics.

## Installation status

Working Memory no longer ships as a VS Code extension. Tagged releases publish
standalone installers built by `.github/workflows/release.yml`:

| Platform | Installer | Installs to |
| --- | --- | --- |
| macOS (Apple silicon) | `Working-Memory-<version>-mac-arm64.dmg` | drag to `/Applications` |
| Windows (x64) | `Working-Memory-<version>-win-x64.exe` (NSIS) | per-user `%LOCALAPPDATA%\Programs\Working Memory`, Start Menu and desktop shortcuts |

Both installers register the `working-memory://` URL scheme so chat links from
VS Code and other apps open the desktop UI.

**Prerequisite:** a running local Docker or Podman installation with Compose support.
Docker Desktop is supported; Podman Desktop is not required.
Installers only install the app; the data tier is managed from inside it.

On launch, Working Memory connects to a running data tier if one is
reachable (for example an existing `working-memory-control-plane` on
`127.0.0.1:7717`). Otherwise it checks the selected provider, loads the
prebuilt control-plane image bundled in the installer, and starts its default
instance with Compose, creating it on a fresh install. Loading the
image can take a few minutes. No npm downloads, local image builds, registry
login, or backend registry access are needed on the installed computer.
CI builds Linux ARM64 images for Mac installers and Linux x64 images for
Windows installers. Local `npm run build` / packaging builds the image using
Docker first; CI supplies it via `WM_DATA_TIER_IMAGE_ARCHIVE`.
The CI actions themselves use supported Node 24 runtimes; application build and
test commands still target Node 22.

Choose **Docker** (the default) or **Podman** under **Settings > System >
Container Provider**, or in the startup dependency dialog. The selection applies to
both managed backends and Container Apps. Executables, safe local connections, and
Compose invocation are resolved internally; there is no fallback to another engine.
Working Memory never launches Docker Desktop or starts a Podman machine. Install and
start the selected provider yourself, then use **Retry** if its CLI, engine, or Compose
support is unavailable. Podman requires an installed external Compose implementation
(`podman compose version` must work); both Docker Compose and podman-compose are supported.
Native Linux Podman and local Podman-machine connections are supported; remote TCP/SSH
engines are rejected. Docker continues to use local Unix-socket/named-pipe contexts.
Without an explicit context override, Docker uses the CLI's active context, including
local providers such as Colima; unavailable or remote contexts do not trigger fallback.

Changing provider is **not a database migration**. Existing registrations belong to
their original engine/connection (legacy registrations belong to Docker). The app
refuses to manage those registrations through another engine, recreate missing
registered data, or switch an environment's existing stateful Container Apps to
another provider. Return to the original provider to manage that data. New Windows
instances explicitly create engine-owned volumes; Compose treats them as external
and cannot silently create replacement volumes. No provider action deletes volumes.
Starting a stopped registered backend validates its existing database or volume before
the engine start command, just as recreation through Compose does.
Legacy backend registrations are pinned only after their container image, Compose
labels, data mount, loopback port and existing storage are verified; listing alone
does not adopt them. Stopped legacy containers are checked against configured port
bindings; running containers and owner setup still require live loopback bindings.
Failed new-instance provisioning keeps a per-port reservation so Retry reuses
the same storage, including after desktop restart; a missing Compose dependency does
not reserve an engine. After an installer update, Retry reconciles a pending bundled
image with the new archive while preserving its provider, connection, port and storage.
Pending bind storage also records initialization and refuses
to recreate a lost data directory or a database known to have been initialized.
Stateful legacy Container Apps must be adopted from their
verified Docker container and existing volumes, never inferred as new Podman storage.
Returning to a recorded app's original provider is allowed. On a stateful app's first
desktop Run, a native confirmation can explicitly initialize new empty storage if no
container, ownership record or existing volume is found. Cancel is the default:
only confirm for an app that has never stored data, not to recover a legacy app.
An existing unverified volume or recorded owner is never overridden by this action.

Open **environment menu > Manage instances…** (or **Settings > System > Backend**) to
manage the data-tier instances the app created. Reachable Working Memory servers the app did not
create (for example one started from this repo's `compose.yaml`) are listed as
**Self-hosted**: you can make them current, but start, stop, upgrade, and
backup are managed outside the app.

After an external machine migration, an **ownership conflict** is not a provider
outage. Use **Recover...** in Backend settings or the affected Container App
(also offered after an Observability feature ownership failure). Recovery searches
only the selected, validated local provider. It requires a unique existing
container matching the registration, verified local image content, labels, ports
and storage; Container Apps also require their environment, network and resource
settings to match. Backend recovery verifies all registered backends together;
they must be running with their existing databases and healthy endpoints, with
only the generated `/data` mount and `WM_CONTROL_PLANE_HOME=/data`. Extra or nested
mounts and alternate database homes must be restored externally before recovery. Missing
images must be restored locally before recovery; recovery never pulls an image.

Review the native confirmation before approving. Recovery changes only desktop
ownership metadata, including registered backend connections and the app's recorded
volume/provisioning bindings. It never starts/recreates containers, initializes or
copies data, changes credentials, or upgrades anything. It cannot transfer data
between providers. Keep your normal database/volume backups: recovery backs up
**metadata only**, under `recovery-backups` beside the ownership state. Interrupted
metadata commits block management and registration edits, including renames;
**Recover...** first offers to restore the saved
pre-recovery metadata, then searches again. Do not delete ownership files to force
legacy adoption. After recovery, explicitly retry the desired operation (including
Observability enablement). The recovery journal is published atomically before
ownership metadata is changed.

Podman may omit a redundant tag from a digest-pinned image name. The desktop
accepts that exact same-repository, same-digest form without relaxing claim or
credential checks. A raw image ID is not a version: it is resolved against the
registered local image and accepted only when the full image IDs match. Otherwise
version/update discovery stays unknown. If an already-owned Container App uses a
verified raw ID from an older local build, **Run** can recreate it with the current
image after checking claim labels, ports and data mounts. Status and recovery
checks still reject that image drift.

- **Add instance** starts a new, empty data tier. The first instance uses
  `7717` when it is free; others use the next free port from 7719–7799 (7718
  is reserved for the desktop link bridge) and are named
  `working-memory-control-plane-<port>`. Port selection skips existing instance
  storage, host listeners, and TCP ports published by other containers, including
  Docker Desktop ports that a loopback-only availability check can miss.
- **Make current** switches the desktop app to that instance.
- **Start / Stop** controls the container (the current instance cannot be
  stopped).
- **Backend update channel** chooses which backend version instances should
  run: **Off** uses the image bundled with the app, **Canary** follows the
  newest published rolling or Stable build, and **Stable** follows the latest
  non-prerelease tagged release.
  Canary and Stable images are pulled from
  `ghcr.io/mkubarycz/working-memory-control-plane`.
- **Update to <version>** appears when an instance runs a different version
  than the channel's target; it recreates the container with that image and
  keeps its data.
- **Current version** shows each instance's container-image version. If the
  container list only returns an image ID, Working Memory inspects that managed
  container to recover its configured image tag. Unknown versions are labeled
  explicitly, rather than implying the instance is up to date.
  Inspection errors remain visible without discarding known container states,
  versions, or updates for other instances.
- **Rename** changes the display name shown in the environment picker.
- **Back up…** writes a consistent SQLite snapshot
  (`working-memory-<name>-<timestamp>.sqlite`) to a folder you choose
  (default: Desktop). The instance must be running, and you must be signed in
  as its owner. The backend creates the snapshot using its already-open store;
  the desktop copies only that finished snapshot from the container.

Managed instances are recorded in the app's `data-tier/instances.json`
(`~/Library/Application Support/Working Memory` on macOS,
`%APPDATA%\Working Memory` on Windows). Data lives in:

- macOS: `~/Library/Application Support/WorkingMemory` (bind mount); other
  ports use `WorkingMemory-<port>`.
- Windows: the selected engine's volume `working-memory-data` (SQLite WAL is unreliable
  on Windows bind mounts); other ports use `working-memory-data-<port>`.

On macOS, a separate read-only SQLite process opening a live database on a
Docker bind mount has reproduced a backend `SIGBUS` (exit 135); database
corruption was not demonstrated. The managed desktop **Back up…** path now asks
the owning backend process to create its snapshot. Backend diagnostics and
incident/heap reports also use that process's existing store handle. The
resource-ID maintenance command below takes an offline-maintenance marker that
prevents this version of the backend from starting while it accesses the
database. These protections cover those supported Working Memory paths only:
they do not establish that arbitrary SQLite tools, older backend builds, or
other host/container processes can safely inspect a live bind-mounted database.
Stop the backend before external inspection or maintenance, and do not copy the
live database files as a substitute for a snapshot. Existing storage is not
automatically moved to a Docker volume.

Set `WM_DATA_TIER_AUTOSTART=0` to disable automatic data-tier startup.
This controls backend containers only, never provider startup.

Podman support is intended for canary feedback before Stable 1.7. Automated provider
fixtures cover lifecycle, upgrade persistence, Container Apps, ownership refusal and
diagnostic normalization. These tests are not evidence of real Windows/Podman
validation. Before release, exercise fresh install, provider restart, backend upgrade,
stateful Container Apps, owner bootstrap and crash/health diagnostics on Windows with
a real Podman machine and both Compose implementations. Installer-image preparation
and CI still use Docker; this is developer/release tooling, not an installed-app
Docker dependency.

Builds are not code-signed or notarized yet. On macOS, use **System Settings >
Privacy & Security > Open Anyway** (or `xattr -dr com.apple.quarantine
"/Applications/Working Memory.app"`). On Windows, choose **More info > Run
anyway** at the SmartScreen prompt. Intel Macs are not packaged; build locally.

The macOS development build (`npm run compile:desktop`) still installs
`/Applications/Working Memory.app` directly and uses your existing control
plane.

### Desktop updates

The desktop remembers its normal window position and size, plus whether it was
maximized, in the local profile's `window-state.json`. Ordinary quit/relaunch and
installed-app refresh use the same state. Reachable placements spanning connected
monitors are preserved; disconnected monitors or an inaccessible title bar trigger
a safe fit on an available display. Fullscreen and macOS Spaces are not restored.
Installing a new build does not change an already-running window; restoration
applies on the next app launch.

**Settings > System** contains **Front End**, **Backend**, and **Container Provider**.
Backend instances are cached across navigation and refreshed every 15 seconds
while the tab is visible; starting instances also receive faster health checks.
Refresh failures leave the last known list visible and show an error with Retry.
**Settings > System > Front End**
picks the desktop update channel: **Off**, **Canary**
(the newer of the rolling `canary` build and the latest Stable release), or **Stable**
(the latest non-prerelease `vX.Y.Z` release). Installer builds default to
Canary for `-build.N` versions and Stable for tagged versions; local
`npm run build` builds default to Off. The app checks 15 seconds after launch
and every six hours, then offers **Download** and **Restart and install**.

Canary compares the manifests' build publication timestamps, not their version
strings or the rolling GitHub release's original creation date. A newly tagged
Stable build therefore also becomes the Canary target until a newer rolling
build is published; a later rolling build can win even if its base version is
lower. Equal timestamps prefer Stable. Both desktop and backend channels use
this rule. Missing releases (HTTP 404) are allowed, but failed checks or invalid
comparison timestamps are reported rather than silently selecting an older build.

Each release carries an `update.json` manifest with the installer SHA-256 and
size; downloads that do not match are discarded. On macOS the updater copies
the app out of the DMG next to the installed bundle, checks its bundle id and
signature, and swaps it in after the app quits, so the app must live in a
folder you can write to (such as `/Applications`). On Windows it runs the NSIS
installer silently and relaunches. Electron's built-in updater is not used
because Squirrel.Mac requires a paid Developer ID signature. Set
`WM_UPDATE_RELEASES_URL` to test against another releases URL.

---

## Build

```bash
git clone https://github.com/mkubarycz/working-memory.git
cd working-memory
npm install
npm run compile           # shared client modules + control plane
npm run compile:desktop   # builds and updates /Applications/Working Memory.app on macOS
```

Local macOS desktop builds always update the stable
`/Applications/Working Memory.app` bundle, which can be kept in the Dock. A
build signals the installed desktop process to refresh after installation;
set `WM_DESKTOP_SKIP_REFRESH=1` to suppress that behavior. Local and installer
builds share the `Working Memory` app identity, so a build always refreshes the
running app instead of starting a second copy. Settings from earlier installer
builds (stored under `working-memory-desktop`) are copied into a fresh profile
on first launch; the old folder is left in place. The desktop stores
open document-tab identities and the selected tab per Working Memory
environment, then reopens current resource data in the same order after a
restart. CI builds prepare the application bundle but skip the local
`/Applications` installation.

The desktop installs its main-process error handlers before loading the app.
Startup failures and uncaught exceptions are logged and exit cleanly rather
than displaying Electron's raw JavaScript-error popup. Unhandled promise
rejections are logged without a modal popup. The latest failure is kept in a
private `main-process-error.log` in Electron's application logs directory;
errors are also written to stderr, keeping MCP protocol stdout clean.
`npm start --prefix desktop-ui` uses the same guarded package entry.

For local builds that remember credentials, create an **Apple Development**
certificate once in **Xcode -> Settings -> Accounts -> Manage Certificates ->
+ -> Apple Development**. A free Apple account is sufficient for local
development signing; this is not distribution signing or notarization.
Builds automatically prefer a single valid Apple Development certificate and
use its SHA-1 to select the signing identity unambiguously. If several are
installed, set `WM_DESKTOP_CODESIGN_IDENTITY` to the desired certificate SHA-1.
An explicit identity always takes precedence, including Developer ID
certificates used for distribution.
If a newly created certificate is not listed as valid, check that Apple's
[Worldwide Developer Relations G3 intermediate certificate](https://developer.apple.com/support/expiration/)
is installed. Install the intermediate from Apple's Certificate Authority
site; do not override certificate trust or add an unverified root.

The stable Apple **Team ID** lets macOS retain Keychain trust across changed
builds. The first build with the new signer may ask for the Mac login password:
choose **Always Allow** in that native dialog once. The signing key may also
need a one-time authorization for `codesign`. Never enter either password in
chat, scripts or environment variables.

Without an Apple Development identity, builds retain the
`Working Memory Local Code Signing` fallback when installed, or use ad-hoc
signing for CI and machines without credentials. A self-signed certificate
without an Apple Team ID is **not** enough to avoid repeat prompts: macOS may
record a per-build code hash even when its designated requirement is stable.
Identity lookup failures stop the build rather than silently changing signers.

### Isolated large-store performance checks

`scripts/benchmark-documents.mjs` uses production HTTP/MCP entry points in a
disposable Docker backend with exactly 1 CPU, 1 GiB memory and no additional
swap allowance. It creates a labelled private volume and dedicated network,
verifies their identities and the effective limits, publishes an ephemeral
loopback port (never 7717/7719), and removes only its own resources. It accepts
no live target URL and never opens SQLite on the host.

After compiling the control plane, use an existing local image and embedding
helper/model installation:

```bash
node scripts/benchmark-documents.mjs --image <local-image> \
  --backend-dir out/control-plane --realistic --scales 10000,30000 \
  --samples 20 --first-samples 3 --output <report.json> \
  --embedding-runtime <existing-wm-embeddings-executable> \
  --embedding-model-directory <existing-minilm-1110a243-directory>
node --test scripts/benchmark-documents.test.mjs
```

The seeded workload varies Markdown body lengths, vocabulary, references,
Unicode, parent fanout and workstream memberships. It measures creates,
reads/search/query, ready semantic search, Related and placement suggestions.
First-request samples restart only the disposable backend: **not OS-cold**.
Reports include sample counts, p50/p95, throughput, cgroup lifetime peak/cache,
process RSS and OOM counters. Failed attempts remain in all-attempt latency
and elapsed-time/throughput totals; successful latency and failed-request
elapsed time are also reported separately. Bounded transport diagnostics
capture cause/code/timing and HTTP lifecycle settings, never authorization
headers or request bodies. Host model startup, CPU and sampled RSS are
separate from the backend's limit. Indexing uses real production passages and
a bounded exact-text vector cache; query inference does not use that cache.
Indexing wall time is therefore not an uncached host-inference estimate.

For attribution, `--compare-backend-dir <other-compiled-control-plane-directory>`
compares compiled code on byte-identical copies of the stopped disposable
store, including its IDs and vectors, in the same image. Separate labelled
volumes prevent new indexes from contaminating the baseline. File hashes are
verified inside each container before its SQLite owner opens the restored store;
both variants must retain true index readiness. Temporary file
copies are private, never opened with host SQLite, and removed after controls.
The harness verifies code hashes and compares responses except timings. Keep
code snapshots unchanged during a run. Small first-request sample sets and shared
host scheduling are explicit limitations, not latency guarantees.

Generic document reads apply readable-kind restrictions before pagination.
Substring reads preserve case-insensitive matching over the exact envelope
JSON, but sort row identities and hydrate only through the requested matched
page. An absent or sparse substring can still require a full scan; a small
result limit is not a bound on execution work. Embedding ranking reads the
existing little-endian float32 vectors through typed views, with alignment and
endianness handling; model, passage coverage and scoring semantics are unchanged.
An expression index on passage topic ID and vector length lets coverage/byte
statistics use a small index instead of repeatedly reading large vector and
excerpt rows. It adds index storage/write maintenance, not cached counters or
new document state; permission and current-version checks are unchanged.

In the paired 30k-topic run, serial warm p50 improved from 656 to 69 ms for
unscoped pages and 4,962 to 2,630 ms for semantic search. This was **not a clean
acceptance pass**: concurrency-four Related/placement still had 4/3 failures,
and semantic successful p95 was 37.6 seconds. Reliability remains tracked in
[#122](https://github.com/mkubarycz/working-memory/issues/122); indexing scaling
and unmeasured write overhead remain in
[#123](https://github.com/mkubarycz/working-memory/issues/123).

## Desktop AI providers

Settings > Models supports **OpenAI-compatible / Azure Foundry** and
**GitHub Copilot (local CLI)** profiles. Fresh installs default to a single
**GitHub Copilot** profile (model `auto`) on every routing cell. Existing
configurations are unchanged; adding Copilot does not change existing
endpoints, keys, or routing.

To dogfood Copilot:

1. Sign in with the account that has your Copilot license: install the
   official [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli)
   (`brew install copilot-cli`, or `winget install GitHub.Copilot` on Windows)
   and run `copilot login`, or run `gh auth login`.
3. Add a model profile in Settings and choose **GitHub Copilot (local CLI)**.
4. The model dropdown loads automatically. Choose a model (or `auto`) and **Test**.
   If loading fails, the error is displayed with **Retry loading models**.
   Retrying starts a fresh connection after a sign-in failure. A failed refresh
   preserves the loaded model list, selected model, and routing.
5. Assign that profile in the **Routing matrix** section of **Settings > Models**.
   Model profiles, routing and Human settings save automatically after a short pause
   or when leaving a field/view. Saving and validation errors are shown; incomplete
   profiles must be completed before the configuration can be saved. Chat currently uses
   **Complex / medium**; topic title/type autocomplete uses **Simple / fast**.
   Assign all nine cells to Copilot to replace Azure for all configured routes.

The installed desktop app uses the native Copilot runtime bundled with the
app. It does not require Node.js on PATH or automatically select an installed
CLI launcher. Packaged installations launch the native executable from
`app.asar.unpacked`; development and local unarchived builds use the SDK's
default runtime path. Set `WM_COPILOT_CLI_PATH` in the app's launch environment only
to explicitly select an external executable, whose runtime dependencies you
must provide; `bundled` selects the default runtime. Inherited
`COPILOT_CLI_PATH` overrides are ignored. It uses the CLI's existing
authentication. If that account is not signed in, it can reuse the active
`github.com` account from GitHub CLI (`gh`), including Homebrew installations
missing from a macOS GUI's PATH. The token is read by the native process and
passed only to the Copilot runtime; it is never stored in model configuration
or sent to the renderer. Explicit token overrides are not replaced with another
GitHub identity. Inherited SDK session tokens are ignored so a desktop launch
does not depend on an agent's temporary sign-in.
Copilot requires an eligible account and employer permission
for CLI use; plan allowances, model access, and billing rules apply.

This is a model-only integration: Copilot's shell, filesystem, MCP tools,
skills, and repository instruction discovery are not enabled. The app sends
the current transcript and tool schemas, validates JSON tool proposals, and
executes them through Working Memory's existing confirmation and command
journal path. Attached images are passed as image attachments. Each model
turn uses an isolated session that is deleted afterward. Copilot errors are
reported explicitly; requests never fall back to Azure automatically.
Inherited `COPILOT_PROVIDER_*` BYOK overrides are removed from the runtime
environment so selecting Copilot does not silently use an Azure endpoint.

The normal test suite mocks Copilot and makes no billed model requests. To run
the opt-in live test with a signed-in local CLI (uses your Copilot allowance):

```bash
WM_COPILOT_SMOKE=1 npm test --prefix desktop-ui -- tests/copilotProvider.integration.test.ts
```

Set `WM_COPILOT_SMOKE_MODEL` to test a different model; the default is
`gpt-5.4-mini`. The smoke test uses synthetic prompts and tool results, never
mutates Working Memory documents, and deletes its temporary Copilot sessions.

## Persistent control-plane container

The Working Memory SQLite data tier and Streamable HTTP MCP server can run as
a dedicated Docker Compose service. The service:

- bind-mounts the existing data directory at `/data`, so `journal.sqlite`
  remains on the host and survives container replacement;
- publishes MCP and health only on `127.0.0.1:7717`;
- restarts automatically unless explicitly stopped;
- exposes `GET /health` and Streamable HTTP MCP at `/mcp`.

Create a local `.env` with an absolute host path. On macOS:

```bash
cp .env.example .env
# Edit WORKING_MEMORY_DATA_DIR for your username if needed.
npm run container:start
docker compose ps
curl http://127.0.0.1:7717/health
```

The default production data directory on macOS is
`~/Library/Application Support/WorkingMemory`. Stop any host control-plane
process before starting the container so only one process opens the SQLite
store. View logs with `npm run container:logs` and stop the service with
`npm run container:stop`.

Use `npm run container:start` for local replacements as well as initial startup.
It registers planned deployment maintenance before invoking Compose and waits
for container health. It defaults to `http://127.0.0.1:7717/mcp` and the installed
desktop's `Working Memory` user-data profile. Set `WM_INSTANCE_MCP_URL` and
`WM_DESKTOP_USER_DATA` for another endpoint or desktop profile (including
source-tree development profiles). Custom stop/backup/replace sequences must
wrap the **whole sequence** with the maintenance wrapper described under
[instance monitoring](#instance-monitoring-and-automatic-incident-reports-141), rather than call
bare `docker stop` / `docker compose up`. Bare container commands do not convey
deployment intent and their boot changes remain reportable.

The daemon binds to loopback by default outside Docker. The container sets
`WM_CONTROL_PLANE_HOST=0.0.0.0` internally so Docker can publish it, while the
Compose port mapping keeps the host exposure restricted to `127.0.0.1`.

## Store path resolution

The control plane resolves its data directory from
`WM_CONTROL_PLANE_HOME` and otherwise uses the platform application-data
default. The desktop app connects to the selected control-plane environment;
it does not open SQLite directly.

## AI-driven document search

Search is experimental and **off by default**. The instance owner can enable
**Working Memory search** in **Settings > Features**. The choice is persisted
per instance. Turning it off hides/closes Search, stops active requests and
blocks search IPC and MCP discovery/query execution without changing documents.
Expanded flags use `/features/v2`; `/features/v1` retains its Host tasks-only
contract for existing desktops. New desktops fall back to v1 only when v2 is
unavailable, preserving Host tasks while leaving unsupported Search disabled.

When enabled, click the magnifying glass beside Refresh in the upper-left rail to open a
permanent **Search** tab. Describe what you want to find in natural language,
then select **Search**.

Enter submits the query; Shift+Enter inserts a newline. Use the page icon in the
textbox's upper-right corner to toggle **Multiline mode** (white when off, dark
when on) for chat-style expanded composition: Enter inserts newlines and
Ctrl/Cmd+Enter submits. Switching modes preserves the text.

Single-word searches such as `nanites` or `bank` return local matches without
calling an AI model or performing AI-selected source reads. Add to the search
text to narrow results; there is no separate AI refinement action. Normal
result caps and bounded indexed text are shown as top matches, not as evidence
errors or tool failures. Longer requests use the configured
**Medium / Complex** model profile and a host-controlled, read-only tool loop:

1. Search retrieves local evidence before asking the AI to interpret the request.
   Exact whole-word/phrase matches are returned first, including matches below
   the semantic relevance cutoff. Searching `bank` shows documents containing
   that word before semantic-only matches or suggestions for narrowing it.
   The AI uses the document/workstream selected when opening Search as context.
   Retrieved rows display immediately, before AI configuration or refinement.
   Refinement runs without blocking those rows; cancellation or a model failure
   leaves retrieved results available and explicitly reports the interruption.
2. AI chooses local semantic searches or structured document queries, follows
   workstream membership/parent/type relationships, reads bounded body chunks,
   and can retry different strategies. Structured filters/counts run in SQLite
   before paging; literal queries scan stored search projections rather than
   rebuilding every document's text, and preserve version strings such as `1.5`.
   Body ranges are sliced in SQLite; `bodyOffset`, `bodyLimit`, `bodyLength` and
   `nextBodyOffset` count Unicode code points. AgentMessage evidence includes
   searchable scheduling, recommendations, decisions and relationships, not
   opaque metadata. Ranked excerpts are SQL-capped at 1,200 code points.
   Structured query `version`/`expectedVersion` remains numeric but is scoped to
   the readable queried kinds, not the whole store. Topic-only pages survive
   CommandJournal/log writes; changes, deletion, restoration or membership edits
   to any Topic still invalidate them. Keep filters fixed between pages. Collect
   all matching identities before updating them; after a conflict restart at
   offset 0 rather than advancing a stale offset. Per-kind counters and SQL
   triggers are installed with the existing search-index setup; they preserve
   authored documents and also detect direct resource writes and hard deletion.
3. Discovery embeds the search phrase using the same local model/index as
   Related topics, then ranks supporting passages across readable Topics,
   Workstreams, AgentMessages, CommandJournals, TopicTypes, Agents and
   ContainerClaims. Only safe searchable projections are indexed, never Config
   values or arbitrary journal/tool payloads. Connected applications are excluded
   from this Search surface: no app catalog, discovery or app tool calls.
4. AI returns typed summaries, linked lists, tables, verified query counts or
   clarification suggestions. Titles/statuses come from actual sources; invented
   source IDs and unsupported counts are rejected. Narrative summaries are
   always evidence-cited, even after an unrelated empty query, but not mechanically
   proven factually correct. Matching documents are retained even if the AI
   only asks a clarification; optional refinements follow the results.
   An empty semantic retrieval means zero sufficiently
   similar passages, not proof the information does not exist. Exact totals
   require structured query evidence.

Open results to browse and return to Search without losing the request, original
scope, results or completed retrieval trace.
Closing the Search tab clears that session; reopen Search from another document
to start fresh with that document's context.
The renderer snapshots the reactive search scope before passing it through
Electron's context bridge. Preload IPC normalization runs after that boundary
and cannot make renderer proxies transferable; browser tests exercise the bridge.

Search and Related topics use the same compact tree-style result widget with
separate **Similarity** and **Confidence** labels and supporting Markdown quotes.
Similarity is raw vector cosine similarity, not a probability or an exact-match
score; a literal identifier can have low semantic similarity and still be a
verified High-confidence term match ranked first.
Excerpts are collapsed by default. Search automatically expands a sole
High-confidence result; in the retrieved list, other results follow in separate
Medium/Low-confidence (or unavailable) sections with their excerpts collapsed.
When multiple High-confidence results exist, none is automatically expanded.
Confidence is a local, transparent evidence-strength heuristic: High means a
verified exact word/phrase occurrence, or passage cosine >= 0.65 and document
cosine >= 0.50 with complete coverage; Medium means passage cosine >= 0.45 and
document cosine >= 0.35; otherwise Low. Passage and document agreement uses the
same query vector. Limited coverage prevents semantic High. Exact-term High
verifies occurrence, not the intended meaning; tooltips explain each rating.
Structured-only results show unavailable scores rather than inventing them.
Read enrichment preserves scores, term-match evidence and supporting passages
only when the document version still matches.
Document links in results, tables and citations can be dragged like rail
items: they provide a Markdown link and, once prepared, a native Markdown
context attachment. Topic drops onto a workstream add the topic tree without
removing existing memberships; open workstreams can be reordered in the rail.
Topic handles share their preparation/drag controller and right-click menu with
Related topics. Topic results offer **Add Child...** and **Add to workstream**,
not removal or pinning. Children use the parent's sole workstream, otherwise
the picker asks which workstream to use. Membership addition requires an explicit choice of an
open workstream (Queued, In Progress or Backlog). This adds membership only:
existing memberships, focus pins, parent links and topic status are preserved.
The dedicated membership action checks the Search flag and open workstream
inside the topic write transaction. Closed workstreams are excluded; concurrent
topic edits produce a visible conflict rather than overwriting newer membership.
Model, transport and save failures remain visible and retryable; search never
falls back silently to an unranked full-store listing.

Search is bounded to eight model turns, 24 tool calls and
90 seconds per request. The initial host retrieval counts toward the 24-call
total. Batches of evidence reads execute sequentially within that remaining
budget; there is no separate four-call-per-turn limit. Budget errors report
the total, calls already used and size of the rejected batch.
Model evidence/context and semantic result counts are
bounded; incomplete pages/body chunks, truncated responses and tool failures
are visibly marked. Cancel stops follow-up calls and signals pending query
inference/MCP requests without disconnecting shared clients. A busy host (HTTP
409) is retried until cancellation or the inference deadline, with backoff
starting at 500 ms and capped at two seconds, never replaced with keyword results.
Local query inference allows up to 60 seconds, including cold model startup;
the desktop MCP client allows 70 seconds for that tool so the backend can return
a useful timeout error before the client expires. The overall Search deadline
remains 90 seconds. Initial retrieval failures appear in read-only activity with
their elapsed time, even when no documents have been returned.
External indexing callers need `content.read`, `settings.read`, and
`settings.update` for `wm-embeddings-next`, because pending work can include
settings documents as well as content. Update permission alone never authorizes
reading their passages.
Activity separates each AI turn from retrieval calls and shows local-model
startup (including cache verification/loading), inference, ranking and host
round-trip times. Host round trip includes transport and busy retries; startup
is zero for an already-loaded helper, or unavailable with an older host.
New hosts add timing metadata only for callers opting in with
`X-WM-Embedding-Metrics: 1`, preserving strict response shapes for older containers.
Switching environments cancels searches
and discards stale results. Read-only activity is inspectable without storing a
write-only CommandJournal or exposing model chain-of-thought.

AI-driven Search uses existing AI configuration for conversation and the
**local embeddings index** for retrieval. Search requires Embeddings enabled
and complete indexing of the caller's readable WM documents. Disabled/pending
states are checked before any AI call and before semantic retrieval; edits
during query inference are checked again before returning results. A paused
but fully indexed corpus remains searchable. Indexing the first 32,000 body
characters counts as indexed; later text remains outside semantic coverage,
and AI answers using incomplete evidence are marked partial. Local match lists
instead indicate their bounded retrieval without implying a failed read.
No keyword/partial-index fallback is
used by this surface. Only retrieved evidence is supplied to the configured model,
not the entire store; Config secrets are excluded and tool output (including
JSON embedded in MCP text) is redacted. Sanitizer limits mark answers partial.
AI explanations are rendered as plain text, not executable Markdown/HTML.
Expandable source quotes use the normal safe Markdown renderer and the selected
environment's attachment URL.

The read-only `wm-semantic-status` reports enabled/readiness and readable
document coverage without contacting the host. `wm-semantic-search` accepts
`{ "queries": ["Trouble signing into the service"], "kinds": ["Topic"], "limit": 20 }`
and returns versioned sources with the best supporting passage, raw cosine
`similarity`, and a `limited` coverage/result-cap marker. Permissions are
rechecked and filtered before ranking/limits. Related topics still returns only
Topics even though the shared index covers other document kinds.

MCP callers use the same read-only retrieval as desktop Search. For topic-only
search, call `wm-semantic-search` with
`{ "queries": ["health"], "literalQuery": "health", "kinds": ["Topic"], "limit": 20 }`.
`literalQuery` supplies an intentional full-phrase lexical anchor; results include relevance,
evidence confidence and source IDs. Use `wm-document-query` for literal filters,
exact counts, workstream membership or full source reads. Conversational AI
interpretation remains desktop-owned, not an extra MCP or HTTP search endpoint.
Search, Related topics and placement share general lexical/semantic retrieval.
Words, phrases and punctuation-connected references of any format remain strings;
whole-token verification rejects partial or near identifiers, regardless of FTS
stemming. Lexical evidence uses full saved search projections, including text
beyond embedding coverage, but excludes historical missing-body projection
artifacts. Source-based discovery proposes important words and adjacent phrases
from the full saved title/body using indexed vocabulary rarity estimates, then
evaluates at most 128 proposals in one indexed candidate scan against the eligible
corpus and selects up to 12. An anchor counts at most once per eligible document,
even when repeated in its text.
This bounded heuristic is not exhaustive extraction: equally distinctive terms
can compete for the proposal budget. Derived anchors occurring in at least half
of three or more eligible documents are suppressed; an explicit `literalQuery`
phrase is exempt because the caller intentionally requested it.

Up to 50 verified lexical candidates (BM25 order) and 50 semantic candidates
(cosine at least 0.35) are combined with weighted reciprocal-rank fusion:
`1 / (61 + semanticRank)` plus `1.25 / (61 + lexicalRank)`, using zero-based ranks.
Exact verification and eligibility filtering precede the lexical limit.
The higher-is-better semantic-search `score` is **fusion relevance**, neither
cosine nor calibrated confidence. `similarity` remains the measured vector
cosine; High lexical confidence verifies occurrence, not intended meaning or
correct placement. Desktop Search preserves host relevance order, rather than
always putting every lexical hit first. Bounded candidate lists do not eliminate
the existing scan of eligible vectors/passages. No entity embeddings, new model
or LLM reranker are required.

Agents can call the read-only `wm-document-search` tool with
`{ "queries": ["authentication", "sign in"], "kinds": ["Topic"], "limit": 20 }`.
Each phrase matches all of its stemmed words; alternative phrases are combined
with OR. Results include `id`, `kind`, `title`, `excerpt`, and a BM25 `score`
(higher is better). Permission filtering happens before the result limit and is
rechecked on each request. The desktop chat assistant receives and recommends
this tool only when Search is enabled; otherwise it uses existing read filters.
If feature settings are unavailable, ordinary chat logs the failure and omits
Search after a bounded probe, without blocking its other MCP tools or changing
the 404-only feature-version fallback.
The existing `wm-document-read.query` substring filter remains unchanged.

The control plane alone owns the derived FTS5 index. Startup backfills existing
live resources without rewriting their source, timestamps or resource versions;
transactional triggers keep create/update/delete/restore and rollback consistent.
Persistent triggers only enqueue changed resource row IDs using built-in SQL.
Connection-local triggers maintain projections on upgraded writers; older
backends can still write without registering `wm_search_text`. Queued legacy
changes are repaired on startup or before the next search without rewriting
authored resources. Startup replaces earlier experimental function-dependent
triggers, so run this backend once before rolling back an experimental database.
Kind descriptors supply searchable text, including Config's key-only projection
that excludes configuration values. As with all resource writes, connections must
be opened through `openStore` to install the local projection function and triggers.

### Local embeddings and Related topics (V1)

With Search and Embeddings enabled, saved topics show **Related topics**:
hybrid candidates ranked by lexical/semantic fusion relevance.
Results include supporting passages and label existing parent/child links;
they never create links or modify authored documents. Compact topic-tree-style
rows show measured vector cosine similarity (not fusion relevance or a confidence
percentage). Supporting Markdown passages are quoted beneath the title when
expanded; they start collapsed. The section is hidden
when Embeddings is disabled, without running related-topic retrieval. Pending
source topics show an indexing message, not keyword substitutes.
Verified lexical anchors from the source title or full body can discover topics
with low semantic cosine. They show **Term match** and High literal-evidence confidence,
even when their measured cosine similarity is low; that does not prove shared
meaning or authorize a relationship. Related topics and placement use the same
hybrid matcher. Existing workstream filters and current-index requirements
still apply. Ordinary
keyword MCP search remains available separately; desktop Search uses hybrid retrieval.

Related topic handles share drag handling with the workstream tree: drag to the
left rail or export the same Markdown context attachment to VS Code. Their
right-click menu offers **Add to workstream** and **Add Child...**, not removal
or pinning. Child creation uses the parent's workstream when there is exactly
one; otherwise it asks for an open workstream before opening the normal form.
Search and Related topics share the result component, topic actions and workstream picker.

Saved topics without a family lazily load an advisory placement by default, without blocking the
document. **Settings > Features > Automatic topic placement suggestions** turns
automatic requests off instance-wide. **Topic actions > Refresh placement**, or the
placement card's overflow **Refresh**, opens a read-only manual review. Search and
Embeddings must be enabled separately.
Shared placement cards require an updated backend; an unsupported backend is reported
explicitly rather than replaced with desktop-local state. The existing read-only
suggestion API and older Features endpoint shapes are unchanged.
When an automatic suggestion is waiting for indexing, the visible saved topic
rechecks up to five times with increasing delays (about one minute plus request
time). A completed index can therefore reveal the recommendation without a manual
refresh. If indexing stays pending, the panel explicitly says automatic checks
stopped; manual **Refresh** remains available. Disabled features or request errors stop
recovery. Changing the topic, version, environment, saved state or visibility
cancels the old recovery; returning to a visible saved topic starts fresh when
automatic suggestions are enabled. Requests do not overlap within the panel,
and pending recovery does not change indexing settings or relax complete-index
freshness requirements.
Working Memory compares the topic's
indexed embeddings with readable topics and workstreams and proposes a parent
and workstream, showing only the highest-ranked eligible recommendation with normal
topic/workstream links. Placement is an optional typed `AgentMessage` card in the same
strip as regular messages, not a separate header box. **Related**, next to
**Live** and **Source** (or read-only **Preview**), contains Family and Related Topics.
The metadata header keeps the status control without a visible Status caption.
A single Workstream remains a link; multiple memberships use the first name and a
caret opening all clickable memberships, including focus markers. Updated stays
visible; its caret reveals Created immediately below. Full timestamp tooltips remain.
Placement cards expose **Accept**, **Close card** and a three-dot menu;
**Refresh** and **Bug Report** live in that menu. No card type can add more than three
top-level toolbar controls. Ancillary navigation, Snooze and decisions use overflow.
placement actions are compact icon-only buttons sharing the header feedback button's
outlined pink-accent style, with action names in tooltips and accessible labels.
Compact placement cards show the actual Parent/Workstream proposal at normal font
size, without duplicating source context. No parent recommended never means remove
an existing parent. Placement cards are excluded from Workstream strips by their
shared type configuration, not by deleting or globally filtering the messages.
The expanded body contains the proposal and operation state. Supporting evidence
is shown in the bug-report dialog and included in the report explanation. Bug-report
privacy/delivery details are collapsed rather than four default paragraphs.
The entire environment shares placement card history and dismissal. An unresolved
card updates in place; unchanged dismissed advice stays dismissed after reopening,
reloading or switching desktops. Changed targets or material displayed confidence
create a new card after dismissal, not a resurrection. Incidental versions, timestamps,
renames and score jitter do not cause recurrence. Pending retries are not persisted
as new messages. Empty results are shown honestly without inventing a recommendation.
Removing a placement message from the refreshed Topic collection clears its visible
card without reopening the Topic. An authoritative refresh with no message also
clears unchanged cached advice; late pre-removal responses cannot restore it.
Closed history or another selected card does not mask deletion. A newly published
ID is not treated as removed until it has appeared in the Topic collection.
Unrelated closed-history updates do not override an authoritative no-message response.
Newly published advice appears immediately while the Topic collection catches up.
Explicit publish/accept choices still finish if their old card disappears while
waiting; completion does not restore a removed record from a stale response.
Manual review uses read-only `wm-topic-suggest-placement` and does not create or
update a card. **Accept** applies exactly the captured, version-guarded recommendation
and retires any active placement card. **Minimize** and the review popup's **Close**
both publish a visible compact card, then dismiss the popup; they do not resolve it.
This explicit publication can create a new card for previously dismissed unchanged
advice. Empty results also appear in review: Accept explains why it is unavailable,
while Minimize/Close can publish an honest no-advice card. Pending/error previews
never create cards. Errors keep review available, with explicit refresh/cancel recovery.
Clicking a card still expands details inline, not in this manual review popup.
`wm-topic-refresh-placement-card` is an atomic mutation requiring Content read/create/update;
its explicit `decision: publish|accept` takes the captured ready `preview`, validates
source/target versions and never silently substitutes freshly recalculated advice.
The optional JSON `card` descriptor
defaults to standard presentation when absent, needs no SQL migration or historical
document rewrite, and stores no executable actions. The registered application agent
attributes generated placement messages. Old readers retain human-readable Markdown;
old strict backends must be upgraded before accepting typed cards.
Already-authored Parent and Workstream relationships show a neutral **Current**
indicator, not an uncertain confidence level or arrow. A new Parent can still be
recommended in the current Workstream; Apply only adds missing relationships.
Each proposed relationship shows its own **Low**, **Medium** or **High** evidence
confidence, with a distinct reason in its tooltip and accessible label. Workstream
evidence considers relevant destination content, authored neighborhood support,
and the parent's membership. Membership of a proposed parent is conditional on
that parent's relevance and capped at Medium, not independent confirmation;
an existing authored parent's membership can also provide Medium evidence.
New Parent eligibility requires a relevant authored example with an actual
child-to-parent edge and a workstream shared by that child and parent. Similarity,
an exact title/ID reference, common workstream membership, or unrelated children
do not establish this direction. A flat workstream can legitimately produce
**No parent recommended**. If the workstream is already Current and no new
relationship is justified, placement abstains rather than suggesting a no-op.
An existing Current Parent can still justify a new Workstream through its authored
membership, even when its text is not similar.
Parent confidence is capped by the
authored parent/workstream recommendation confidence,
so a literal occurrence cannot promote weak structural support. Joint confidence
uses the lower level of the relationships actually proposed; Current facts are
excluded rather than assigned Low or High. These levels are not percentages or
calibrated probabilities. Generic template words alone (such as "Search", "bug
report" and "Acceptance Criteria") cannot provide High placement confidence;
verified meaningful references and strong semantic matches remain usable for
content relevance, but do not alone qualify a new Parent.
This safeguard is placement-only: Search/Related occurrence and ranking semantics
are unchanged. High lexical evidence verifies text occurrence, not meaning or
correct placement.
No Parent indicator is shown for workstream-only suggestions. Older backends that
only return joint confidence show **Unavailable** for the separate indicators,
with guidance to update the backend and refresh, rather than copying the joint
level. Bug reports retain both separate reasons and the existing joint confidence.
The indicators share a right-hand column regardless of resource title length.
High is bold with an up arrow; Low has a down arrow. Current, Medium and Unavailable stay
neutral without arrows; arrow glyphs are decorative for assistive technology.
The trusted-LAN warning remains visible before sending and retrying a report.
The same notice explains that configured public delivery uploads encrypted reports
to Azure; otherwise delivery uses the trusted-LAN route. Preview retries reuse the
prepared destination, so saving a failed tracking note does not require rediscovery.
A workstream-only recommendation
remains usable when no parent is eligible. Similarity is not certainty or an authored
relationship. Select **Apply** to add the proposed relationships; nothing is moved,
closed or linked automatically. Self/descendant parents are excluded, and changed
source/candidate versions require fresh suggestions before applying. Disabled or
pending embeddings are reported explicitly. **Bug Report** captures the placement
snapshot so an incorrect recommendation can be reported without rerunning it.
Placement retrieves broadly with the same general lexical/semantic fusion from
the saved title or body. Before using content as placement evidence it verifies
it against a non-mutating authored-content projection, bounded to the first
32,000 indexed body characters. Automatically captured bug reports contribute
their title (without generated report prefixes) and **What was the bug?** complaint only, not Supporting evidence,
Search results/activity, old suggestions, nested reports or other diagnostics.
Ordinary fenced/indented code and block quotations are also excluded from this
verification. Embedding similarity involving excluded captures cannot establish
authored content relevance; a corroborated literal match in the retained authored
text is required instead. Missing, truncated or uncorroborated evidence can cause
abstention, not an invented hierarchy. Stored Markdown, global Search/Related
searchability, retrieval scores and existing embeddings are unchanged; no
reindexing or new model call is required.
Similarity remains the actual cosine score; literal confidence is not approval
to create a relationship. Parents must still be open, non-descendants and members
of an open workstream; a matching unplaced topic remains searchable but is not
an eligible parent/workstream pair.
Backlog destinations are filtered before direct ranking, structural pair support
and result limits unless the source currently belongs to an eligible Backlog
workstream. This uses saved Workstream lifecycle status (`backlog`), not a title,
pin or unsaved UI draft; missing/deleted memberships do not qualify. The same
eligibility is checked again by placement-specific **Apply**, including when a
source workstream's lifecycle changes without changing the topic version.
Ordinary manual placement and document CRUD are not restricted by this rule.
All real Backlog workstreams, including Inbox, qualify identically. The virtual
**Backlog** view contains topics without a workstream; it is not a membership
and does not qualify an unassigned topic for Backlog destinations. Inbox's
existing lifecycle invariant is unchanged.
Placement also uses up to 50 hybrid-ranked, live, non-descendant topic neighbors
with usable authored destinations as examples of organization. Closed children
can remain examples without being reopened; proposed parents and workstreams must
still be open. Eligibility is checked before the structural neighborhood limit,
so unorganized lookalikes cannot crowd out authored examples.
A neighbor contributes placement support only with High authored-content evidence
(a meaningful corroborated literal match or strong semantic evidence without
excluded captures). Verification is bounded to the retrieved neighborhood;
unverifiable examples are not votes. A qualifying neighbor votes only for its existing
parents in workstreams shared by that neighbor and parent; unorganized duplicates
do not invent a destination. Each example's vote is its source-to-neighbor cosine
(or unit weight for verified lexical evidence), divided equally among its eligible
parent/workstream pairs. Pair support is multiplied by its share of all organized
vote weight, so disagreement and multiple destinations dilute support. This is
added to the direct hybrid rank normalized to the best direct candidate.
Multiple strong agreeing examples can therefore recommend a container whose own
text is less similar; a new direct or exact-reference parent match without such
authored graph evidence is ineligible. A single relevant authored example can
provide directional evidence, never merely a child-count rule.
Lone or conflicting qualifying examples remain Low structural evidence; at least two
strong, relevant semantic examples with undivided agreement and complete coverage
can reach Medium structural evidence, never a calibrated probability. This can
support Workstream relevance but does not hide a weak proposed Parent in the joint
confidence. The existing supporting-evidence report names up
to three examples and reports weighted support. Similarity and excerpt still
describe the proposed parent (or direct workstream), not its supporting children.
Relationships are read fresh on every suggestion, with no learned persisted state,
additional model call, unbounded body hydration or re-embedding for the query. Existing
eligibility, explicit additive Apply and version checks are unchanged.

Enable local indexing with the **Embeddings** switch in **Settings > Features**.
Monitor indexing history in **Observability** (enable **Observability Container App**
in **Settings > Features** if needed). Pause/resume, Retry and local service
troubleshooting remain in **Settings > Diagnostics > Embeddings**. Enabling downloads
the pinned Apache-2.0 [MiniLM model](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
(about 87 MiB) once, verifies file sizes and SHA-256 hashes, and caches it in the
desktop profile. WM document text is processed locally, not sent to Hugging Face.
The bundled helper includes its runtime; users do not install Python or a model
server. On macOS, background Embeddings and MCP connector processes forward app
activation and resource links to the desktop UI, without stopping background work.
Starting a background process alone does not open a desktop window.
Developers building the desktop need Python 3.13 (`WM_EMBEDDING_PYTHON`
can select its executable); build each installer on its native target OS.
The build creates an isolated environment from
`native/embeddings/requirements.txt`.

The control plane owns the background indexing worker: it selects changed
searchable WM documents, reuses their safe stored search projections, prepares
bounded passages, calls the host inference service, and accepts
vectors only while the document content version remains current.
Pending documents are processed least-recently-updated first, with resource
version breaking same-second ties in save order. An edit moves a document
behind older pending changes; stale in-flight results are rejected, and
current indexed versions are not selected again.
While work remains, the worker yields to the event loop between items without
the previous fixed 250 ms pause. Empty queues and errors retain the five-second
poll/retry delay.
Automatic work selection does not recount store-wide progress after each
document. Progress is calculated on demand for status/dashboard reads and by
the existing ten-second observability sampler when enabled; work scheduling
uses the selector's result, not a cached progress count. Explicit
`wm-embeddings-next` calls retain their exact progress summary. Pending-work
selection and search-readiness checks remain current database queries.
Existing
Topic text/hash representation is preserved, so valid Topic vectors are reused
while other kinds join the index. Enabling indexing
persists settings in that instance, independently of the desktop's selected
environment. Each explicitly enabled local environment continues indexing after
the desktop quits and resumes after its container restarts.

WM installs a per-user host inference service on enablement: a macOS LaunchAgent
or Windows sign-in Scheduled Task. It starts at sign-in, survives desktop exit,
and runs the bundled helper over private standard input/output. No separate
Python or model-server installation is required. Indexing needs an awake
computer, a signed-in user, a running local container runtime and control plane; it does not run
before sign-in. A service restored by WM uses the current installed application
version. Updates retain model files and indexing settings.

The inference service binds **127.0.0.1:7716** and requires a random bearer
credential for every request, including status. Docker Desktop containers
connect using `host.docker.internal:7716`; the credential is stored in the local
profile and the instance's private configuration, never returned in diagnostics
or queue inspection. Only fixed-model, bounded embedding requests are accepted;
no arbitrary model paths or executable commands are exposed. Service logs live
under the profile's `embeddings` directory. Remote environments cannot be enabled
against this local bundled service.

On Windows with Podman/WSL, WM additionally discovers private IPv4 addresses on
Windows `vEthernet (WSL...)` interfaces and binds authenticated listeners there,
after validating that the selected Podman connection belongs to a WSL machine.
It does not open a wildcard or LAN-adapter listener, change VM networking mode,
or reset the machine. Enable/Resume/Retry configure that private endpoint and
probe candidate `/status` endpoints from the container before changing indexing
settings. The existing host bridge remains a candidate for configurations where
it already works, including WSL configurations without a private virtual adapter;
discovery/binding errors remain available in native diagnostics.
No available WSL interface, a refused connection, or a firewall block produces
an explicit error; it is not reported as a model/NPU initialization failure.
Windows firewall policy still applies; restricted hosts may require a scoped
exception for the installed application on the WSL virtual interface.
Both desktop and backend must be updated to accept private WSL endpoints.

WSL listener enablement is retained in the native service's `network-settings.json`.
The background service checks interface changes every ten seconds and keeps
loopback access and a single shared model runtime. If an enabled, unpaused
instance has a failed connection and its WSL address changed, starting WM or
opening the Embeddings dashboard refreshes its stored route automatically. Pause/Disable
and environment changes cancel stale route repair. Automatic repair uses an
opt-in configuration fingerprint and a server-side conditional host-only update;
another client's Pause/Disable or configuration change cancels it before saving,
including while endpoint discovery or probing is pending. Legacy dashboards
omit the fingerprint. Startup restoration waits for
data-tier launch and environment selection. A failed automatic repair retains the
fetched dashboard state and displays its error, keeping Pause/Retry and the
Features disable switch available. With the desktop closed,
an instance whose stored WSL address changes remains visibly failed until that
refresh or an explicit Retry; its existing vectors are retained. Host diagnostics
show currently bound WSL endpoints and listener/discovery errors.

The Windows uninstaller removes the background task. Before manually deleting
the Mac app, stop its service with
`launchctl bootout gui/$(id -u)/com.workingmemory.embeddings` and remove
`~/Library/LaunchAgents/com.workingmemory.embeddings.plist`. Cached models and
instance indexing settings are retained; an unavailable service is reported
in diagnostics rather than treated as successful indexing.

Only the control plane owns the SQLite embedding tables.
Metadata-only edits reuse vectors; changed content is
reindexed, incompatible model versions are excluded, and deleted topics remove
their derived vectors. Related lookup uses cached topic summaries, exact cosine
similarity and best-passage evidence, without running a chat model. V1 scans
topic summaries rather than maintaining an approximate-nearest-neighbor graph.

Windows packages OpenVINO and its Intel NPU plugin. Intel Core Ultra 7 165H /
Intel AI Boost is the required hardware acceptance target, with Windows 11 and
a compatible Intel NPU driver. The helper compiles the fixed-shape model for
`NPU`, caches it, and reports OpenVINO's execution devices. Missing drivers or
failed NPU compilation produce a visible warning and CPU recovery. A successful
CPU run does **not** establish NPU support. Mac packages ONNX Runtime; it reports
providers observed in a warm-up profile. Core ML permits GPU execution but that
provider label is not proof every operator executed on the GPU; CPU and mixed
execution are explicit.

The dashboard shows installation/download progress, backend, topic coverage,
last indexing success, last topic inference time, helper RSS and passage-vector
disk bytes (not total database size). Pause/disable stop that instance's indexing
but retain cached weights and stored vectors. The host serializes inference
across enabled instances. Once loaded, the helper stays warm until the host
service stops by default, avoiding repeated cold starts while holding roughly
1.1 GiB of memory. **Diagnostics > Embeddings > Keep model loaded** can instead
unload it after 1, 10, 30 or 60 idle minutes. The host-wide setting is saved
atomically in the service's `model-settings.json`, survives restarts/updates,
and applies to all local environments. It neither enables Embeddings nor starts
indexing. A new service installation uses the always-warm default; the first
use after a service restart still pays model initialization.
Connectivity failures are visible and retried automatically; invalid inference
responses halt until Retry or Resume. Retry also repairs/restarts the host service.
**Diagnostics > Embeddings > Service troubleshooting and error log** checks the
native host directly, independently of the container. It shows its connection
state, backend, installed/service versions and the actual service log location
for this desktop profile. The latest 100 log lines (up to 32 KiB) are displayed
in the app, with credentials redacted; document passages are not logged.
Installation and early startup failures are recorded even before the service
can listen. Indexing preserves the host's error detail instead of only reporting
HTTP 500. A running host with a container connection error points to container
connectivity; an unreachable host points to the sign-in service. On Windows,
check the **Working Memory Embeddings** Scheduled Task, install the current build
for missing helper/DLL errors, or update the Intel NPU driver for NPU errors.
“Not loaded” by itself is normal before first inference or after model unloading;
an `error` status is not. Retry resumes indexing for the selected environment.
Container and local host diagnostics poll independently while the dashboard is
visible, every two seconds, so a stalled container cannot block local evidence.
V1 indexes the first
32,000 body characters in overlapping passages; the dashboard and affected
topics identify that limit. The model has a 256-token passage input limit.

Validate the real packaged-helper-to-MCP path with:

```bash
WM_TEST_EMBEDDINGS=1 npm test --prefix desktop-ui -- tests/embeddingRuntime.integration.test.ts --reporter=verbose --silent=false
```

On macOS, validate the installed sign-in service with a real disposable Docker
container (it disconnects its desktop client before indexing and removes only
its synthetic container/data afterward):

```bash
WM_TEST_BACKGROUND_EMBEDDINGS=1 npm test --prefix desktop-ui -- tests/embeddingBackground.integration.test.ts --reporter=verbose --silent=false
```

This installs/restores the actual per-user host service and retains its verified
model cache. It never enables indexing in an existing WM environment.

On the target Windows PC, additionally set `WM_REQUIRE_INTEL_NPU=1`; this fails
unless the helper actually reports NPU execution. Unit/browser tests use isolated
fixtures and do not download weights. The opt-in integration test downloads only
public model artifacts and uses synthetic topic content.

## VS Code MCP integration

Configure VS Code directly, without an extension, by adding the external
control plane to the workspace's `.vscode/mcp.json`:

```json
{
  "servers": {
    "working-memory": {
      "type": "http",
      "url": "http://127.0.0.1:7717/mcp"
    }
  }
}
```

Start the Docker control plane before opening an agent session. Working Memory
resource links use the native `working-memory://` desktop protocol. The local
HTTP link bridge remains available for Agent Window surfaces that block custom
URL schemes.

To install a build instead of debugging, use the prebuilt GitHub Release
one-liner above.

## Agent Messages

Agent Messages replace alerts as regular `AgentMessage` documents. Use the
`ws-agent-message-create/read/update/delete` tools or the validated generic
`wm-document-*` API; `wm-list-kinds` exposes the authored schema.

Every new message requires `agent_id`, identifying its registered caller:

1. Look up your exact caller name with `ws-agent-read { "name": "Review Agent" }`.
2. If absent, register with `ws-agent-create { "name": "Review Agent" }`.
3. Remember the returned `metadata.id` and reuse it as `agent_id` on each message.

Registered callers are ordinary `Agent` documents with a unique,
case-insensitive name and optional description. Use `ws-agent-update` with
`expectedResourceVersion` to rename/update a registration, or `ws-agent-delete`
to delete an unreferenced registration (`restore: true` restores it). Message
sender IDs cannot be reassigned; the server snapshots `agent_name` at send time,
so renaming a registration never rewrites historical attribution. Referenced
registrations cannot be deleted, even if their messages are soft-deleted.
Registration is attribution only, not authentication or execution authority.

- **request**: a specific human action or decision is needed.
- **approval**: a request to review a decision, not an authorization grant.
- **error**: an important failure; require attention only when a human can
  take a specific next step.
- **completion**: completed work with a PR to review/merge, without an
  attention notification.
- **reminder**: a one-time scheduled human action, with a required `due_at`
  deadline in Unix seconds and a specific `recommended_action`.

Keep a meaningful title and the authored Markdown in `description`, link
detailed journal/PR provenance, and specify topic/object relations. Do not post
dispatch/running chatter, duplicate summaries, or long operational reports.
`attention` defaults to false; use it only for a specific human decision/action.
For example, after substituting your registered agent ID and an existing topic ID:

```json
{
  "agent_id": "<registered-agent-uuid>",
  "title": "Choose the migration window",
  "description": "The upgrade is ready. Which maintenance window should we use?",
  "category": "request",
  "attention": true,
  "recommended_action": "Choose Friday evening or Saturday morning.",
  "topics": ["existing-topic-id"]
}
```

A completion instead uses `category: "completion", attention: false`, with
the review/merge PR linked in `description`. An approval request uses
`category: "approval"` and describes the decision, not an executable payload.

Lifecycle is open or closed (`resolved` internally), with explicit reopening.
Closed entries remain history rather than being deleted.
Closing or message content never approves or executes a
tool; existing trusted confirmation controls remain authoritative. Messages do
not change topic/workstream lifecycle, and topic closure always requires the
user's explicit approval for that particular change.
An approval decision recorded on a message is authored communication, not proof
of a trusted identity, a host-task grant, or permission to execute a command.
For approval messages only, `decision` records `outcome` (`approved` or
`rejected`), `decided_by`, and optional `reason`. The store records `decided_at`
in Unix seconds; omit it when authoring a new decision. Recording a decision
does not resolve the message or execute anything.

The scoped Recent messages and global Log combine messages with conversation
runs, without representing messages as chat runs or tool results. Native
in-app links use `working-memory://open/agent-message/<id>`. Historical
`working-memory://open/alert/<id>` links resolve the same canonical record.
For the separate Agent Window only, retain the existing HTTP
`http://127.0.0.1:7718/open/alert/<id>` alias; the bridge's allowlist is unchanged.

### Reminders

Create a reminder with the same registered agent and topic/workstream links as
other messages:

```json
{
  "agent_id": "<registered-agent-uuid>",
  "title": "Review the rollout",
  "description": "Check the rollout results and decide the next step.",
  "category": "reminder",
  "due_at": 1793507400,
  "recommended_action": "Review the rollout results.",
  "topics": ["existing-topic-id"]
}
```

Replace `due_at` with the intended deadline (`Math.floor(Date.now() / 1000) + 1800`
means 30 minutes from now). The deadline is persisted, not tied to an agent
session or desktop timer. The control plane checks every second and catches up
on startup; a stopped backend cannot notify until it resumes. The sweep searches
a partial deadline index containing only live, open reminders that have not yet
raised attention, rather than scanning retained message history. The index is
added idempotently when opening new or existing stores. No separate Alert
is created. Attention is server-owned: scheduled reminders have no attention;
due open reminders require attention. Red overdue styling is display urgency,
not a change to the reminder's informational severity.

All AgentMessages (reminders, info/completion notices, requests, approvals, and
errors) share compact, horizontally scrolling cards in their linked
topic/workstream. They are not duplicated in those documents' Recent messages,
which retain conversation history and trusted tool confirmations. The global
Log retains all message history, with open reminders above other messages.
Open standard cards need only Close, plus an overflow menu when ancillary actions
exist. Placement cards use Accept, Close and overflow. There is no acknowledgement
step or separate expand icon. Approval decisions still require a recorder name,
remain available in overflow, and never authorize execution.
Workstream cards (including a selected Backlog Workstream) show the first linked
Topic's type icon and title, with **+N more** for other unique linked Topics in authored order.
The Topic link or overflow Open Topic action opens that first Topic and
reveals the specific alert there, reusing an existing tab without moving it.
New destinations open as permanent tabs immediately to the right of the selected
tab, preserving the Workstream and any unrelated preview tab.
Clicking a card or its keyboard-accessible title expands/collapses inline details
on Topic and Workstream strips. Links and actions retain their own behavior and
are not intercepted by disclosure.
Messages without Topic associations are
marked **Workstream-wide** and open their own Agent Message page. An unavailable
first Topic is explicitly marked **Topic unavailable**; opening the card falls
back to its Agent Message, not another linked Topic.
The stable Embla carousel handles horizontal drag, swipe, wheel and resize with
fixed 240px compact card layouts, capped by the available width. A standard inner-card
scale effect follows actual native scroll progress relative to the native snaps:
the focal card is full scale and neighbors range down to 94%. There is no independent
focus animation, physical width growth, sibling displacement or trailing growth reserve.
Scale is applied directly after native scroll rendering, not to the moving track and
not to the selected destination announced ahead of it. Equal contained end snaps can
share full scale; when all cards fit at the only snap, they all remain full scale.
Reduced motion disables scale emphasis. There is no looping or autoplay.
Vertical wheel gestures still scroll the page.
Vigorous horizontal wheel/trackpad flicks can cross multiple snaps before native
coasting settles; they are not capped to a single viewport of input movement.
Focus the carousel to use Left/Right or Home/End; links, forms and text selection
retain their normal behavior, and dragging does not activate a card or its actions.
With inline details open, horizontal mouse-wheel/trackpad input, mouse dragging,
or viewport navigation keys first shrink the card, then continue navigation.
Cards moving left shrink from the right with the left edge held; cards moving
right shrink from the left with the right edge held, until normal carousel bounds
take over. The strip keeps that edge for continued navigation rather than
recentering at handoff. Horizontal intent closes details even at the first or
last snap; native bounds can constrain the requested fixed edge from the first
frame. Navigation then moves only as space permits. If every compact card fits,
they remain visible without adding empty scroll space or inventing movement.
Input received while opening or shrinking can be consumed by that transition,
so a flick begun with details open or opening may travel fewer cards afterward. Remaining
genuine wheel packets and held mouse movement continue through native input;
there is no momentum-history replay. A mouse drag released before readiness, or
without further movement after readiness, requests a native step if space permits.
Vertical reading, controls, links and text selection do not trigger this collapse.
Touchscreen swipes retain their existing native behavior and do not yet
automatically collapse inline details.
While a disclosure changes width, Accept, Close and the action menu are briefly
disabled and any open action menu closes. They restore when resizing completes.
This is a temporary interaction policy, not a fix for the underlying hit-testing
uncertainty. The title and carousel navigation remain active; non-title
background clicks are ignored during this interval to prevent blocked action
clicks from reopening details.
Presses begun while actions are unavailable do not activate them when released
after resizing finishes.
Collapsed cards share the tallest natural layout height; painted width and height
shrink together with the modest scale and never exceed that layout. The native
layout gap is 10px; painted gaps naturally range from 10px to 24.4px rather than
repacking the strip. Each has a bounded content preview and a small timestamp-only footnote
at the bottom right; the agent name and separator are absent from compact markup.
Expanded and full nonembedded cards retain the wrapping agent/time byline.
Action icons stay beside the title.
Compact placement cards use the short **Placement** caption and tighter vertical
spacing to retain the original compact height budget. Their full message title
remains in the tooltip, accessible name and expanded view.
Clicking a card's title or noninteractive content expands that same
card to the available slider width, showing the full title, Markdown body, and
recommended action without a second detail box;
the same title/card interaction collapses it again. Lifecycle actions remain in
the upper-right toolbar/overflow; there is no expand or bottom minimize icon.
Only one card expands at a time, unscaled and filling the available carousel width;
neighboring cards stay compact. Expansion and collapse animate unless reduced motion is enabled.
**Close card** resolves the shared AgentMessage and hides it from active strips;
it never closes a Topic or deletes history. Message history retains **Reopen**.
Regular cards retain reminder/decision actions through overflow, while placement
cards use typed Accept/Refresh/Bug Report actions. Captured source/parent/workstream
versions and backend relationship guards remain authoritative. Refreshing never auto-applies
different advice. No card dismissal state is stored in desktop local storage.
Reading or minimizing a card does not resolve it. Metadata, where present, is a
smaller readable bottom-right footnote in normal flow; agent and time wrap without
overlapping the preview or expanded body. Other collapsed cards keep their existing
metadata omission. Regular cards show a short safe authored-text preview; placement
cards show Parent/Workstream. Stored Markdown is never rewritten by preview extraction.
The requester remains gray beside friendly deadlines such as "Due in 8 minutes" or
"Due 3 minutes ago"; other open messages show just their relative age, such as
"2 minutes ago", without a "Received" prefix.
Closed messages show "Closed" in that position across message categories.
The exact timestamp remains in the tooltip. Scheduled
reminders have a gray left border; overdue reminders have a red left border.
Closing stops attention and retains completed history.
Reopening an already-due reminder immediately restores attention. None of these
actions changes topic/workstream status.

**Snooze** opens a dialog with **10 minutes**, **1 hour**, **Tomorrow**
(9 AM local tomorrow), **Next week** (9 AM local on the next Monday), and
**Custom**. Custom becomes a text field for phrases such as "in 45 minutes" or
"Friday at 2pm". Chrono parses these locally without AI or network requests;
the exact local date, time, and timezone are previewed before confirmation.
Invalid/past times, partially understood expressions (including unsupported
recurrence), multiple dates, and time ranges are rejected explicitly. Custom
input must contain only the one-time date/time expression, without extra prose.
Calendar shortcuts respect daylight-saving changes. Cancel or Escape dismisses
the dialog without changing the reminder.
It reschedules and reopens the same document, clears attention until due, and
preserves authored Markdown and attribution. Agents can use
`ws-agent-message-snooze {id, expectedResourceVersion, due_at}` with a future
deadline, or edit `due_at` through the canonical update tool. Snooze uses the
existing Content Update permission. Editing the deadline alone preserves
the current lifecycle; Snooze explicitly reopens a closed reminder.
Recurring reminders and OS notifications
are not part of this feature.

### Upgrade and compatibility

The named `agent-message-open-closed` resource migration runs transactionally from
`openStore`, independently of historical SQL migrations. It changes acknowledged
AgentMessages to open, including preserved deleted history, without changing IDs,
authored title/body, attribution, deletion state or authored timestamps. Every
converted resource receives a new monotonic version so surviving changefeed cursors
see it. Due open reminders regain attention; future/deleted reminders do not.
The migration is idempotent and rolls back its rows/counter/marker on failure.
Back up the environment before upgrading. No worker should run this against a live
instance as a repair. New acknowledged records are rejected, and the deprecated
`ws-agent-message-acknowledge` operation returns an explicit retirement error rather
than pretending to acknowledge or close anything. Host-task result acknowledgements
are a separate protocol and are unchanged.

The control-plane resource store runs its Agent Message conversion automatically
on opening an isolated or installed store (`resource_migrations`,
`agent-messages`; new conversion provenance and current store migration
version 4; original Alert conversion provenance remains version 3). It is versioned and transactional,
includes closed and soft-deleted Alert documents, and preserves their IDs,
Markdown, timestamps, lifecycle, and legacy provenance. It does not run against
a separate user's service as part of tests. Deprecated `ws-alert-*` and generic
`Alert` access are compatibility adapters to those same records, not a second
notification system. Legacy `alert` maps to an open attention request,
`informational` to open completion information, and `closed` to a resolved
non-attention request. Unsupported canonical categories/lifecycle combinations
return an explicit legacy-adapter error for by-ID reads; list reads return
compatible entries with `incompatibleMessageIds` and warnings instead of
coercing or silently omitting incompatible records.
Pre-existing messages, including resolved and soft-deleted history, are
attributed to the reserved **System Import** registration. Deprecated Alert
creation adapters also use this identity for compatibility; new callers must
register their own name and use canonical message tools. The registry upgrade
advances the change feed without changing authored content, timestamps, or IDs.
Recent messages and Log use the same exchange layout, with a pink caller
initials box and registered name for agent messages.
The original resource row, including legacy history and fields unknown to the
new model, remains in immutable `legacy_source` migration provenance.
Empty legacy deduplication keys are treated as absent; their original value
remains in provenance. Historical whitespace-only bodies are preserved exactly
and shown as "No message content" without saving that placeholder. This exception
applies only to migrated history and unchanged bodies on later lifecycle edits;
new messages still require nonblank content.
Malformed records or incompatible migration versions fail explicitly and roll
back conversion; reopening retries an unapplied conversion rather than
continuing a partially converted store.
`dedupe_key` identifies a live, unresolved message: identical retries reuse it,
and changed content conflicts. Resolved or deleted history is never revived by
create; a recurrence receives a new ID. Reopening an existing record is explicit
and must not collide with another unresolved message using the same key.

Keep the deprecated aliases until external agents have migrated; removal
requires an explicitly announced breaking compatibility change. Do not remove
the historical link route with the tool aliases: authored references must remain
resolvable.

### Stacked implementation and integration

The Agent Message implementation depends on
[#84](https://github.com/mkubarycz/working-memory/pull/84), head
`2535ad5982c4d8155e999a0a6e058648ba253997`, and its child PR targets
`copilot/improvement-recent-messages`. Merge #84 first, then retarget the child
to `main`; do not merge the parent into this branch or import sibling work.
The replacement supersedes #81's alert-history model: retain its history
requirements in canonical message lifecycle, not in a divergent alerts store.
Reconcile renderer overlap with #78/#79/#80, preserving App-owned
`scopePreviewExpanded`, and review migration-version overlap with #83 before
integration. Those sibling features are not included here.

## Document stage

Closing the selected tab returns to the previously viewed still-open tab, rather
than choosing a neighbouring tab by position. Closing an inactive tab does not
change selection. Viewing history is session-only and resets on restart or
environment change; restored tabs use the existing fallback until viewed.

Opening a document creates an italic **preview tab**. There is at most one:
opening another document replaces that preview in place, while existing
permanent tabs are selected without duplication. Selecting tabs, following
document navigation, scrolling, and switching Markdown viewing modes do not
make a preview permanent.

Double-click a tab header to keep it open. Authoring text, changing values,
starting a chat draft, or adding attachments also makes the affected tab
permanent before its work can be replaced. New-topic drafts and documents
returned by an authored chat request open as permanent tabs. Container-app
tabs also stay permanent because edits inside their embedded UI cannot be
observed reliably by the desktop renderer.
**Backlog**, **Settings**, and host-task views are permanent utility tabs too:
opening them does not replace a document preview. Backlog and Settings restore
locally without attempting to fetch a control-plane document.

Tab identities and order are saved per environment, but previews are
session-only: they are omitted on restart or environment switch. When the
selected tab was a preview, the leftmost saved permanent tab is selected on
restore. Previously saved tabs all restore as permanent. This does not change
content storage: document bodies are not stored in tab preferences, and
unsaved new-topic drafts and attachment/composer state are not newly persisted.

Right-click a document tab and choose **Pin tab** to keep it in the left-hand
pinned group. Its close X becomes a pin button: click the pin to unpin without
closing, then click the X to close. Pinning a preview keeps it open permanently.
The pin button or **Unpin tab** menu action returns it to the start of the ordinary
tabs; it stays permanent. Other close actions are unchanged.
Pins and their order are saved per environment alongside tab identities
within the existing 50-tab restore limit. Older saved tabs restore unpinned.

New document tabs open immediately to the right of the current tab, after the
whole pinned group when a pinned tab is selected. Existing tabs are selected
without moving, and an existing preview is still replaced in place.
Selecting a tab reveals it in the navigation
strip, including after resizing the stage or closing neighboring tabs. Empty
new-topic forms use the same available document width as populated topics;
typing does not change the form's width.

Live changes refresh only the selected document tab. Inactive open tabs keep
their cached content and are marked stale; selecting one refreshes it with a
non-blocking **Refreshing...** indicator. Unsaved or failed local edits remain
protected, including when a deferred save completes in an inactive tab.

Drag a tab header left or right within the tab bar to reorder it. The insertion
marker shows where it will land, and dropping it does not change the selected
document or promote a preview. The new permanent-tab order is remembered per
environment. Pinned tabs reorder only within the pinned group; ordinary tabs
cannot be dragged ahead of it. Pinning additional tabs appends them to that group.

Resource tabs also drag to the left-hand tree using the same topic/workstream
drop actions as rail handles, or export the same Markdown context attachment
to other apps such as VS Code. Local-only tabs still reorder within the tab bar.
Every visible occurrence of the active topic, including pinned rows, is
highlighted yellow in the working tree, including while hovered; tree handles
have no gray hover background. Selecting another kind of tab clears the highlight.

The right-hand Chat rail starts collapsed when no preference has been saved.
Its open/closed state is remembered locally across desktop restarts, alongside
the rail widths. Explicit chat actions can still open it when needed.

In topic **Live** view, labeled Markdown links display only their label, not
their destination, optional title, or reference suffix. A plain click on a
rendered link opens it without entering editing. Editing its line reveals the
original Markdown; rendering never rewrites the stored source. Bare HTTP(S)
URLs and `www.` addresses are clickable too and continue to display their URL.
URLs inside code, image destinations, and link definitions are not standalone
click targets.

GFM pipe tables render as tables in **Live**, including cell formatting and
links. Tab to a rendered link and press Enter to open it without changing or
saving the Markdown. Click other table text or move the caret into a table to
edit its original Markdown; moving outside renders it again. Wide tables scroll horizontally.
Rendering, focusing, and switching between **Live** and **Source** do not
rewrite or save the source. Fenced examples and invalid tables remain text.

Working Memory links, including existing `http://127.0.0.1:7718/open/...`
links, open directly in the current app and selected environment without a
browser round trip. External web links still open in the default browser.

Live Markdown text uses native spell checking. Right-click a misspelled word
to choose a correction or **Add to Dictionary**; ordinary cut/copy/paste actions
remain available. Windows and Linux download Chromium spelling dictionaries, so
initial dictionary setup requires network access.
Dictionary failure monitoring is cleaned up safely when desktop windows close or
restart.

Pasting rich text into **Live** or **Source** converts clipboard HTML to authored
Markdown, preserving hyperlinks (including their display text), headings, basic
emphasis, lists, and code. Plain-text/Markdown paste remains unchanged. Image-file
paste still uses attachments, stored as `wm-attachment:` references; clipboard-only
local or embedded image URLs are not stored as broken image references. Raw HTML,
scripts, and unsupported link targets are not imported as executable markup.

Rendered images retain accessible alt text without a filename caption. Use the
magnifying-glass button or right-click **Open Image in Default Viewer** to view
the full-size image in the system's image viewer. Instance images are downloaded
through the selected environment's authenticated attachment proxy. Raster images
(PNG, JPEG, GIF, WebP, or AVIF; up to 30 MB) are opened as private temporary files,
which are removed when Working Memory quits.

## Inbox, Backlog Workstreams and Backlog

The left rail shows **Queue** and **In Progress** workstreams. Its backlog button
opens a page with Settings-style **Inbox**, other Backlog Workstream, and **Backlog**
tabs. Inbox is always a Backlog Workstream, keeps its existing ID and lifecycle
status, and cannot be renamed or have that preference disabled. Its tab shows the
workstream view, without the Send to Queue/In Progress buttons. Enable or disable
**Backlog Workstream** in other workstream views. These workstreams appear only in
these navigation tabs, not in the ordinary rail or backlog sections. The setting
retains its existing persisted `pinned` field; topic focus pins are separate.

Ordinary left-rail workstream expansion and collapse are remembered across app
and renderer restarts, separately for each environment. Previously unseen
In Progress workstreams start expanded. Topic branch expansion and the Backlog
page's expansion state remain session-only.

When an existing topic gains an ordinary new workstream assignment (including
move/tab drops and approved placement suggestions), it leaves all its prior
Backlog Workstreams, including Inbox. Other ordinary memberships and parent links
are preserved, and focus pins are cleared only for memberships that are removed.
Assigning to another Backlog Workstream keeps the newly selected backlog and
removes the prior ones. Moves apply this rule to each topic gaining an
assignment. Explicit **Copy to...** and modifier-copy transfers are the narrow
exception: they preserve every existing membership and focus pin while adding
the destination to the same topic tree. This does not bulk reorganize existing topics: unrelated edits,
preference changes, and unchanged assignments leave membership alone. A workstream's
backlog lifecycle status by itself does not enable this preference.
Switching pinned tabs during autosave retains in-flight drafts and restores the
selected workstream when its save completes. Failed drafts remain editable with
an explicit save error.
The exact name **Inbox** is reserved: another workstream cannot acquire Inbox
protection by being renamed. Names such as **Inbox cleanup** remain editable.

The **Backlog** subtab shows workstreams with backlog status first,
above open topics that do not belong to any non-closed workstream. Topics in a
backlog workstream stay grouped under that workstream rather than appearing twice.
Expand a backlog workstream to browse its topic tree, including nested child
topics, or click its title to open it. **Send to Queue** and **Send to In Progress**
move the workstream directly from the backlog page. The page refreshes as
membership and status change. Expanded workstreams and topic nodes stay expanded
when switching document tabs or refreshing the backlog. Closing the Backlog tab or
switching environments clears that view's expansion state.

Backlog nodes use the same tree interactions as the left rail: right-click for
**Move to...**, **Copy to...**, or removal from the selected real workstream.
Both destination submenus include **New Workstream...**. Removal is disabled for
unassigned topics in the virtual Backlog because they have no source membership.
Membership changes refresh the selected Backlog Workstream tree and navigation.
Drag between workstreams to move a
topic tree (hold Option/Alt, Ctrl, or Command to copy), drop on topics to reparent, and drag workstreams
between Backlog, Queue, and In Progress or reorder within a section. Dragged
resources also carry the same Markdown/context-file references for editors and
other apps. Unassigned topic trees can be added to a workstream without removing
ordinary existing memberships; this requires a backend supporting source-free
`ws-topic-transfer`. Modifier-copy uses the same membership-preserving Copy
operation, including when its source is a Backlog Workstream.
Internal moves and external Markdown-file exports use the same drag gesture,
including on Windows; no extra modifier or separate handle is required.
The shared tree uses light cards and menus on the backlog page while retaining
the dark rail palette. Move buttons wrap below titles when the page is narrow.

Workstream document trees also support topic dragging and drops. Dropping on a
topic row reparents it without changing workstream membership; dropping on the
workstream surface transfers membership, moving by default or copying with a
modifier key. **Hide closed
topics** is a persisted per-workstream preference, off by default. It affects
that workstream's trees in the rail, Backlog, and workstream/pinned views without
changing membership, topic status, or message history. Open descendants of
hidden closed parents remain visible. Different workstreams can show the same
topic with different visibility preferences; standalone topic family trees have
no workstream scope and are unchanged.

## Desktop container apps

### Optional local observability

Enable **Settings > Features > Observability Container App** to pull the pinned
upstream OpenObserve 1.1.2 image (not bundled in the installer), register a Container
App, and provision a baseline HTTP/tool/queue/runtime/lease dashboard. This currently
requires a local container backend on the selected Docker/Podman provider with a
user-defined network. Each instance has its own loopback UI port and named data
volume. OpenObserve retains seven days of telemetry; upstream usage telemetry is
disabled with `ZO_TELEMETRY=false`.

Credentials are generated automatically, encrypted using native secure storage,
and never put in ContainerClaim documents or returned to the Working Memory
renderer. **Diagnostics > Open Observability**, the Features dashboard shortcut
and the reconnect notice open the same dashboard Container App tab.
If Observability is off, the shortcut opens **Settings > Features** with an
explicit enable prompt; it never enables the feature automatically. Navigation
and discovery errors are shown, not replaced with the old diagnostics charts.
Authentication remains required, including
for local callers. Clicking the OpenObserve **Container App** opens its frontend
in a normal Working Memory tab by default, directly on the baseline diagnostics
dashboard with ten-second refresh, automatic sign-in, and an isolated, sandboxed
browser session. The tab uses the pinned release's dashboard-only presentation
mode (`print=true`), which hides OpenObserve's header/sidebar and editing controls
while retaining live refresh. The embedded view invokes the dashboard's native
refresh action every ten seconds without reloading or signing in again; hidden
tabs pause polling. Working Memory owns this timer because the pinned
OpenObserve presentation mode does not start its auto-refresh timer. A failed
refresh command is reported explicitly. **Open OpenObserve in a new window** opens the full
interface in a separate automatically authenticated app-managed browser window;
credentials are not handed to the system browser. This needs no upstream code
changes or anonymous/public dashboard access. **App Info** remains available from the
tab menu. The exporter credential is persisted in the backend's private
configuration table so export survives backend restarts; protect database files
and backups as secrets. Container-engine administrators can inspect container
environment credentials. Losing native credentials does not reset existing volumes.

With the flag on, queue events, HTTP timings and runtime samples are aggregated
in bounded memory and exported to OpenObserve, never stored in diagnostic SQLite
tables. With the flag off, analytics collection and export are skipped; live health,
request correlation, queue state and queue settings remain available.
Upgrading permanently drops the five legacy HTTP/event/runtime/queue analytics
tables in a one-time transactional migration. Back up the instance before upgrading
if you need that old history. Documents, authored incident reports, attachments,
credentials, feature flags, queue settings and the clean-shutdown marker are preserved.
This is a logical table purge, not secure erasure or a database compaction.
Cumulative metrics are exported every ten seconds. HTTP errors/slow
requests and all queue lifecycle events are exported as source-labeled logs.
The exporter holds at most 20,000 pending logs and sends batches of up to 2,000;
full batches drain asynchronously without multiplying metric snapshots. Queue
payloads and caller identities are not included. Log-rate charts count
successfully acknowledged records; exporter loss has separate counters from
queue timeouts, rejections and shutdown drops. Logs remain best-effort diagnostics,
not an audit trail. Seven-day retention is not a disk-size limit; busy queue
lifecycle logging can consume substantial storage.
Long-poll/stream HTTP requests are labeled separately from ordinary transactions.
Export failures and dropped data are visible in Diagnostics; the backend never
waits for the collector on a request path. Document content, bodies, query strings
and authorization tokens are not exported. Queue settings, admission safeguards,
incident recovery, business documents and audit records keep their existing behavior.

The OpenObserve **Working Memory diagnostics > Flows and Automation** tab plots
`wm_flow_runtime_leases` (actual tracked temporary WM-access entries for Flow jobs
and Runner tests) and `wm_flow_runtime_lease_limit` (the authoritative backend
maximum, 256). Both gauges are sampled through the existing runtime pipeline every
ten seconds while Observability is enabled, and exported only once its normal
authenticated connection is configured.
The real-count chart retains each backend boot's `instance` label, never sums
limits across instances, and does not backfill data before export began.
These are not Stage/Connection concurrency or all WM/MCP connections.
There is no duplicate lease chart in Settings > Diagnostics.

Opening the managed Observability Container App, or enabling it, reconciles only
this missing tab/panel into an existing v8 managed baseline. Existing tabs, panels,
layouts, variables, descriptions and owner metadata are retained; customized
panels already carrying the managed ID are not overwritten. The native
`ObservabilityContainer.setupBaseline` helper reads the selected dashboard and
uses `PUT /api/default/dashboards/<id>?folder=<folder>&hash=<current-hash>`
with its unwrapped v8 definition. Before any update it saves the original response,
origin, dashboard ID and folder in a unique mode-0600 JSON backup under the desktop
profile's `observability-dashboard-backups` directory. Backups are retained,
including when an update conflicts or fails. Missing backup storage, unsupported
versions/metadata, ambiguous or unmarked custom dashboards, and concurrent edits
are explicit errors, not reasons to replace a dashboard. Reopening is idempotent
and does not toggle export or reset stored metrics.

The managed dashboard has **Processing queue** (first and default), **HTTP**,
**Runtime**, **Embeddings**, and **Flows and Automation** tabs. Each chart/table header in Working Memory
has a compact **i** button: hover for a tooltip or select it for a brief definition
and collection method. Keyboard activation and Escape dismissal are supported.
Help uses the saved panel description, displayed as text, and does not change
queries or stored dashboard content. It is added only to the embedded native
surface because the pinned dashboard-only mode hides upstream description icons.
**Legends** retains its native series/color list. Source-filtered **Queue logs**,
**HTTP logs**, and **Embeddings logs** remain in the Working Memory toolbar,
alongside chart/row drilldowns; there are no separate metric-guide panels.
**Total requests over time** uses stacked columns, with a separate color and
legend entry per tool. It retains rolling one-minute counter increases in
requests/min, rather than counting lifecycle log records.
Queue drops are split by reason (`timeouts`, `rejections`, `shutdown`), including
zero-valued series when no drops occur. Dynamic legends use OpenObserve's
single-brace label syntax, such as `{reason}`.
Adjacent charts keep counts/rates and durations in their real units rather than
normalizing unrelated units onto one scale. HTTP includes transactions, errors,
average/interval-maximum duration and logs/second. Queue charts include peak
depth, wait/runtime, throughput, drops, incoming requests by tool and total wait.
One-minute rates require multiple samples after enabling/restarting. HTTP maximum
duration is an interval peak, not a lifetime high-water mark.

The **Runtime** tab also carries every series from the previous runtime-history
graph: average heap/RSS/external memory in MiB, average CPU percent (100% is one
logical core), maximum event-loop delay, Garbage Collection count and duration
per minute, and average waiting/running tools. Garbage Collection is observed, never forced;
cumulative GC counters preserve sampling intervals between exports and prevent
repeated exports from counting the same collections again. New external-memory
and GC-counter series begin with the updated backend; existing OpenObserve
history for the other metrics is retained.

The **Embeddings** tab adds document coverage/backlog, limited coverage,
indexing/search completion and failure rates, operation/stage durations, shared
host model RSS, vector disk size, model-download bytes, phase/availability,
last-indexing age and diagnostic-log rate. Its ten-second backend sampler
reuses the existing embedding snapshot and stays active while indexing is
paused or halted and while the desktop is closed. It does not force inference,
enable Embeddings, resume indexing or change model retention. Host status calls
remain bounded by a two-second timeout. Observability off skips this sampler's
queries and host polling.

Embedding logs contain operation outcomes and phase transitions, not queries,
document passages, vectors, host endpoints, credentials or raw shared host logs.
**Embeddings logs** and graph drilldowns open source-filtered searches. Stage
timings overlap (host duration includes inference/startup); do not add them.
Missing model-memory measurements are omitted rather than reported as zero.
The host inference process is shared: do not sum its RSS across environments.
Pause/Retry, retention and the shared host's local troubleshooting log remain in
Working Memory. Embeddings history starts with this update; no old host log or
document content is backfilled.

**HTTP logs** and **Queue logs** open authenticated, source-filtered searches
for the last fifteen minutes. Chart drilldowns use the dashboard's selected
range. Top-50 wait/runtime tables use finished requests in that range; clicking
a row and choosing **Request logs** filters by request ID and backend boot ID.
In-flight requests remain in Working Memory's live queue controls. Same-origin
log-search popups retain the isolated session and sandbox; other popups are
blocked. Existing SQLite history is not backfilled.

Turning the flag off stops export first, then stops the owned container without
deleting its volume; analytics collection stops and local history buffers are cleared.
Disabled diagnostic APIs return empty history arrays and omit optional queue analytics,
while live health and queue controls remain available. Re-enabling reuses its
credentials and data. A failed stop is reported even though export is already off.
Re-enabling starts a fresh observation interval: HTTP requests and tool calls
admitted while off, or still in flight when collection was disabled, do not add
completion timings to the new interval. Interval latency peaks are reset;
previously observed cumulative counters are preserved.

The installer also ships [`deploy/observability/compose.yaml`](deploy/observability/compose.yaml)
under its data-tier resources for independent deployment. Create a private
`credentials.env` beside it containing `ZO_ROOT_USER_EMAIL` and
`ZO_ROOT_USER_PASSWORD`, then use `docker compose up -d`. Do not commit that file.
Packaging copies only the public Compose template, never local credentials.
Independent deployment does not automatically connect a Working Memory instance.
OpenObserve is a separate AGPL-3.0 service; image/source/license details are at
[the upstream project](https://github.com/openobserve/openobserve/tree/v1.1.2).

The desktop **Container Apps** right-rail tab lists live ContainerClaims with a
Docker `runtime` in the selected environment. Claims are the persisted app
catalog, not a compiled-in allowlist: adding an app requires no Working Memory
source changes, rebuild, or installation. Selecting an app registered with
`desktop.embeddable: true` opens its UI
as a full-stage document tab. The tab health light and gear menu expose launch,
reload, external-open, stop, refresh, and App Info actions. Non-embeddable apps
open directly to App Info.

Container Apps and managed instances share Docker CLI discovery, including Docker
Desktop's installation directories when the app is launched without a shell PATH.
Docker child processes also receive the paths needed for credential helpers and
Compose. A missing CLI is reported separately from an unavailable Docker engine.

Send Feedback imports every copy as **User Story** in the receiving environment.
It does not look up or require the original topic's type, and never retypes the
source topic. The receiver resolves its own User Story TopicType UUID; a missing
or ambiguous User Story definition is reported before image upload or topic creation.

On local macOS builds, the desktop installer signals the running installed
copy to relaunch after the newly signed bundle is in place. Set
`WM_DESKTOP_SKIP_REFRESH=1` only when a build must update the application
without refreshing it.

Register an app with `ws-containerclaim-create` (or a generic `ContainerClaim`
document), providing a `title`, `repository`, and complete
Docker `runtime` (`buildContext`, `dockerfile`, image/container names, ports,
health/entry paths, and optional named volumes). Add `mcp` and `application`
metadata for chat tools and live contracts. Optional `desktop` metadata accepts
a codicon `icon` name and `embeddable` boolean; new apps default to a generic
icon and App Info rather than embedding. There are no app-name-specific
presentation defaults: icons and embedding preferences belong in each claim's
`desktop` configuration, including for previously bundled app registrations.

For prebuilt images use `imageSource: "registry"` and omit `buildContext` and
`dockerfile`. Missing images are pulled; cached images can be restarted offline
(pin a digest for immutable deployments). Optional `environment` is public
configuration, not a secret store. `network`, `restartPolicy: "unless-stopped"`,
`memoryMb` and `cpus` configure container connectivity and resource limits.

For example, Sunset Chess 1.4 can be registered with its dedicated source
worktree, image `sunset-chess:1.4`, container
`working-memory-sunset-chess-1-4`, host port 4176/container port 4175, and
named volume `working-memory-sunset-chess-1-4-data` mounted at `/data`.
It can advertise application identity `sunset-chess` independently of its
registration's generated object ID. Neither the original app nor its volume needs to change.

The catalog loads at startup and on environment switches, then refreshes when a
ContainerClaim changes. The desktop listens to a commit-driven, metadata-only
`GET /changes` long poll on the selected control plane; an idle connection does
not reload documents or the catalog. External MCP writes refresh the Active
rail and selected document, deferring inactive tabs and coalescing bursts of changes. Pending, saving, or failed
local edits are preserved rather than overwritten. Reconnecting beyond the
bounded replay window triggers a full refresh.

Document-writing batches use the synchronous `Store.transaction()` boundary.
Connection imports and Flow transactions publish changes in resource-version
order only after the outermost commit. A rolled-back savepoint discards its
notifications without losing successful writes in the enclosing transaction.
Do not wrap Store document writes in raw SQLite transactions.

Live updates require the 1.1.1 control-plane image as well as the desktop update.
Upgrade an existing data-tier instance through **Settings > System > Backend** to use
the new endpoint. Selecting an older backend shows an explicit upgrade warning;
it does not silently fall back to continuous document polling. Changing
environments cancels the previous watch and ignores stale notifications.
Document created/updated timestamps are stored as Unix seconds and displayed
in the user's local date and time.

Topic relationships, workstream trees, and the Active rail request
`ws-topic-read` with `metadataOnly: true`: SQLite removes the authored body before
JavaScript materialization, and responses omit `body`. Normal topic reads and
stored Markdown are unchanged. Metadata-only reads cannot include a text query.
The MCP initialization capability `working-memory/topic-metadata` (version 1)
advertises support; older backends retain full-read compatibility until upgraded.
Updates through `ws-containerclaim-update` change the same persisted definition;
deleting a claim removes it from the catalog without stopping or deleting its
container or data. A claim without a Docker runtime is intent-only and is not
listed. Registration itself never launches a container.

Each action is routed by claim object ID through one generic orchestration path.
The launcher reads the authored claim without replacing its runtime, endpoints,
or source revision with compiled defaults, builds its Dockerfile, and
reconciles only the exactly labeled managed container. The browser opens an app
only after an HTTP readiness check succeeds. Docker must already be installed
and running; the launcher uses only a validated local Unix socket or Windows
named pipe (`npipe:////./pipe/...`). Remote TCP, SSH, and named-pipe hosts are
not permitted. The launcher reports missing CLI, daemon, timeout, build, ownership-conflict,
startup, and readiness failures without removing unrelated containers.
`WORKING_MEMORY_DOCKER_CONTEXT` (or `DOCKER_CONTEXT`) overrides the CLI's active
context; an unavailable or remote target never falls back to another context. Configure local source paths
in the claim's repository and runtime; no app-specific environment variable is
required. `sourceRevision` records intent; the launcher does not check out or
switch the repository's branch.

ContainerClaims may include a validated Docker `volumes` list and an optional
app-scoped MCP descriptor (`{ transport: "streamable-http", url }`). Sunset
Chess mounts `working-memory-sunset-chess-data` and publishes
<http://localhost:4175/mcp>. The desktop MCP client is separate from
the selected Working Memory control-plane environment, permits only localhost
HTTP endpoints, connects only after app health succeeds, and disconnects on
app stop, environment switch, and window shutdown.

A claim can also advertise an `application` contract descriptor with:

- stable application `id` and `contractVersion`
- the MCP `discovery.toolName` that returns the live Zod-derived contract
- declared `capabilities` and `dataOwnership: "application"`
- optional `healthUrl`, `httpUrl`, and `uiUrl`

Container App detail connects through the same loopback-only MCP client, invokes
that discovery tool, verifies the application identity, and displays the live
common-envelope resource schemas, relationships, and business rules. Working
Memory stores only registration metadata; application domain data remains in
the app-owned database.

Sunset Chess registers contract version `1.0` with MCP discovery tool
`contract-discover`, app-owned data, and only the bootstrap
`contract-discovery` capability. Resource-specific capabilities are derived
from the live contract rather than duplicated in registry metadata. Its local
endpoints are:

- health: <http://127.0.0.1:4175/health>
- MCP: <http://127.0.0.1:4175/mcp>
- HTTP API base: <http://127.0.0.1:4175/api>
- preferred HTTP contract: <http://127.0.0.1:4175/.well-known/sunset-chess-contract>
- compatibility contract alias: <http://127.0.0.1:4175/api/contract>
- optional UI: <http://127.0.0.1:4175/>

The registry contains only identifiers, capabilities, and endpoints. Resource
schemas, constraints, lifecycles, effects, errors, and events are fetched live
from Sunset Chess rather than copied into Working Memory.

In Desktop chat, use the canonical `@container-app-id` form to include only
that app's advertised MCP tools in a model request. For example,
`@sunset-chess show me current games` and
`@Sunset-Chess add Elliot as a new player` resolve case-insensitively. The model
chooses the MCP tool and arguments from its description and schema. An app must
already have a current ContainerClaim that advertises MCP and its managed
container must be running and healthy; chat never starts it automatically.

The selected document's scoped conversation is also shown immediately above
the composer. Sending a command automatically expands this inline surface to
show all available exchanges for that document or Container App, including runs
that reference it from another scope. Collapsing it shows the latest five rows:
each row shows a one-line response preview with its status.
Use **Expand for all messages and details** to view the full scoped conversation.
History is paged independently of the global Log; loading older scoped messages
does not advance the Log's **Load older** cursor. With no document selected, use
the Log for global conversations.

Chat requests and write confirmations are scoped to their originating
conversation. You can switch to another topic and submit a query while the
first is still running; a background completion does not select its document.
If saving a final journal status fails, chat keeps the known local result and
journal identity, displays the persistence error, and does not let stale global
or scoped history turn it back into a running request. **Retry saving status**
only retries the terminal save, not the model or any tool. A lost write response
is reconciled by reading the journal before retrying its compare-and-swap.

After the originating process exits, no local timer can finish its run.
**Mark interrupted...** in either history surface provides explicit recovery
for untracked running or confirmation-waiting journals, including legacy records
without an owner. A native confirmation requires you to verify execution has
stopped on the originating desktop and every other desktop. Local absence and
age alone are never evidence of abandonment; this action cannot stop execution
elsewhere. Tracked local executions are refused, and ownership, environment,
status and version are rechecked after confirmation before any recovery write.
Cancellation changes nothing. Recovery preserves journal events and completed
effects, cancels an outstanding confirmation without executing it, and marks the
journal interrupted without replaying the old request. Because effects may have
occurred or be uncertain, recovered runs conservatively disable **Retry**; this
is a replay-safety flag, not a claim that recovery performed a document mutation.
Review the evidence before making a new request. Pending local terminal results
are held only for the current desktop process/environment, not a new disk queue.
For lookup-and-update requests, the assistant uses case numbers or titles from
the current topic to find matching Working Memory topics, verifies the matches,
and saves links without replacing unrelated content. Literal topic queries work
with Search disabled; enabling Search also exposes indexed and structured
document discovery. Successful writes invalidate cached reads so a verification
read sees the newly saved content.
The Log is a live chronological timeline, with a timestamped command dot and
nested tool activity, confirmation, and response for each query.
The Log and Recent messages share the same message component and timeline
styling. Expanded exchanges use boxed human initials and a boxed WM label beside
the message text, with tool calls between the two rows and no separate dark
background for the human message.
Linked context sits above the initials rows, using the same topic-type icon as
the matching open tab when available. Tool-call summaries align with that context
row and use a matching pink tool icon.
Click the pink-dot/date/status header (or focus it and press Enter/Space)
to collapse a message to a one-line preview and status; click the preview to
expand it again. Recent messages hides the redundant scope link and adds
**Show in Log**. Attention requests appear once in chronological order, marked
**Needs your attention**, rather than in a duplicate pinned section.
Recent messages is collapsed to exactly the latest row. Expand it to view the
full scoped history, including older attention requests and pending confirmations.
Both surfaces summarize tool activity as a count (for example, **5 tool calls**).
Click the summary, or focus it and press Enter/Space, to reveal tools and outcomes;
individual tools still open the full inspector. Failed, cancelled, and pending
counts remain visible in the summary, and confirmations stay outside it.

New completed responses add gray unread-count badges to associated topic and
workstream surfaces and a red dot to open document tabs. A response is marked
read after it is visible in a focused window for three continuous seconds;
merely switching tabs does not clear it. Unread state is retained separately
for each selected data environment, and loading old history does not mark
every historical response unread.

### Bug Report and Feedback delivery

Chat, Search, feature/backend errors and placement suggestions share **Bug Report**:
enter what went wrong, then select **Send bug report**. The shared dialog gathers
bounded, redacted evidence and submits to the single configured/discovered
destination without a mandatory second preview-and-send screen. Multiple LAN
receivers still require a choice; **Preview report** keeps the optional review
and explicit Send workflow. The direct dialog also shows the trusted-LAN warning:
discovered receivers and senders are not authenticated. Failed delivery retains
the captured report, request identity and prepared receiver for retry instead of
recapturing or rediscovering it. If delivery succeeded but the local tracking note
failed, retry saves the cached receipt without resending, even if the receiver
has gone offline. SAS redaction covers literal query delimiters and named,
decimal, or hexadecimal HTML/XML ampersand entities. Collected
evidence remains inspectable in the dialog; do not include private information in
the description. Reporting never retries or changes the original operation.

The bottom status bar's **Report Bug** link is available throughout the desktop,
including sign-in and when no topic, chat or backend is selected. Opening it
captures bounded session diagnostics (desktop/build/platform, connection and AI
health, current screen, feature/error state and active-work counts), then prompts
for the bug details. Where available, it also snapshots the currently displayed
Search/placement/feature/backend operation, or the selected tool/latest message
in the visible chat. It never collects document drafts, unrelated conversations,
files, attachment bytes or general logs. The snapshot is session-only and requires
no live backend query or local topic creation. Capture/settings errors block sending
and offer retry; canceling leaves unsaved work untouched. The compact dialog has
the bug-details input and the placement popup's shared layout and pink header icons:
**Copy to clipboard**, **Send bug report**, then the top-right **X**. There is no
bottom Cancel button, report-data preview or explanatory paragraphs; a one-line
delivery destination/trust notice remains. Close and Escape wait for pending copy/send
operations to finish. Copying uses the redacted report without transmitting
it and remains available if delivery settings cannot load. Sending preserves cached
delivery/receipt retry. Changing screens or environments after capture does not change its source.
The obsolete topic-header **Send Feedback** action has been removed.

Every chat message has **Bug Report**, including messages still running.
Search also has **Bug Report** at the top right, available before, during, or
after a search. It snapshots the search text, scope, displayed results and excerpts,
scores and confidence reasons, answer blocks, activity timings, and errors when
clicked. Evidence is bounded with explicit truncation/omission markers and uses
the same credential/media redaction and shared Feedback delivery flow as chat
reports, with optional preview; it does not rerun or cancel the search.
Settings > Features keeps help text in the feature rows rather than paragraphs
below the switches. Failures appear in a red error panel with **Bug Report**.
The report snapshots the selected error, feature state and requested change, plus
the latest failed Observability operation's provider commands, durations and timeout
limits. Command output, environment variables and private credentials are not
collected by these command timings. Reporting uses the same local preview and
shared Feedback delivery flow; it does not retry feature setup or run more provider
checks.

When replacing a registered running Podman backend, Working Memory prepares the
new image first, verifies the existing container's ownership, image, data mount
and loopback port, then explicitly stops that container before Compose starts
its replacement on the same port. The existing external data volume or bind mount
is retained. If replacement fails after the stop, the error says so; check the
instance status and use **Start** or retry the update after resolving the error.
If Compose creates the replacement but then reports a failure or timeout, Working
Memory updates the image registration only after verifying that the container
matches the attempted image and registered ownership, data mount and port. The
original failure is still shown; retries do not require manual registration edits.
Stopped replacements are checked against configured port bindings so that
**Start**, followed by another update, does not get blocked by stale registration.
Working Memory does not kill unrelated listeners, choose a different port, or
remove data volumes to make an upgrade succeed.

Settings > System > Backend shows failed operations in a red error panel with
**Bug Report**. Upgrade reports include the selected error, pre-operation
instance/version and port, requested target, generated Compose configuration,
bounded original Compose error output, and provider command timings. Reporting
does not retry the upgrade, stop containers, change ports, or modify storage.
Backend reports are previewed in the desktop session rather than written to
the affected backend, so they can be sent while that backend is offline.
Canceling discards the session report; explicit **Send bug report** submits through
Feedback. Automatically enrolled, credential-scoped HTTPS uploads provide a queued
confirmation only. No source topic is created or edited.

Podman connection discovery and engine probes allow up to 30 seconds per command
(Docker remains at 10 seconds). A timeout identifies the command that did not
respond; it is not proof that the provider is stopped or that Compose is missing.
After a timeout, the Features page does not immediately repeat container discovery
to look for ownership recovery. Ownership-conflict errors still offer recovery.

Answer **What was the bug?** and explicitly select **Send bug report**. Chat,
Search, feature and placement reports create a separate local report topic, which
remains if discovery or delivery fails; the original
message and resource are not changed.
Embedded Container App dashboards are hidden while HTML dialogs are open,
including report capture and Feedback, and restored after the last overlay closes.
This prevents Electron's native dashboard view from covering the popup or taking
its clicks; it does not stop the app or interrupt the chat run.

Reports include the selected prompt/response, journal state and timing, tool
arguments/results, journal errors, confirmation state, desktop/platform details,
and whether this desktop still tracks the run. The latest 100 shareable journal
events are included within a bounded report size; omissions and truncation are
marked. Recognized secrets and configured credentials are redacted. Arbitrary sensitive
text cannot be reliably detected: only describe information you may share. Image
attachments are references only; other conversations, internal system events,
hidden reasoning and general application/backend log files are not included.
Inline tool-result media and embedded resource blobs are omitted before
truncation, including serialized previews and recognizable JSON embedded in prose
or code fences. The selected message snapshot follows its original client identity
through history updates while the description is being entered; this is a read-only
lookup, not a lifecycle transition. Outstanding local work includes journal
append/finalization requests as well as model and tool calls.
Not finding a run on this desktop does not prove a run on another computer has
stopped. Reporting does not automatically fail, interrupt or unblock it.

Feedback uses an automatically configured HTTPS service; direct LAN discovery,
self-signed receiving endpoints and manual sender SAS setup have been removed.
The first Feedback preparation connects a new sender automatically: no pairing
code or receiving-owner sign-in. Retained pending connections migrate using their
verified proof; existing connected credentials keep working. When the service
explicitly reports saved credentials as expired, preparing a brand-new,
unprepared report automatically protects and registers a fresh device ID, proof
and token. It never restores the old identity. Revoked credentials, network errors
and other service failures do not trigger automatic replacement. **Settings >
Feedback > Create new connection** remains an explicit recovery action, with no
code or owner ceremony. **Disconnect and revoke** invalidates the retained credentials
before forgetting them; offline errors remain explicit. There is no fallback to
another destination.

The service URL ships with the desktop. It supplies the existing receiver's RSA
public key, never Azure credentials. Reports are encrypted with AES-256-GCM and
RSA-OAEP-SHA256 before upload. Device credentials are high entropy, encrypted in
the desktop vault and hashed server-side. The service checks revocation and
atomic shared quotas on each upload. Public enrollment shares the existing global
request, registration, retained-device and upload budgets; encryption does not
prevent spam or provide a DDoS shield. Revocation is credential-scoped, not a
permanent computer ban: revoked records retain the existing 30-day cleanup policy.
An Azure-login administrator CLI remains available for listing and revocation.
The receiver no longer needs a device-approval page or approval Blob SAS. Its own
Working Memory access grants are unchanged. See
[Feedback service deployment and administration](feedback-service/README.md).

Review the report and included desktop/backend versions before sending. Copies
include title, Markdown and referenced screenshots, not relationships, Agent
Messages, history or lifecycle status. Sending preserves the authored source
body; no fabricated tracking receipt or note is appended. Upload confirmation
means **queued**, not imported or resolved. Keep the dialog open after an uncertain
upload: retries retain identical encrypted bytes and request ID, even beyond five
minutes. Prepared snapshots without an upload attempt expire after five minutes.
Neither automatic recovery nor explicit reconnecting rebinds a prepared or
uncertain report: that dialog retains its original ciphertext, request ID and
device identity. If another report displaces its cached snapshot, reusing the old
request is blocked rather than recapturing it under new credentials; check any
previous upload before starting another report. Unconfirmed registration retries
the same protected credentials within the running desktop, including recovery
retried with the same UI request ID before preparation succeeds. After restart,
an unknown enrollment can recover only while preparing a brand-new report, not
through a direct send or a retry of an already prepared report.

Deploy the updated Feedback service before the desktop. Older connected desktops
remain compatible, and retained pending desktops migrate on their next proof-
authenticated status check. Older desktops still require their existing Connect
button for a new installation; only the updated desktop removes that prerequisite.
An updated desktop against the old pairing service reports an explicit service-
update error without showing codes or uploading. The receiver update can follow
independently; preserve its existing keys, pull configuration, queue and claims.

The independent Feedback receiver polls the private inbox every 15 seconds,
decrypts and validates reports, imports them as User Story in Inbox, remaps image
IDs, and deletes blobs only after successful import. Failures remain queued with
explicit polling/error status on its loopback-only management port 7722. Its local
app lists imported submissions and live statuses; no cross-network status URL is
fabricated. Preserve and privately back up the existing `/data/public-inbox`
receiver key/configuration: losing the private key makes queued reports
undecryptable. The receiver has no direct receiving/discovery listeners or LAN
port mappings. Old distributed SAS must be revoked during migration.

Read-only MCP tools run directly, while app tools not explicitly annotated
read-only require confirmation. Command journals record the provider-safe
namespaced tool name, sanitized arguments/results, and confirmed app writes as
mutations. An app's `change-set-commit` and `change-set-discard` tools are
excluded from both the model tool list and routing table unless the current
message explicitly asks to commit, discard, or revert the staged changes; when
exposed, either operation still requires confirmation.

Selecting a Container App document makes that app the implicit target for each
submitted turn until another app or document is selected. This supplies the
same tools and routing as its explicit `@container-app-id` mention without
changing the user-visible or persisted message text. Explicit mentions still
work and can add other registered apps to a request.

### Container App resource references

Embedded apps can expose draggable resources through the shared MIME type
`application/vnd.kubarycz.container-app-resource+json`. Version 2 is:

```json
{
  "version": 2,
  "appId": "banking-app",
  "resourceKind": "LedgerItem",
  "resourceId": "projection-item:123",
  "title": "Monthly mortgage",
  "deepLink": "http://127.0.0.1:4174/?resource=LedgerItem&id=projection-item%3A123",
  "preview": {
    "date": "2026-02-01",
    "description": "Monthly mortgage",
    "amount": "$400.00",
    "details": [{ "label": "Status", "value": "Planned" }]
  }
}
```

Required identity fields are version, app ID, resource kind, resource ID,
title, and a registered loopback deep link. `preview` is optional and supports
the common date, description, and amount fields plus a bounded list of generic
label/value details. Apps set this JSON on the shared MIME during `dragstart`;
they should also provide `text/plain`, `text/markdown`, and `text/uri-list`
fallbacks. An embedded app may request the same attachment explicitly with:

```js
window.parent.postMessage({
  type: 'kubarycz:container-app-resource',
  reference
}, '*');
```

Working Memory validates the source frame, app identity, loopback URL, and
notation before accepting it. Dropping the resource into chat renders one
Markdown link labeled from its preview, adds the canonical `@app-id`, and
therefore gives the model the app's discovered MCP tools. The deep link's
resource kind and ID are the authoritative app-owned identity; the model is
instructed to resolve that identity through the app contract rather than
treating it as a Working Memory document. Version 1 references remain accepted
and are normalized to version 2.

An explicit or implicit app target injects the live claim identity and MCP
connection context into the desktop model prompt. The model is instructed to
call the advertised contract discovery tool first, then plan resource
envelopes and relationships before any other operation. Existing endpoint
validation, health checks, provider-safe namespacing, connection pinning, and
mutation confirmation remain in force.

The reusable [`templates/standalone-app`](templates/standalone-app) Cruft
template implements the application side: Zod contract discovery, the approved
`{ kind, metadata, spec, status, relationships }` envelope, app-owned SQLite,
generic MCP resource operations, optional HTTP/UI, atomic audit/domain events,
health, Docker/Compose, tests, and generated-project CI.

Generate and maintain apps with the repository-pinned Cruft 2.16.0 wrapper;
it creates/reuses ignored `.tools/` and `.cache/` directories instead of
installing globally:

```bash
scripts/cruft.sh create . --directory templates/standalone-app --output-dir ../
npm run test:standalone-template
```

The disposable smoke harness covers `create`, `link`, `check`, and `update`
against the template as a Git-repository subdirectory. It also installs and
validates the generated npm project, proves template drift/update behavior,
preserves committed app-owned changes, checks `.cruft.json` subdirectory
provenance, and cleans its ignored `.tmp/` workspace. Generated READMEs define
`src/framework/**` as template-owned and `src/app/**` as app-owned, including
the recommended Cruft `skip` patterns.

For bulk topic closure, agents use `ws-topic-close-tree` rather than emitting
one `ws-topic-update` per descendant. The operation preflights the whole DAG and
closes it in one atomic batch. By default it preserves any descendant with a
parent outside the selected closure and propagates that exclusion to
no-longer-exclusive descendants; `includeSharedDescendants: true` deliberately
closes every reachable descendant, while `dryRun: true` returns the exact plan.
CommandJournal keeps its supplemental entity-reference index capped at 500;
canonical tool call/result events remain the complete audit evidence.

Typing `@` at the start of a message or after whitespace or punctuation opens
the registry-driven Container App picker. Continue typing to filter by app ID
or display name, use the arrow keys to navigate, and press Enter or Tab to
insert the canonical ID (Escape dismisses it). The picker labels apps that
currently advertise MCP; apps without an endpoint remain selectable so chat
can explain the missing capability.

## Chat link patterns

The separate VS Code Agents window does not load ordinary extension URI
handlers and blocks arbitrary custom schemes. Chat-facing links therefore use
the desktop loopback bridge
`http://127.0.0.1:7718/open/<kind>/<id>`, where:

- `<kind>` is `topic`, `workstream`, `topic-type`, `alert`, or `document`
- `<id>` is the existing immutable resource object ID; names are not aliases

| Kind | Markdown shape | Example |
|---|---|---|
| Topic | `[label](http://127.0.0.1:7718/open/topic/<id>)` | `[chat-clickable-links](http://127.0.0.1:7718/open/topic/00000000-0000-4000-8000-000000000001)` |
| Workstream | `[label](http://127.0.0.1:7718/open/workstream/<id>)` | `[topic-types](http://127.0.0.1:7718/open/workstream/00000000-0000-4000-8000-000000000002)` |
| Agent Message (compatibility route) | `[label](http://127.0.0.1:7718/open/alert/<id>)` | `[release blocker](http://127.0.0.1:7718/open/alert/1234)` |

The loopback server accepts validated GET routes only, focuses the desktop app,
opens the resource, and returns a small confirmation page. Identifiers
containing reserved characters must be URI-encoded. The Working Memory Agent
Plugin supplies the same link rule to the separate Agents window.

### Palette + `command:` parity

The same four `working-memory.open*` commands also exist for use from
the Command Palette (`Working Memory: Open Session / Topic / Workstream`)
and from trusted markdown contexts. If you control a `MarkdownString`
with `isTrusted = true` (e.g. a hover, a chat participant), you can
still use:

```
[label]\(command:working-memory.openTopic?%5B%22<id>%22%5D\)
```

The `?...` payload is `encodeURIComponent(JSON.stringify([id]))`. The
deep-link form above is preferred for chat because it does not require
trust.

## Schema migrations

### Upgrading to ID-only resources (1.3.0)

Resource slugs are removed from storage, metadata, UI, clients, and MCP inputs.
Use returned object IDs for reads, updates, deletes, deep links, parent/type
references, workstream membership, and container registration references.
Creating a resource no longer requires or generates a slug. Duplicate titles
are allowed. Unsupported input fields are rejected rather than treated as
aliases or silently ignored.

The append-only `resource-ids` migration preserves existing IDs, timestamps,
soft-deletion, row order, attachments, and child rows. It converts structured
references and drops the old column without rebuilding the parent table.
Startup does **not** rewrite authored Markdown. A missing or ambiguous target
blocks the transaction rather than guessing or silently discarding a reference.
Old slug-based URLs have no compatibility resolver; clicking one reports that
the resource was not found. Old `vscode://` links are obsolete as well.

Before the first launch of an upgraded backend, stop the desktop and backend,
then run this explicit maintenance operation against the existing database:

```bash
npm run compile
node scripts/upgrade-resource-ids.mjs --database "/path/to/journal.sqlite"
# Review the dry-run output, then apply:
node scripts/upgrade-resource-ids.mjs --database "/path/to/journal.sqlite" --apply
```

`--apply` creates a consistent sibling SQLite backup before changing data.
The command takes an offline-maintenance marker beside the selected data
directory, and the current control-plane daemon refuses to open that directory
until the command exits. If the command is interrupted and leaves the marker,
verify no maintenance process is still running before removing
`run/offline-maintenance.lock`. A surviving `run/control-plane.lock` also makes
the command refuse to open the database; verify the backend is stopped before
removing a stale lock. Keep the backend stopped when using an older build or a
database path outside the backend's normal data directory; this coordination
is not a general lock for arbitrary external SQLite clients.
It rewrites resolvable legacy native, loopback, and VS Code resource URLs to
ID-based native URLs, excluding immutable `legacy_source` archives. It detaches
unresolvable relationships, substitutes the existing general Topic type for
a missing type, and creates one open report topic in an **Upgrade to 1.3.0**
workstream, grouping repairs and unresolved links by risk with links to affected
documents. No existing topic lifecycle status is changed. A dry run rolls back
the entire transaction, including the proposed report. Once the migration is
recorded, subsequent runs are no-ops.

Saved desktop tabs and chat scope keys containing old names are not aliases;
reopen affected resources by ID. Existing managed Docker containers and images
retain old ownership labels. Recreate them through a reviewed, volume-preserving
upgrade before managing them from the ID-only desktop; unrelated containers
and volumes are never rewritten by the database migration.

The active control plane owns a unified `resources` store, initialized by
`control-plane/src/store.ts`. Agent Message conversion runs there using the
named, versioned `resource_migrations` ledger, separately from the historical
relational schema sequence below. It converts records in place, without
rebuilding cascading tables or consuming a SQL migration number potentially
used by sibling work.

For the historical relational schema, migrations live in `schema/NNN_<name>.sql`
and were registered in the
`MIGRATIONS` array at the top of `src/db.ts`. On activation, the runner
ensures the `schema_migrations(version, applied_at)` table exists, then
applies any unapplied versions in order — each inside its own
`BEGIN`/`COMMIT`. A legacy bootstrap stamps version 1 as applied if the
`workstreams` table already exists from a pre-tracking DB.

Rules:

- **Append-only.** Never edit an already-applied migration.
- Use the safe table-rebuild pattern in
  `schema/005_safe_topic_rebuild_template.sql` whenever you need to
  rebuild a table that has children with `ON DELETE CASCADE` (the DB is
  opened with `foreign_keys = ON`, so a naïve `DROP TABLE` will cascade
  and silently wipe the join rows — exactly what migration 004 did).
- Keep DDL idempotent where possible (`CREATE TABLE IF NOT EXISTS`,
  etc.).

## Releasing

VSIX releases are retired. `.github/workflows/release.yml` builds the macOS
DMG and Windows NSIS installer on every pull request and push to `main`
and keeps them as workflow-run artifacts. **Git tags are the release-version
authority**, not package manifests or mutable PR labels:

- A `vX.Y.Z` tag builds exactly `X.Y.Z` and publishes a Stable release.
- A `vX.Y.Z-rc.N` tag builds that exact prerelease with a Canary-classified
  manifest. Tagged prereleases require a manual download: automatic Canary
  updates consider only the rolling `canary` release and latest Stable release,
  not separately tagged release candidates.
- Untagged PR, main and manual builds use the highest Stable `vX.Y.Z` tag
  reachable from the checked-out commit, increment its patch, then append
  `-build.<workflow run number>`. After `v1.7.0`, these are `1.7.1-build.N`.
  This is a development identifier, not a promise that the next release is a
  patch: tag `v1.8.0` or `v2.0.0` when releasing minor or major changes.
- Full history and tags are required. Missing release history, invalid tags
  and tags older than the reachable Stable version fail the build; there is
  no fallback to a stale source-package version or manual version override.
- The pipeline uses one resolved version for Electron metadata, backend image
  tags and health/MCP identity, bundled images, and `update.json`. The offline
  backend smoke test checks the reported version as well as health.
- Published version tags and release assets must not be moved or replaced.
  Correct a published release with a new version. Only the rolling `canary`
  tag/assets are mutable. A source change to package versions is not needed.

Installer jobs retry packaging up to three times for upstream HTTP 502/503/504
download failures, retaining the job's download cache. Other failures stop
immediately; persistent download failures still fail the check.

Pushes to `main` also push the
backend image to GHCR and replace the rolling `canary` prerelease (installers
plus `update.json`). Push a `v<version>` tag (for example `v1.7.0`) to build
that version and publish a GitHub Release; plain `vX.Y.Z` tags are full
releases that the Stable channel follows, and suffixed versions such as
`v1.0.0-rc.1` are prereleases. The app's footer shows the packaged version. Build
installers locally with `npm run package:mac --prefix desktop-ui` or
`npm run package:win --prefix desktop-ui` (output: `desktop-ui/release/`).
Local development builds do not publish releases; their source-package metadata
is not the release-version authority.
Local builds use the highest reachable Stable tag's next patch followed by
`-dev.g<Git commit>` (and `.dirty` for uncommitted changes). One resolved version
is used for the desktop metadata, bundled image tag, and backend health/MCP
identity. For example, local work after `v1.7.0` reports `1.7.1-dev.g<commit>`,
not the historical source-package version. `npm run build` and local installer
packaging require release tags and never rewrite source-package versions.

The GHCR package `working-memory-control-plane` must be public so installed
apps can pull it without logging in. After the first push from `main`, set it
to **Public** under the package's **Package settings**.

Download the `working-memory-installer-<platform>-<architecture>-<version>`
artifact for your computer. GitHub wraps each artifact in a ZIP; the Mac
download contains only the DMG, not a second copy of the app.
The `ci-only-backend-linux-<architecture>` artifacts transfer backend images
between build jobs, are already included in the installers, and expire after
one day. They are not separate downloads needed for installation.

macOS builds use free ad-hoc signing, including pull-request builds. CI mounts
the DMG to verify the packaged app with
`codesign --verify --deep --strict` before uploading artifacts. Run the same
check locally with `bash scripts/verify-mac-installers.sh desktop-ui/release`.
This verifies signature integrity, not publisher trust or notarization; macOS
may still require explicit approval to open the app.

### Migration safety

See `schema/005_safe_topic_rebuild_template.sql` for the safe table-rebuild
pattern when writing migrations that touch tables with `ON DELETE CASCADE`
children. Migration 004 wiped two join tables by using a naïve
create-copy-drop-rename pattern with `foreign_keys = ON` globally enabled;
that template is the documented cure.

## Flows and container Runners

The desktop's **Flows** rail lists pipelines. Selecting one opens its native
Svelte Flow diagram in a persistent document tab. Select a stage to inspect its
queued, running, completed and quarantined items; right-click **Open task** to
edit its **Runner**. Stage settings include the runner, concurrency,
successor and JSON parameters. Document creation belongs in authored Runner code,
not an output TopicType control. Single-click selects a stage and
shows only its queue (Processing / Duplicates) on the right. The wider rail omits
the default queued label; running and quarantined statuses remain visible.
Double-click opens
stage details in the standard popup; Enter on a focused stage or right-click
**Inspect stage** also opens it. Escape, the close action or clicking the backdrop
closes the popup without discarding unsaved edits; **Save flow** is available inside.
The diagram fills the remaining document width and height, with no inline inspector
below it. Nothing is selected initially; click the canvas to clear selection.
**Connections** is a
separate rail tab beside Flows, with its own persistent document tabs. Both
catalogs use the app's standard icon-only Add actions.
Flow and Runner Add stay disabled until their initial catalog snapshot loads
successfully. Initial load errors remain visible while the catalog retries;
successful polling recovery enables Add, which opens the newly created editor.
Connection Add and approval actions do not wait for the Flow/Runner snapshot.
The right-rail icons are ordered Log, Container Apps, Flows, Runners, Connections.
An icon matching the active document uses the same inset yellow selection styling
as the left-rail topic, independently of which rail list is being browsed.
The showing rail panel has its own open-bottom tab border around the icon.
Flows, Runners and Connections use a wider 1200px page and topic-style title bar.
Flow overview tiles show items currently running across all stages, plus a tile
for every connection with total running / allowed concurrency and this flow's
running / allowed concurrency. Global connection usage includes test executions;
tests are not attributed to a flow. Queued and terminal items are not executing.
The ingest timer belongs to the first (List messages) stage's settings, not the
flow overview. The automatic-runs switch is in the title-bar actions. The
displayed version is the saved configuration revision. A zero ingest-stage timer
still prevents scheduling even with the switch on. Legacy flow timers migrate
to the ingest stage without changing their value or enabling a paused flow.
The diagram's connections have arrowheads pointing to each stage's `next` target.
The pink circular-arrow **Auto-layout** button floats at the diagram's upper
right and recalculates positions with the documented Dagre layout integration.
Use **Save flow** to keep the arrangement; execution links and settings do not
change. Initial fit uses a compact horizontal or vertical arrangement according to the
available canvas width, without overwriting authored positions.
Save configuration changes before using **Run once** or enabling the ingest timer.
Stage cards are left-aligned, with a bold title and an LED: red if errors exist,
otherwise green while running or gray when idle. Number-only pill badges show
queued (yellow), running (green) and quarantined/error (red) counts.
Each card has an automatic-processing switch at its upper right, synchronized
with the switch beside the stage inspector's bug, delete and open-task actions.
Changes save persistently. Stages without a saved switch retain automatic
eligibility; no bulk migration enables flows or changes their ingest timers.
Stages drain ready work up to stage and shared connection concurrency, refilling
on completion without a stage start interval. Legacy stage `minIntervalMs`
values remain stored for compatibility but no longer throttle stage starts;
connection start intervals still apply. Empty queues wait for the dispatcher poll.
Completed items leave the live queue; their records and logs remain in the
execution ledger. Output handoff, receipts and completion are committed together.
Right-click **Process 1 item** to claim only the selected stage's next queued item.
The ingest action is **Ingest 1 Batch (10)**, showing the configured batch size:
it finishes one captured scan and queues up to that many messages together, even
with its timer off. Click outside the menu or press Escape to dismiss it.
The toolbar's **Run once** uses the same explicit ingest-batch action.
With **Automatic runs** off, downstream items stay queued until explicitly
processed. With it on, enabled stages process queued work automatically; scheduled
ingestion also requires an enabled ingest stage and a nonzero ingest timer.
A stage switch never overrides the master switch. Turning either switch off does
not cancel running items or an explicitly requested ingest batch's remaining scan
pages. Stage-off still permits explicit manual processing and the remaining pages
of its manually authorized ingest batch, never automatic downstream handoffs.
Automatic stage switches do not authorize manual ingest continuations.
Queue limits still apply. A blocked manual ingest does not leave a surprise
queued poll, and manual processing never retries quarantined items implicitly.
Resolve quarantined items before removing their stage so failed inputs cannot
be stranded without a recovery path.
The first iteration supports acyclic, single-successor stages with zero-to-many
output items.

**Runners** replaces the desktop Host Tasks view. A runner is versioned Node.js
CommonJS code with a time limit. Its contract is:

```js
module.exports = async function ({ item, settings, context, gmail }) {
  console.log('Processing item', context?.itemId);
  return { items: [item] };
};
```

Select connections in the Runner configuration and give each a parameter name,
such as `gmail`. The editor adds named parameters to destructured function
signatures; renaming an input uses an alias to preserve existing body references.
Adding another connection with the old parameter name assigns it a distinct local
alias, leaving the original connection's body references unchanged.
The published runner version pins those bindings alongside its code. Connection
setup and credentials are not embedded in stage settings.

Runner actions sit above Metro summary tiles for currently executing, completed
and quarantined flow items across all versions. Counts cover stored items, not
just the visible history page, and reflect each item's latest execution; sample
tests are excluded. The icon-only actions are **Build**, **Build & Test** and
**Publish**. Below the code editor, the version selector sits immediately above
Parameters (time limit and named connections), followed by an always-visible
description text box. These fields are versioned with the code; editing an old
version saves a new draft rather than changing the published version. Drafts,
including restored unsaved edits, autosave without building or publishing.

The separate top-right **Report bug** icon opens the standard popup instead of
an inline section. Dismissal or a failed submission preserves the description.
Successful reports go to Inbox with the selected version and available logs.

Return an empty `items` array to discard an item. Throw to fail it. A direct ingest
runner may also return `nextCursor` (a string or `null`); the platform commits
that cursor only after its output is durably queued.

**Build** creates the selected version's immutable image. **Build & Test** builds
it if needed and runs the sample against that same image. **Publish** builds only
if needed, otherwise promoting the exact already built/tested image to production
without rebuilding. There is no separate staging step in the UI. Testing is
optional; failed tests remain visible and publishing does not mark them passed.
Publication preserves every referencing Flow's authored definition, mailbox query,
settings and resource revision, including when selecting an indexed runner.
The separate lookback still bounds the indexed scan window.
Builds still check syntax in a Node 22 container. Existing executions retain
their claimed version/image. Code uses the Node built-ins and native fetch;
custom dependency manifests and
alternative language runtimes are not yet supported.

The task-scoped chat can read code, save conflict-checked drafts, and request
approval to stage/test a version. It cannot publish. Container execution uses
an unprivileged user, read-only root filesystem, bounded temporary filesystem,
memory/CPU/process limits, and no host mounts or Docker socket. Each invocation
gets a named, temporary container from its runner image, removed on completion.
These controls are not a guarantee that arbitrary untrusted code is safe.

The control plane alone owns durable queues, claims, deduplication receipts and
history in SQLite. The desktop main process dispatches up to 16 container jobs,
independently of the active document tab. Scheduling requires an open, signed-in
desktop with the selected container provider running; there is no separate
always-on worker service yet. Stage and connection queues share one durable
admission mechanism: all required queues must have capacity before a job starts,
without reserving partial capacity. Each connection owns its concurrency and
start interval across flows and test executions. Limits apply per runner
execution, not per HTTP request within that function. Stage/connection
concurrency is 1–16. A runner has a 1–300 second time limit and a
2 MiB input/output budget. External side effects still require idempotent runner
logic; a lease timeout is an uncertain outcome, not proof nothing happened.

Failed or expired executions are quarantined and create **Bug** topics in
**Inbox** with version, image, correlation identifiers, error and sanitized
logs. They are never automatically retried. Inspect side effects before choosing
**Retry this stage**. Users can also file contextual stage or runner bugs.
Reports omit item payloads and redact injected access tokens, but runner authors
must not log message contents or other secrets. The stage inspector pages
through execution items in groups of 50; node counts cover the full queue/history.
Flow topology changes require draining queued/running items first.

### Gmail proof of concept and generic Connections

#### Explicit Working Memory runner connection

In Connections, **Approve WM connection** is an explicit owner approval for a
distinct **Working Memory runners** client: Content Create/Read/Update only,
with Delete, every Settings permission and every Tools permission disabled.
It creates one canonical Connection document and an unpublished Document
Creation draft with editable code that calls `workingMemoryFlows.create(...)`,
passes the saved stage's TopicType and Inbox explicitly and forwards `topicId`. Other runners receive
no implicit WM binding; Gmail keeps its existing OAuth bindings and encrypted
native vault. Opening/restarting the app does not provision or renew WM access.
The WM connection uses the fixed runner parameter `workingMemoryFlows`, without
an editable parameter-name box. OAuth parameter names remain editable, and saved
historical runner bindings retain their original names.

Commander provisioning can instead use owner-authenticated
`POST /runner-connections/v1/provision` with `{}`. Repeating it reuses the
connection/client/draft and never publishes an image, enables a stage, changes
the flow graph or consumes queued items. Existing custom Document Creation code
is rejected rather than overwritten. Review the new draft, build/test it using
disposable input, and obtain specific approval before publishing/processing any
live mailbox queue. Tests with this connection create real documents in the
selected environment; do not use the live profile for fixture tests.

Client approval uses the normal Access request/approval/claim lifecycle and
90-day expiry. The general-service bearer is discarded inside the control plane,
not persisted in documents or supplied to desktop/container code. The non-secret
client ID lives in the Connection. Settings > Access remains authoritative for
revocation and grants. Explicit **Approve 90-day renewal** (or provisioning with
`{"renew":true}`) renews the same expired identity with owner approval; it refuses
revoked or altered grants, and never broadens them. A revoked client requires
explicit access/configuration repair, not automatic replacement.

For each claimed flow/test job, the trusted native dispatcher requests a short
lived capability via owner-only `POST /runner-connections/v1/issue`. Containers
receive it on stdin, outside their image, arguments and logs. The runtime turns
the named parameter into `create({kind,sourceId,spec})`, `read(id)` and
`update({id,expectedResourceVersion,spec})`, plus `inboxId` and `topicTypeId`.
These methods use only `POST /runner-connections/v1`, never general MCP.
The context IDs are optional conveniences: an explicitly saved/captured stage's
live TopicType and the unique open Inbox. No Email TopicType is selected
automatically; without a stored type, `topicTypeId` is absent. Manually bound
runners can read/update Content and create non-Topic Content without any
TopicTypes; only Document Creation is bound automatically.
These IDs do not override an author's chosen TopicType or placement in new jobs.
Saved stage TopicType metadata remains readable for existing creation code.
Every Topic create call must explicitly supply `spec.topicType` as a live
TopicType document UUID, including retries with an existing creation receipt.
Missing, null, empty, malformed, deleted or wrong-kind IDs fail with HTTP 400
before any document or receipt is written. There is no fallback to a stage hint,
Email or the generic Topic default. Existing creation code that explicitly
passes the saved `connection.topicTypeId` remains supported. Partial Topic
updates retain the existing type, and ordinary MCP/UI Topic defaults are
unchanged.
Requests use `{jobId,request}` with the bound job ID, without request numbering.
The optional deprecated `sequence` field (a nonnegative integer) is accepted and
ignored for immutable published runner images; new runtime wrappers omit it.
Authorized reads may repeat, and invalid operations do not invalidate later
valid calls. Wrong jobs, unbound runners, expired leases and
revoked/expired/changed client grants still fail visibly. The capability is not
an instance/MCP credential. Domain schemas, Topic references, Content permissions
and update CAS via `expectedResourceVersion` remain enforced by the control
plane, the only SQLite owner; repeating an update with a stale revision conflicts.

Creation uses the captured source identity and existing
`wm.flowReceipt = flowId:stageId:sourceId` labels, so retry after an uncertain
completion reuses the same Topic, including older receipts. Deleted receipts
fail instead of recreating content. No new receipt table is needed. New saved
creation runners may mark `documentCreation:"connection"`; completion checks
their forwarded Topic and does not create it again. Ordinary pass/drop runners
need neither a WM connection nor a Topic receipt. New jobs never create Topics
implicitly, even when old stage TopicType metadata is present in an API-authored Flow.
The one-time `explicit-topic-output-v1` upgrade captures only already-pending
queued/running/quarantined jobs that depended on implicit creation. Their internal
job eligibility, stage settings/routing and available Runner version/image are
retained across reopen and retry; an unstarted job without a published version
retains its stage and selects a version when one is published. This eligibility
is not inherited by downstream or newly enqueued jobs, nor by saved Runners.
Pending captured executions also protect their Runner/Connection/TopicType
references from deletion until those jobs finish, including non-legacy jobs.
Historical definitions, hashes, images and
bindings are not rewritten. Flow checkpoints and acceptance receipts are separate
and unchanged.

Stages may declare `settings.outputProjection` without editing, rebuilding or
publishing Runner source. Its `fields` array contains `{field:"name"}` entries
for required top-level output fields, or `{field:"name",optional:true}` to omit
an absent field. An optional `reference:{kind:"Topic",idField:"topicId"}` declares
a required projected document UUID of a registered Content kind. Missing fields,
invalid/deleted/wrong-kind references and removal of an existing `sourceId` or
`topicId` fail completion visibly. Unconfigured stages retain their full output.
Projection applies only after creation/output validation; it never trims creation
input or stored Markdown. Claimed jobs use their captured stage metadata, not later
edits. Existing queued payloads and historical outputs are not rewritten.

For lookup-only creation handoffs, project `topicId` (the primary Working Memory
UUID), `sourceId` (the stable routing/receipt key), `title`, `messageId` (the
provider's message ID), and optional `internalDate` (email receipt time in epoch
milliseconds). Consumers must read full details from Working Memory by ID.
This field choice is authored stage configuration, not platform/email logic.
The stage queue's **Completed** tab includes completed rows without changing
Processing/Duplicates counts or pagination. A uniquely resolved live document
reference makes the actual title a native Working Memory link; a separate
inspection control preserves queue details. Old producer rows resolve existing
`wm.flowReceipt`/`wm.runnerReceipt` labels, while successor rows can resolve
`topicId`; captured reference declarations can also resolve IDs already present
in an item's payload. No new output/receipt state or backfill is stored. Queue
resolution reads titles in a batch, never full document bodies.
Missing, deleted, invalid or ambiguous references remain ordinary inspectable
items. Links resolve in the selected environment: Topic titles open the Topic
editor with its usual tab identity; other document kinds keep generic document
routing.

The native connection currently supports local loopback environments through
`host.docker.internal` (Linux uses `host-gateway` and requires a reachable host
listener). Non-local environments fail explicitly rather than forwarding an
owner credential. This is capability isolation, **not outbound-network
isolation**: Gmail and ordinary runner code retain their existing network access.
The broker capabilities are memory-only and become invalid on server restart.

Platform startup and discovery do not install an email application: they create
no Email TopicType, Gmail flow, email runners or Gmail connection. **Add Flow**
explicitly creates a disabled generic flow with one pass-through runner.
Existing configuration, credentials, publication and operational history remain
intact; legacy imports and upgrades still run.

The existing **Gmail to Working Memory** example uses:
list messages → deduplication → read email → junk filter → document creation →
triage. Listing emits each email's Subject title and connection-scoped ID before
any body read; a separate runner fetches its
headers/body so failures and retries are isolated per message. The initial
query is `in:inbox`, with a 14-day lookback, batch size 10, and ingest timer **0/off**.
Zero never schedules work, even if an old enabled flag remains set; **Run once**
is still explicit. A nonzero interval must be at least 60 seconds. Triage is
an editable pass-through placeholder, not an automatic topic lifecycle action.
The **Email** TopicType stores headers followed by the message body. Text body
parts stored as Gmail attachments are fetched; binary attachments are not
imported. Source identity includes the connection ID; use a separate connection
for each Gmail account.

The indexed List Messages runner reads subject/internal-date metadata in bounded
pages and captures an absolute scan window. Pages continue durably in the ingest
queue; no partial page is treated as the oldest batch. After the whole matching
window has been indexed, the control plane selects the oldest eligible messages
by Gmail `internalDate`, then stable source ID. Message titles are included in
the payload handed downstream, including enrichment of already-waiting IDs.
With source-ID deduplication enabled, existing receipt IDs are authoritative for
"already ingested": acceptance means durably queued downstream, not successful
Topic creation. Failed reads remain in that stage for explicit retry.

The Gmail example deduplicates stable source IDs before Read Email. A stage's
**Deduplicate source IDs** setting uses durable, flow/stage-scoped receipts, not
body hashes. When either side of a handoff enables this setting, repeated IDs
leave processing and remain in the stage's named
**Duplicates** dead-letter queue, with title, ID, run context and original-item
reference when available. Indexed scans retain one duplicate record per ID per
batch, including repeats across pages. Intentional duplicates do not generate
automatic Inbox bugs and cannot be retried as processing failures.

When neither side enables **Deduplicate source IDs**, repeated IDs from new
executions or later scans reach the runner normally, including changed payloads.
Indexed scans still retain one entry per source ID within each scan, but receipts
from earlier scans do not exclude that ID from selection. Changing the checkbox
does not clear receipts, replay historical Duplicates, backfill or process queues.
Receipt history is retained even when filtering is off. Working Memory connection
Topic creation receipts and their idempotency are unchanged; use an explicit
Working Memory Update to modify an existing Topic.

The selected handoff, receipts and last-accepted checkpoint commit together.
The ingest settings show the unique accepted source-ID count and last source ID; empty polls preserve
the pointer. It is not used as a date-only high-water filter, so a later scan can
find backdated or newly eligible messages, filtering accepted IDs only when
source-ID deduplication is enabled. Execution lease validation and the atomic
terminal-state commit prevent the same job from handing off twice, independently
of this checkbox; committed jobs cannot be retried. Scan/page replay safeguards,
captured windows, checkpoints and batch limits also remain in effect.
Gmail page tokens are only per-scan navigation. A confirmed expired token causes
a bounded restart of the same captured window; repeated instability quarantines
the scan. No Gmail read/unread flags or labels are changed. This reconciliation
does not assume Gmail provides a transactional snapshot while a mailbox changes.

Upgrades prepare a new indexed starter draft without replacing the published
runner. Build and publish that draft to activate the new behavior; testing is optional. A test
returns metadata in `indexPage.entries`; use Process on the ingest stage to run
the resumable scan and emit the oldest batch into Read Email. Large inbox windows
can require multiple executions before the first oldest-first batch is ready.
The older IDs-only listing template also receives a title-capable unpublished
draft when no newer/custom draft exists. Published sources, existing graph order,
custom settings and in-flight items are not rewritten by this change. An existing
flow still needs the appropriate draft built/published and an explicitly authored
Deduplication-before-Read graph change to activate these improvements.

For an approved existing Gmail flow, owner-only `POST /flows/v1` supports
`{ "action": "gmail-activation-inspect", "flowId": "<uuid>" }`. Its
`gmailActivation.stages` classifies each stored runner version, reports its
definition-hash integrity, image, published version and runner revision.
`indexed-subject-list` proves an exact built-in Subject-metadata/oldest-index
template; `custom` is not automatically rewritten or accepted.

After pausing and draining the target flow, stage the reviewed listing image
using the existing runner-image operation. Then submit `gmail-activate` with
`flowId`, current flow `revision`, `listStageId`, `readStageId`, `dedupStageId`,
`listing: { runnerRevision, version, hash, image }`, and
`read` / `dedup: { version, hash }` for their existing published versions.
Activation atomically publishes only that listing version, moves the existing
pass-through Dedup stage before Read, enables its source-ID deduplication, and
copies old Read acceptance receipts into the new Dedup boundary without removing
either receipt set. Checkpoint identity/window/last-source fields are retained;
its accepted count reflects the union. Historical IDs therefore do not consume
new oldest-first batches, and account namespaces are not translated or merged.

Existing Read jobs retain their IDs and proceed directly downstream. Already-read
legacy Dedup jobs retain their old downstream handoff using existing execution
snapshots, including retry; captured index continuations retain their scan,
version and job identity but hand off to the new Dedup boundary.
Later metadata pages still enrich waiting Read titles without fetching bodies;
duplicate inspection can reference those original Read jobs.
Other stages, settings, switches, images, history and queue admission resources
are preserved.
Activation leaves the flow paused, rejects executing items/tests, stale revisions,
unstaged images, changed account bindings, custom code/routes and unsafe shared
listing publication. An immediate repeat against the same activated state is a
no-op. No startup migration, global queue pause or new migration-state table is
introduced; pause/drain, backup, image building, deployment and restoring the
original flow switch remain explicit operator actions.

Gmail connections and runner bindings are configured explicitly. Connection
listing, dispatcher startup and generic runner reads/builds do not provision
Gmail or alter saved runner versions. Approving a Working Memory connection on
an empty platform does not install the Gmail example.

Open **Connections → Gmail → Import Google client JSON** and select the downloaded
Google **Desktop app** OAuth configuration. The native picker validates the file;
the client secret is stored encrypted and never returned to the renderer or
control plane. Then click **Connect Gmail** for browser PKCE consent.
The provider may require adding the account as an OAuth test user.
The starter requests `gmail.modify` for future inbox-cleanup functionality, but
the current ingestion code only reads mail. Adding a scope in Google Cloud does
not grant it: the runtime OAuth request and user consent are also required.
Other connection scopes remain explicitly editable.
Build and publish the runners (optionally testing first), then use **Run once**. Scheduling stays off until you
explicitly save a nonzero timer.
No live account or credentials are bundled and no mail is marked, moved, sent or
deleted.

Connections support configurable HTTPS authorization/token endpoints and scopes
for OAuth authorization-code providers supporting PKCE and a loopback redirect.
Native OS encryption is required; there is no plaintext fallback. Credentials
are scoped to the selected WM origin and stored outside the repository. Only a
short-lived access token (for example `gmail.accessToken`) is injected through
the configured named parameter over container stdin; refresh
tokens and client secrets never enter images, container arguments, flow
definitions or persistent execution inputs. Disconnect removes the local
credential but retains the connection definition and queue identity; revoke
provider-side consent separately when needed.

Flow, Runner and Connection are registered Working Memory document kinds on
the standard `metadata` / `spec` / `status` envelope, stored canonically in
`resources`. Flow desired topology/settings live in `spec.definition`; Runner
desired definition/publication live in `spec`, with immutable saved versions and
build/test observations in `status.versions`. Connection non-secret OAuth and
queue configuration live in `spec`, and observed authentication in `status`.
Each kind has `ws-<kind>-create/read/update/delete` MCP tools; generic document
CRUD uses the same Store validation, reference guards and `resourceVersion` CAS.
Configuration CRUD and discovery honor each client's approved Settings
permissions, including generic document APIs. Missing CRUD permissions use the
normal owner-approval request; approvals and revocations take effect on existing
MCP sessions. Operational orchestration (`ws-flow-operation`), legacy Connection
imports and native authentication-state updates remain owner-only.

The desktop uses the shared typed MCP/document client for configuration.
Connection editors read public account fields, queue settings and the save CAS
revision from one canonical envelope through trusted native IPC. Separate runtime
refreshes update queue entries and runner hints, never the editable settings or
their revision; concurrent edits make stale saves conflict without clearing credentials.
Disconnect and **Approve 90-day renewal** save any unsaved settings first and
refresh canonical settings and revision after the authentication change. A failed
settings save aborts the action, leaving the draft and error visible.
Connection actions wait for any in-flight poll before writing, then await a fresh
canonical settings/revision read before reporting success. Failed reads remain
visible; a failed post-save refresh retains the draft without bypassing CAS.
Generic document opens and live refreshes select the native Flow, Runner and
Connection views; switching tabs does not replace them with JSON. Previously
saved generic platform-tab identities restore to their native views with
selection and pins retained.
Native browser OAuth, the credential vault and container execution remain local
capabilities; credentials never enter Connection documents or read responses.
The named `flow-documents` resource upgrade imports legacy configuration with
stable IDs without changing publication, graph settings or operational receipts,
queues and ingest checkpoints. Legacy configuration rows become inert import
sources. Local Connection JSON is imported idempotently through
`ws-connection-import`, then retained untouched; subsequent edits use the API.
Malformed/conflicting imports fail visibly rather than reset configuration.
Unused configuration can be soft-deleted; all saved Flow/Runner references
(including historical runner versions) and pending work protect referenced
documents from deletion. Deleting the last Flow does not recreate starter
configuration on the next snapshot.
The Flow page's top header has an icon-only **Delete Flow** action. A native
confirmation defaults to Cancel; deletion uses the loaded revision and refuses
unfinished work rather than cancelling it. Successful deletion closes the page
and refreshes the catalog, retaining runners, connections and history.

### Legacy approved Node.js host scripts

The following describes the legacy broker retained for existing clients, not
the new Runners UI. The new platform never dispatches its tasks on the host.

The desktop now supports a generic **register -> approve -> request -> run**
workflow on macOS and Linux, separate from the unfinished Windows/Thrive
integration below. This runs **trusted code as your local account, not in an
OS sandbox**. It never elevates privileges or lets a caller submit script text,
choose an executable, supply shell arguments, or change the process environment.

### First local example

1. Connect to the instance in the desktop. Sign in with its owner password.
   On a locally managed
   instance's first connection, choose **Set password and connect** and confirm
   the native owner-setup prompt. Passwords must have at least 12 characters.
   No token-file import or Keychain access is required.
   An optional free-text **Password hint** (up to 1000 characters) is displayed
   beside the password prompt before sign-in. It is public reminder text, not
   a secret: never enter the password itself. After connecting, open
   **Settings -> Access -> Edit password hint** to add, change, or clear it
   without changing the password or enabling Host tasks.
2. Open **Settings -> Features**. The grid lists each feature's name, short
   description, and on/off toggle. It reuses your app session and has no
   separate password form. **Host tasks** is off by default.
3. Enable **Host tasks**, then select **Host Tasks** beside **Container Apps**
   in the desktop rail. The rail lists registered scripts; selecting one opens
   its editor and details in its own persistent document tab. Re-selecting a
   script selects its existing tab, and multiple tasks can be open independently.
   There is no footer launcher, popup, or platform/integration selector. No demo scripts
   are installed automatically. **Add script** immediately saves an untitled task
   with an inert starter script and opens the same editor used for existing tasks.
   It has an ID straight away for chat and tools; creation neither runs code nor grants caller access.
4. The editor uses subtabs: **Settings**, **Code and parameters**, **Testing**,
   **App access**, **Add a caller**, **Recent runs**, and **Integration details**.
   Rename directly in the title field; **Settings** uses the document-style
   Markdown live-preview editor for the description. Markdown is stored as source.
   Name, description, time limit, code and parameter schema autosave as numbered
   drafts after a short typing pause. Owner task lists show the latest draft name;
   caller metadata and executable code remain on the published version.
   Code and JSON use syntax-highlighted editors; **Testing** starts with example JSON.
   Choose **Test**
   to execute only the displayed version immediately and show its formatted
   result or error. The click authorizes this one host execution; there is no
   second approval popup and no need to start the background runner.
   Edits automatically save as numbered draft versions. Choose **Publish**
   to select the one version available to callers; testing never publishes.
   With this task selected, desktop chat targets the task rather than a Topic:
   ask it to change the code or parameter contract and test a draft. Chat first
   saves pending editor changes and uses the displayed version. It can read
   versions, append conflict-checked drafts, and request real native tests.
   Each test requires its own approval in chat, with no second native popup.
   The editor shows chat changes and test results. Publishing and caller
   grants remain manual; chat cannot publish or start the general runner.
5. For a real caller, open **App access**. Export its own
   private credential in **Add a caller**, select the caller in **App access**,
   and approve a **one-hour script grant**. Never give an agent
   the desktop's owner session or password. Revoke the grant or script version to stop
   future dispatch and result release.

Task lists, versions and run status refresh automatically while visible.
The background runner under **App access** polls only while its task's document tab is active and explicitly started.
Switching document tabs or closing it stops new claims; a current run may finish. **Stop runner**
also aborts the current process. A sleeping/closed desktop does not execute
jobs. Runs are not automatically retried, because scripts may have side effects.

### Instance feature flags

**Settings -> Features** saves flags on the selected control-plane instance,
not just in one desktop profile. Changes save immediately, and the Features tab
refreshes automatically every two seconds while open. Changing a flag requires a signed-in instance
owner. New and existing instances default to Host tasks disabled until enabled.
Turning it off removes the rail tab, closes its local task/detail tabs, and rejects
host-task HTTP/MCP calls with HTTP 503 and
`{"error":"feature_disabled","feature":"hostTasks","message":"Host tasks is turned off. Enable it in Settings > Features."}`.
This covers both generic scripts and the legacy broker, including claims,
completions, and result reads. Existing scripts, grants, jobs, and history are
retained; disabling a feature is not revocation. Queued jobs remain subject to
their original expiry if the feature is enabled again.

The desktop aborts its current run when disabling the flag. Other active runners
stop at their next status check; already completed host side effects cannot be
undone. Other desktops refresh flag visibility with their regular health poll.
`GET /features/v1` reports flag state to a signed-in owner; `POST /features/v1` accepts
`{"hostTasks":true}` only with an active owner bearer session. Identity sign-in,
initial local owner setup, and feature management stay available while Host tasks
is off so an owner can re-enable it. These switches do not replace authorization.

The footer displays the installed application's exact numbered version, such as
**Version 1.2.0-build.80**, rather than the renderer's build time. Local development
builds continue to display their immutable build timestamp.
Revocation cannot undo host work already performed.

### Registering your own script

Choose a reviewed, self-contained `.cjs`/CommonJS `.js` file up to 32 KiB:

```js
module.exports = async function (parameters) {
  return { greeting: `Hello, ${parameters.name}!` };
};
```

Declare its allowed parameters as JSON in the registration form:

```json
{
  "name": { "type": "string", "required": true, "maxLength": 80 },
  "mode": { "type": "string", "enum": ["preview", "import"], "maxLength": 10 },
  "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
  "verbose": { "type": "boolean" }
}
```

Unknown keys, coercions, missing required values, unsupported schema fields,
and out-of-range values are rejected. At most 20 parameters and 16 KiB of
parameter JSON are accepted. Arguments arrive as a frozen object, not shell
substitutions. Return JSON-serializable data up to 64 KiB. Console output is
not returned; exceeding 64 KiB of console output fails the run.

Registration stores a private immutable snapshot of the entry script and its
parameter contract, host binding, and time limit. Its canonical SHA-256 is
shown during native approval and rechecked before execution. Editing the
original file does not change an approved version. The owner can read and edit
stored code in the desktop: edits create immutable numbered drafts without
changing the published version or its grants. Version 1 of an existing task
is preserved during upgrade. The version selector opens older versions;
**Publish** selects exactly one and invalidates existing caller grants, which
must be approved again for that published version. A stale publish is rejected.
The UI uses a 10-second time limit; the API
supports 1–30 seconds. The runner uses the installed Electron Node runtime in
a child process, with a minimal environment and best-effort process-group
termination on timeout, cancellation, and completion. Deliberately detached
descendants, runtime dependencies, and OS privileges are **not sandboxed**.
Only built-in modules are supported through the supplied `require`; filesystem
and network restrictions must be implemented in the reviewed script itself.
Do not register code from an untrusted caller.

### Authenticated tools and broker API

An app-specific bearer credential plus an unexpired, exact-version script
grant is required. Script definitions, grants, jobs, and private results live
in protected broker tables, not editable Topic/Config documents. Native
registration and grants require a cancel-default confirmation. Owner tests
are explicitly authorized by **Test** in the trusted desktop; the broker
atomically queues and claims that exact version's test, and the native host
executor returns its result without consuming unrelated queued work.
Grants last at most 24 hours, queued jobs at most five minutes, with one active
generic job per caller and at most ten requests per minute. Completed arguments
are cleared; results/error payloads are retained at most 30 minutes and never
past grant validity. Audit rows contain control metadata, not script source,
arguments, or result data. SQLite WAL/backups are not securely erased.

Agents can connect to **`/host-tasks/v1/scripts/mcp`** with their own bearer
credential. This is a separate, stateless MCP endpoint: only that caller's
currently granted script versions appear as named tools. Each tool accepts
`parameters` and a stable `idempotencyKey`, returns an accepted job, and exposes
`host_script_job_read` for polling. Revocation/expiry is rechecked on every
request and before completion/result release. Do not configure this endpoint
with an admin token or put credentials in authored documents.

For HTTP clients, using the same bearer credential:

| Method / path | Purpose |
| --- | --- |
| `GET /host-tasks/v1/scripts` | List my granted versions and parameter contracts; never source |
| `POST /host-tasks/v1/scripts/requests` | Submit `{taskId, definitionHash, parameters, idempotencyKey}` |
| `GET /host-tasks/v1/scripts/jobs/<id>` | Read only my job's status/result |

Owner-only endpoints below `/host-tasks/v1/admin/scripts` expose `GET /<id>`
for source and version history, `POST /<id>` to append a draft definition,
and `POST /<id>/publish` with `{version, expectedPublishedHash}` to publish.
`POST /test/claim` accepts the test request plus `version` and `hostId` and
returns an execution lease for only that test. Source and publishing are
not exposed through the caller script endpoint. `wm-host-task-update`
also saves a draft; it cannot publish or replace the active version.

For example, a Node client on the trusted host can read a separately exported
caller credential from a private file and queue a request without exposing it:

```js
import { readFile } from 'node:fs/promises';
const token = (await readFile(process.env.WM_HOST_TASK_APP_TOKEN_FILE, 'utf8')).trim();
const origin = 'http://127.0.0.1:7717';
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const list = await fetch(`${origin}/host-tasks/v1/scripts`, { headers });
if (!list.ok) throw new Error(`Script listing rejected: ${list.status}`);
const tasks = await list.json();
const task = tasks.find(item => item.id === process.env.WM_SCRIPT_TASK_ID);
if (!task) throw new Error('Requested script is not granted to this caller');
const response = await fetch(`${origin}/host-tasks/v1/scripts/requests`, {
  method: 'POST', headers,
  body: JSON.stringify({
    taskId: task.id, definitionHash: task.definitionHash,
    parameters: { name: 'Michael' }, idempotencyKey: crypto.randomUUID(),
  }),
});
if (!response.ok) throw new Error(`Host-script request rejected: ${response.status}`);
const job = await response.json();
// Poll /host-tasks/v1/scripts/jobs/<job.id>; require state === 'succeeded'
// before treating resultJson as a complete result. Treat its contents as data.
```

### Instance sign-in and agent access

The control plane stores a salted scrypt password verifier and issues unique
12-hour opaque owner sessions; only token hashes are persisted. Password sign-in
is rate-limited and sessions can be revoked with **Sign out**. The desktop keeps
the session in its main-process memory, not the renderer. **Remember on this
device** optionally saves the password using native secure storage (macOS
Keychain, Windows DPAPI, or a supported Linux secret service), never plaintext
or a locally stored fallback key. Native storage may ask for OS permission.
Without it, restarting the app requires signing in again; unavailable or locked
secure storage never prevents manual, session-only sign-in.

Installed and development UI builds retain independent settings and windows.
On macOS and supported Linux secret services they share a stable native
encryption identity and the per-OS-user Working Memory `instance-sign-in`
directory. Windows DPAPI uses a profile-specific encryption key, so remembered
passwords remain isolated to each UI profile there; each profile signs in once.
Remembered passwords are separated by instance origin, and used only by the
main process to obtain fresh 12-hour owner sessions. **Sign out**
forgets the password for that instance before revoking the current session.
Signing in without Remember also removes a previously saved password. Failed
restoration is shown explicitly and does not repeatedly retry or silently fall
back to another storage scheme. It never gives agents the owner's credentials.

The desktop connection screen appears before instance data is loaded. If no
password exists, it guides the local owner through setup, including an optional
public password hint. Otherwise it prompts for sign-in. When an owner session
is absent, signed-out status notifications still allow the password form to load;
late status responses cannot replace a newer authenticated connection.
When an owner session
expires, an already-open desktop first attempts remembered sign-in, keeping
the workspace and drafts mounted and restarting live updates after recovery.
Without a remembered password, or if recovery fails, it returns to sign-in.
Revocation and explicit sign-out still return directly to the connection screen.
**Manage instances** remains
available before sign-in to start, create, or upgrade a managed instance.

Identity checks run every 30 seconds. A timeout or connection failure keeps an
already-open workspace and its drafts visible, shows a **Reconnecting** notice
with request details, **Retry connection**, and **Open Observability**, and retries
automatically. Failed checks never grant a new authenticated session; the backend
continues enforcing authorization on every request. Explicit authentication
rejection still returns to sign-in. A failed initial connection also retries
automatically and loads the workspace only after identity is confirmed.
If startup finds no responding instance, automatic retries rediscover and initialize
the intended target using the normal persisted-selection preference. Recovery restores
that environment's saved composer draft before loading its workspace, then opens any
queued deep link only if the environment and authentication are still current.

`/mcp`, `/attachments`, and `/changes` require a valid bearer token on every
request. MCP sessions are bound to the credential that initialized them; a
different credential cannot resume the session. Delayed change responses
recheck expiry/revocation before releasing data. Renderer images use a native
attachment proxy: owner tokens never appear in image URLs, stored Markdown,
or renderer IPC return values. Health, identity status/login, and the limited
identity MCP are public bootstrap/discovery surfaces, not data-access bypasses.
The proxy uses `working-memory-attachment://instance-<port>/attachments/<id>`
so Chromium does not reinterpret a numeric instance hostname as an IPv4
address. Stored `wm-attachment:<id>` references remain unchanged.

**Settings -> Access** combines requests and approved clients in one
automatically refreshed grid. **Edit permissions** opens a checkbox matrix;
each change is saved immediately, including for already connected clients.
Content (documents/messages), Settings (configuration, topic types, registered
agents and container claims), and Tools (host task definitions) each have
Create, Read, Update and Delete permissions. Tools also has a separate **Run**
permission. Passwords, stored secrets, client approvals/revocation and
script-grant administration remain owner-only. Client revocation is not owner
sign-out.

When a connected client attempts an operation without permission, the instance
queues a request for only the missing permission. Repeated attempts reuse the
pending request. A card above the Access grid identifies the client and requested
access, with **Approve** and **Deny** actions. Approval adds those permissions to
the existing identity immediately, without replacing its credential or extending
its expiry. The blocked operation is not executed; retry it after approval.
Expired, revoked, denied or manually invalidated requests cannot grant access.
Denied requests are not automatically recreated during their ten-minute lifetime.
The identity MCP also exposes `wm-identity-request-permissions` for explicit
requests using an existing client credential.

Existing read/write identities retain their document/configuration permissions
without gaining Tools or Run. Pending requests can be narrowed before approval.
Changing an active identity invalidates outstanding renewal requests so they
cannot restore older permissions. Read-only OAuth requests cannot be upgraded
beyond their requested scope; reconnect requesting write access first.
Only the latest renewal for an existing client remains actionable.
Generic document lists filter out categories the client cannot read, including
before pagination. Attachments require Content Read/Create. The unfiltered
change feed requires both Content and Settings Read, rechecked before delivery.
`wm-attachment-create` uploads base64 images up to 700 KiB through authenticated
MCP and returns a portable `wm-attachment:<id>` reference. Larger images can use
the existing 10 MiB HTTP attachment endpoint.

Host tasks are available through `wm-host-task-create`, `-read`, `-update`,
`-delete`, `-run` and `-job-read` on the authenticated MCP endpoint when the
Host Tasks feature is enabled. **Run alone never approves execution**: an owner
must also grant the client's identity the exact script version, using the
existing Host Tasks grant controls. Editing saves a numbered draft without
changing published access. Explicit owner publication changes the active version,
revokes old grants and cancels affected caller jobs. Removing Run or revoking a client
cancels its jobs and grants; enabling Run again does not restore those grants.
Runner claims/completions and the owner test path are not client Tools CRUD.

#### VS Code / Copilot: automatic MCP sign-in

Some VS Code builds run OAuth discovery in a renderer whose Content Security
Policy allows HTTPS but blocks HTTP loopback fetches. Their **Sign In** button
fails before requesting owner approval, even though the HTTP MCP transport can
reach the backend. Do not weaken that policy. For these builds, use the bundled
native stdio connector instead:

```json
{
  "servers": {
    "working-memory": {
      "type": "stdio",
      "command": "/Applications/Working Memory.app/Contents/MacOS/Electron",
      "args": ["--mcp-stdio", "http://127.0.0.1:7717/mcp"],
      "env": {
        "ELECTRON_RUN_AS_NODE": ""
      }
    }
  }
}
```

Use the installed desktop executable on the current OS. The connector runs
headlessly, independently of the desktop's single-instance window lock. It
must override `ELECTRON_RUN_AS_NODE` with an empty string because VS Code can
otherwise launch Electron in Node mode, which rejects `--mcp-stdio` before
the connector starts. It
never reads or reuses remembered owner passwords. It requests its own
read/write identity, keeps claim proofs private in process memory, and stores
only its approved client credential in native-encrypted `mcp-client-sign-in`
storage, separate from owner sign-in. It refuses plaintext fallback.

Before approval, only `wm-connection-status` and `wm-request-access` are
available. The status tool and MCP stderr show the nonsecret request ID to
match in desktop **Settings -> Access**. Approval exposes the data tools using
MCP's tool-list-changed notification. Restarting the connector restores the
approved client without another prompt until its 90-day expiry or revocation.
If the server rejects an expired or revoked credential, the connector removes
the data tools and reports disconnection. Calling `wm-request-access` requests
a new owner approval; restarting also recovers from a rejected saved credential
without manually deleting credential files.
After a backend restart or session expiry, the native connector reinitializes
with its still-valid approved credential. Concurrent calls share recovery.
It retries a call once only after an explicit pre-dispatch stale-session
rejection; it never replays a write after an unknown transport failure.
Denial/expiry/storage failures are explicit; call `wm-request-access` to retry.
No token is returned to Copilot or placed in MCP configuration. The connector
must not be reused as another container's identity.

For clients whose OAuth discovery can reach the instance, standard HTTP
authorization is also available:

Keep the HTTP MCP configuration pointed at the instance's
`http://127.0.0.1:<port>/mcp`; do not add an owner password, bearer header, or
manual broker token. Restart the MCP server after upgrading an existing
connection. VS Code discovers the standard OAuth protected-resource and
authorization-server metadata from the HTTP 401 challenge, registers a public
client, and starts an authorization-code flow with S256 PKCE.

The browser shows a request ID and directs you to the signed-in desktop's
**Settings -> Access**. Match that ID, review the inline permissions and expiry,
then click **Approve** once. There is no second confirmation popup.
The page cannot approve access, and never asks for or receives the owner
password/session. After approval, it returns a single-use, one-minute code to
VS Code's registered loopback callback. VS Code exchanges the code using its
private verifier, then manages its own scoped, revocable credential using its
native authentication facilities. Declining approval returns `access_denied`.

OAuth supports `wm.read` and `wm.write` (read/write); the access request states
the actual requested access. If no scope is supplied, read/write is requested
and still requires owner approval. Access lasts 90 days. There is no unattended
refresh token: expiry or revocation requires another owner-approved sign-in.
Owner sessions remain 12 hours, independently of client access.

This local integration supports desktop clients with HTTP loopback callbacks,
including VS Code's dynamically chosen callback ports. VS Code's web redirect
URIs may be included in registration metadata, but remote/web authorization
callbacks are explicitly rejected. Client labels are unverified, redirect URIs
are validated against registration, and codes are bound to the client, exact
callback, PKCE challenge, instance resource, and prior owner approval. Only
hashes of codes, approval proofs, and issued credentials are persisted.

#### MCP sessions and diagnostics

**Settings -> Sessions** shows the selected instance's active MCP connections,
JavaScript heap usage, and persisted session/enforcement events. This is an
owner-only view; it never exposes bearer tokens, credential hashes, or protocol
session IDs. Displayed session IDs are separate diagnostic identifiers.

The instance persists adjustable defaults of **60 minutes idle**, **100 active
sessions per approved client**, **500 active sessions total**, and **1,000
new-session attempts per client per minute**. Owner connections share one
owner quota. These counts are ceilings: new sessions are also rejected at
**60% of the V8 heap limit**, while existing sessions can continue working.
Idle expiration closes the transport and its MCP server, never interrupts an
in-flight request, and never changes access approvals. Lowered count limits
apply to new connections rather than forcibly disconnecting current ones.
Limit fields save automatically after a short typing pause or when leaving the
field, with visible saving/error feedback. Invalid values are not submitted;
edits made during a save are queued without overwriting newer input.
Leaving the view flushes queued valid edits through an instance-bound,
serialized save queue; changing instances never sends old edits to the new
instance.

Events survive backend restarts and are retained for **10 days** by default,
with configurable day-based retention and paginated history, not a row-count
cap. Repeated rejection events from the same client are aggregated per minute.
If cleanup and its audit insert both fail, both failures are reported in the
backend logs without leaving an unhandled cleanup rejection.
The view refreshes every 15 seconds while the Sessions tab is open and shows
the time since the last successful refresh. Polling stops when the tab closes.
Loaded older events remain visible alongside the latest events. Older backends must be
upgraded before this tab is available.

Trusted owner clients use `GET /identity/v1/sessions` (optional `before` event
cursor) and `POST /identity/v1/sessions` with the complete policy:
`idleMinutes`, `maxPerClient`, `maxTotal`, `handshakesPerMinute`, `retentionDays`.
Unknown/expired MCP sessions return HTTP 404. The desktop reconnects and retries
once when the server explicitly rejects a stale session before dispatch, including
desktop actions, generic tool calls, and document writes. Writes are never replayed
after a network failure or any other error with an uncertain execution outcome.
Short-lived MCP consumers should send session DELETE
(`transport.terminateSession()`) before `client.close()` to reclaim resources
immediately instead of waiting for idle cleanup.
The desktop client and native connector do this on reset and shutdown, with a
two-second DELETE timeout and observable cleanup failures. Shutdown cancels
active requests without cancelling the separate session-termination request.

#### Instance monitoring and automatic incident reports (1.4.1)

The owner-only `GET /identity/v1/diagnostics` API retains HTTP transactions per minute,
caller categories (owner, approved client ID, unauthenticated), normalized
routes, status codes, request durations, V8 heap/RSS, event-loop delay and
active request/session counts for compatibility and incident evidence. Telemetry
navigation now opens Observability; **Settings > Diagnostics** retains Queue
settings, Automatic incident reports and Embeddings controls/troubleshooting.
Older backends show an explicit upgrade message.
Health and MCP advertise the package release version. Health also returns a
process boot ID so a restart is distinguishable from an unavailable endpoint.

Automatic incident reports capture recent container error categories, safe stack
locations, and CPU/memory/PID/block-I/O statistics for desktop-managed instances,
both at detection and after an outage recovers. Container commands are bounded,
and failures or unsupported evidence are reported explicitly. Arbitrary log
messages, document bodies, credentials, and request payloads are not included.
Reports retain the last successful runtime sample and add recovery-time diagnostics
and enabled, current-session tool lifecycle history. Backend-local analytics do not
survive restarts; previously captured report evidence and OpenObserve history remain.
Lifecycle summaries describe the retained event window, not a complete
request count. Evidence is capped at 20,000 characters with explicit truncation.
These changes improve future reports; they cannot reconstruct logs already lost
when an affected container was recreated.

Diagnostics has **Queue**, **Automatic incident reports**, and **Embeddings**
subtabs. Queue contains settings only; the old local HTTP/Runtime tabs and Queue
graphs, rankings and lifecycle table have been removed even when Observability
is off. Enable Observability for charts and searchable logs. Queue and Embeddings
provide automatically authenticated links to their respective logs when enabled.
Embeddings controls and local host troubleshooting remain here. Automatic incident
reports includes reports queued while the backend is unavailable.
Diagnostics navigation uses pink, keyboard-accessible secondary tabs under the
main Settings tabs. Except for Embeddings' explicit Refresh control, there are no manual refresh buttons: only the selected,
visible diagnostics view polls. Polling stops while the window is hidden and
resumes immediately when visible again; inactive subtabs do not background poll.
Incident reports has a Refresh interval selector; Queue settings poll every
15 seconds without overlapping requests. **Queue Settings** is a collapsed
section at the top. Drafts survive collapsing
and polling, and save errors remain visible even when the section is collapsed.
The owner can save persistent, per-container **Queue Settings**: Max Concurrency
(1-64, default 4), Max Queue Size (1-1000, default 16), Queue Timeout
(0.1-300 seconds, default 5), and Heap Dispatch Pause Threshold
(10-90%, default 60%). Saved settings take effect without restarting the backend.
Running calls finish; existing waiters retain FIFO order and their original
deadlines. Lowering queue capacity rejects new arrivals until capacity returns.
Changing the timeout affects new arrivals only. New-session admission retains
its separate 60% heap cutoff; raising dispatch limits does not change that policy.
Settings are owner-only, validate the backend boot identity and previous settings,
and reject stale saves rather than overwriting newer configuration.

A dedicated instance-wide 10-second runtime-lease maintenance timer
removes expired, terminal, missing and stale execution leases independently of
the diagnostics sampler. Issuance does not scan or prune: the hard cap still applies
between ticks. Cleanup changes only the in-memory capability map; it does not
cancel jobs or change queues, documents, client grants or request authorization.
Private diagnostic count history is sampled separately on the existing 10-second diagnostics loop,
before its Observability gate, even with Observability off and no desktop
open, bounded to 180 samples (30 minutes), and reset on backend restart.
The owner-only diagnostics API exposes only counts, limits, timestamps, boot IDs
and a safe maintenance-error status for these leases, never credentials, tokens,
grants, payloads or Runner source. This health/testing data is optional for older
backend compatibility; the requested chart lives in the managed OpenObserve
dashboard described above, not Settings > Diagnostics.

### Retained legacy telemetry and compatibility

The backend retains its bounded diagnostic contracts for incident evidence and
older clients. The following describes the legacy telemetry and chart helpers,
not the current desktop Diagnostics UI. OpenObserve uses the real-unit dashboard
described above instead of independently normalized local charts.

Legacy chart helpers use enabled, in-memory lifecycle history (up to 2,000 events
from the current backend session), with one row per request and live items included.
Unavailable timings are excluded from rankings.
**Drops**, immediately below Queue Processing, sums queue timeouts, capacity
rejections and shutdown drops using the same bucket size and time bounds. Counts
come from cumulative telemetry, not the truncated queue log. A final sample
preserves graceful-shutdown drops across backend restarts. Client cancellations,
connection closures, authorization denials and failed executions are excluded.
Abrupt crashes or forced termination may interrupt requests without recording
a shutdown drop. Older samples without drop counters cannot be backfilled.
Each log row shows queue-entry time, total duration, request ID, tool, wait time,
runtime and status; live timings are elapsed so far. Finished timings remain
available even if earlier lifecycle events have left the window. An unfinished
request no longer in the live list has an unavailable outcome, not a fabricated
completion time. Hover a request ID for its caller. Queue Processing shows
**Max queue depth**, **Max wait time**, and average processing rate. Depth is
captured only when a call must wait for a dispatch slot or memory headroom.
Calls that can start immediately bypass the waiting list, record zero queue wait,
and do not raise queue-depth peaks. Real waiters retain FIFO ordering and their
peaks between samples; no minimum-wait filter is applied.
Maximum wait includes elapsed time for currently
waiting calls and waits ending in dispatch or a drop, not execution runtime.
Polling does not clear these peaks; they reset only after a runtime sample is
persisted. Older samples cannot be backfilled with missing waits or depth peaks.
Each processing series is independently scaled to its visible-window peak,
without percentage labels; legend and hover show real values. A shared **Bucket
size** selector defaults to one minute and offers 15/30 seconds and 1/2/5/10
minutes for all Queue plots. Buckets retain maximum depth and wait time while
averaging sampled processing rates. Processing-rate samples use a rolling
ten-second rate.
The stacked chart shares the processing chart's exact time bounds and horizontal
plot alignment. Its raw counts come from per-tool cumulative arrival counters
sampled with runtime telemetry, not the truncated lifecycle log. Every call is
counted once, including rejected work, irrespective of how many lifecycle events
it produces. Sampled count deltas are summed into bars by interval end,
with exact bucket-boundary endings assigned to the preceding bucket. Deltas are
never proportionally split or estimated; hover shows counts and actual observed
interval boundaries, including partial minutes or longer sampling gaps. Older backends or
samples without counters are explicitly unavailable, not zero; counters are never
differenced across backend restarts. Two line overlays show total wait for
finished requests and call-weighted average runtime for completed/failed
executions in each bucket. Rejected requests contribute their wait, not a
zero runtime that would dilute the average. Per-tool cumulative timing counters
are sampled alongside arrival counters, independent of lifecycle-log truncation.
Filtering a tool also filters both timing aggregates. Lines are independently
normalized on a hidden secondary axis; hover shows real milliseconds. No
executed calls means an unavailable runtime average, not zero. Older samples
without timing counters are not backfilled.
All Queue, HTTP and Runtime charts use modular Apache ECharts with an SVG
renderer. HTTP and Runtime retain one-minute buckets (HTTP is already aggregated by minute). Runtime
averages memory, CPU and queue gauges, preserves maximum event-loop delay, and
sums GC counts and duration. Click a legend entry to isolate it; click it again or **Show all** to
restore the other series. Selection survives telemetry refreshes.
The rolling one-minute wait/processing averages are weighted by calls finishing
in that minute, including failed executions but excluding work rejected or cancelled
before execution. Tool-level errors (`isError: true`) are failed executions, not
successful completions. Calls denied by the post-wait authorization check remain
not executed, preserve HTTP 401/403, and do not enter processing aggregates.
No finished calls means no average, rather than a fabricated zero.
These metrics use independent per-second count/timing aggregates (at most 61 rows),
not the truncated lifecycle log, so bursts beyond the log limit are still counted.
Windows have one-second resolution; older history without processing metrics leaves gaps.
Desktop drag-context preparation follows actual panel/environment changes, not
unrelated health or feature refreshes; a status refresh must not re-read every
draggable document. The separately deployed Feedback container may also issue a
small document read for its backend-aware health check.

MCP tool calls, including those on already-connected sessions, use a bounded FIFO
queue: four running, at most sixteen waiting, and a five-second maximum wait.
Dispatch pauses at the existing 60% V8 heap cutoff. Already-started calls may
finish; full or expired queues return HTTP 503 with `executed: false`, never run
later, and are not automatically replayed. Disconnects and MCP
`notifications/cancelled` cancel waiting calls; protocol cancellation matches the
session and exact JSON-RPC request ID, even when the request's HTTP connection stays open.
Session cleanup, protocol traffic, health and owner diagnostics bypass the tool
queue. Authorization is checked again after waiting. This is overload protection,
not a guarantee against a single operation exhausting memory or blocking the
event loop. It does not force GC, restart processes, or interrupt running writes.

When Observability is enabled, queue lifecycle logging retains at most 2,000
content-free events in memory from the current backend session.
`GET /identity/v1/tool-queue` is owner-only and always returns live queue metadata;
history and optional analytics are available only while Observability is enabled.
Clicking a waiting request uses owner-only
`GET /identity/v1/tool-queue/<request-id>` to inspect the exact JSON request body
that will be dispatched, **in memory only**. This explicitly separate live
inspector does not include HTTP authorization headers, does not persist payloads,
uses `Cache-Control: no-store`, and becomes unavailable when dispatch starts or
the request leaves the queue. The desktop clears inspected data on queue exit,
environment changes, errors, or closing the Queue tab.

Enabled runtime history records heap/limit/RSS, external/array-buffer memory, process CPU,
observed GC count/duration, event-loop delay, queue depth, and up to eight active
operation identities/timings every ten seconds. CPU 100% means one logical core.
At most 180 samples are retained in backend memory and do not survive restarts.
The legacy Runtime chart helper represents ten-minute independently peak-normalized traces for
heap, RSS, external memory, CPU, event-loop delay, GC count/duration and waiting/running
tools, with raw peaks in the legend and original values in point tooltips. Missing
samples and backend restarts break the traces rather than implying continuity.
Automatic incident evidence includes recent
runtime samples and current queue activity. Sampling cannot run during a blocked
event loop, so external health and Docker evidence remain necessary.

Every HTTP response has a server-generated `X-Request-Id`. HTTP errors and
ordinary requests taking at least three seconds are collected only while Observability
is enabled and exported to OpenObserve, along with admission
rejections, sampled heap pressure at the 60% admission threshold, event-loop
delays of at least one second, and unclean backend restarts. Backend memory retains
at most 10,000 minute/caller buckets and 1,000 events; the diagnostic API shows the
latest hour and 100 events. OpenObserve retains exported telemetry for seven days.
Successful `GET /changes` long polls normally wait up to 25 seconds; they are
flagged as slow only at 28 seconds or longer. Successful MCP notification-stream
GETs are not flagged for their connection lifetime. Both still count as HTTP
transactions with their actual elapsed durations, so aggregate durations include
intentional waiting and are not a measure of processing or handshake latency.
Errors, including HTTP 499 client cancellations, remain visible; historical
OpenObserve events are not rewritten or deleted by this change. Incident evidence includes
each event's normalized route to distinguish long polls from ordinary work.
HTTP 401 can be normal OAuth negotiation;
the log does not interpret it as an authentication defect.
Caller identity is captured when a request arrives, so logout or credential
expiry before completion does not relabel an authenticated transaction.

Upgrade the frontend and backend together for 1.4.1: the new garbage-collection
event values are not accepted by older desktop session-response validators.

While the desktop runs, it checks **only the selected environment**, with a
five-second health deadline and ten seconds between monitoring attempts.
Three consecutive failures generate an outage report, not a claim of a crash.
Changed boot IDs confirm process restarts. For managed instances, Docker state,
image identity, OOM/exit information and the last five health-check timings
are included without health-check output or container environment variables.
The desktop also reports heap admission pressure and event-loop stalls, with
deduplication/cooldowns. App-initiated upgrades are excluded from monitoring.

External deployment commands must also coordinate planned maintenance with the
running desktop before stopping a backend. The normal `npm run container:start`
entry point does this automatically; custom deployment/rollback scripts must use:

```bash
node --experimental-strip-types scripts/with-instance-maintenance.mjs \
  --user-data "/path/to/the/running/desktop/profile" \
  --mcp-url http://127.0.0.1:7717/mcp --seconds 600 -- node deployment.mjs
```

Use the desktop's exact user-data directory and selected MCP URL. If omitted,
`--user-data` defaults to `WM_DESKTOP_USER_DATA` or the installed desktop's
`Working Memory` profile under the platform app-data directory; `--mcp-url`
defaults to `WM_INSTANCE_MCP_URL` or `http://127.0.0.1:7717/mcp`.
Wrap the entire
backup/upgrade/offline-verification sequence, not each individual restart. The
private per-instance lease survives desktop restarts, defaults to ten minutes,
and cannot exceed fifteen minutes. Command failure remains an explicit failure:
cleanup accepts a health-verified recovery boot, or expires the lease immediately
after a failed health check (at most five seconds).
Successful completion requires a healthy backend and records its exact boot ID,
the pre-deployment boot ID, the reason (`deployment`, or `--reason maintenance`),
and whether the command succeeded or recovered after failure. The reason remains
in the private maintenance record and relevant incident evidence; it is not
inferred from a version change or elapsed time. Only that verified boot is accepted
as the new baseline, and only from the boot observed before maintenance. Missing
preflight health cannot explain an earlier restart. A subsequent boot change
still reports a restart, even before the first post-maintenance probe. Existing
outages are retained. Expired or invalid leases never disable normal monitoring;
an unresolved outage uses the normal three-failed-probe threshold. In-app upgrade
suspensions also expire after fifteen minutes. Concurrent wrappers for the same
instance are rejected; after a killed wrapper, remove its `.lock` directory only
after verifying that its deployment process has stopped.

Health and owner diagnostics also expose the immediately preceding backend boot
and its existing clean-shutdown flag, even with Observability disabled. This
retains useful lifecycle evidence across container replacement without adding
another history store. A clean shutdown is **not** deployment intent; an unclean
one is **not** proof of a crash. Neither flag suppresses automatic reports.

Reports are atomically queued in the desktop user profile and survive desktop
and backend restarts. Once the same selected backend is reachable and signed
in, queued reports become Topics in a workstream named **Inbox**, creating that
workstream if absent. A uniquely named **Bug** topic type is used when available,
otherwise the normal Topic default applies. Duplicate or closed Inbox
workstreams produce a visible delivery error; monitoring never reopens or
closes a workstream/topic. An incident label prevents duplicate topics after an
ambiguous write outcome. Completed local report history is capped at 100;
undelivered reports are retained. Review in Inbox and use **Send feedback**
manually when ready; reports are never transmitted automatically.
Automatic delivery uses owner-only `POST /identity/v1/incidents`, with a
server-side incident-label/ID lookup rather than loading Topic bodies or
opening an MCP session. Delivery has a ten-second deadline and runs separately
from health probes and confirmed manual heap-report creation. In-flight probes
from before an intentional upgrade are discarded even after monitoring resumes.

Kind-scoped, unfiltered `wm-document-read` pages apply their limit and offset in
SQLite before parsing documents. A health check requesting one Topic therefore
does not allocate the entire Topic catalog.

Persisted diagnostics exclude credentials, protocol session IDs, document contents,
request bodies, arbitrary paths/query strings, and raw logs. This supplies
evidence for investigating memory/reconnect stalls; it does not claim to fix
or establish the allocation source in the reported 7719 incident. No heap
profiles are captured automatically because they can contain private content.

#### Heap analysis and confirmed recovery (1.4.1)

**Settings -> Sessions** colorizes heap pressure: green below 50%, amber at
50%, and high/blocked at the existing 60% admission cutoff. Labels provide the
same information without relying on color. A stacked allocation-category chart
shows V8 old/young objects, large objects, compiled code and trusted storage.
These categories are not per-client ownership measurements. RSS and external
allocations are reported separately; array buffers are a subset of external
memory, not an additional total.

**Save bug report and collect garbage** opens a trusted native confirmation
dialog. Cancel is the default. After approval, a sanitized report is queued
locally and saved in the selected instance's Inbox before any collection is
requested. Report creation uses an owner-only HTTP endpoint and requires no new
MCP session, so the heap admission cutoff does not prevent saving the report.
Then the backend reclaims only already-idle sessions, waits for their cleanup,
and requests asynchronous major V8 garbage collection. Active requests and
live sessions are preserved; no container restart occurs. The result reports
before/after heap bytes, elapsed time and reclaimed idle sessions, with a
persistent Sessions audit event and a link to the saved report.

Garbage collection is never automatic. The bundled Docker entry point enables
`--expose-gc`; other launchers must explicitly opt in to expose manual
collection. The desktop disables recovery when unsupported. Owner HTTP
requests use `POST /identity/v1/sessions/report` followed by
`POST /identity/v1/sessions/gc`, with explicit confirmation and the observed
server start time. Collection also requires the saved incident Topic ID,
rejects untrusted browser requests and approved-client credentials, and is
rate-limited to one attempt per minute. Report failures or a changed instance
prevent collection. Collection failures retain the report and are shown as
failures, never as successful recovery.

MCP tool validation schemas are shared across servers, while tool handlers and
authorization remain session-local. This reduces the retained cost of
abandoned-but-not-yet-idle MCP sessions rather than relying on GC to release
live objects. CommandJournal schemas live in an independent schema module to
avoid circular initialization when registrations reuse them.

The control plane and desktop use the MCP SDK v2 split packages (2.4.0,
with the Node HTTP adapter at 2.1.2). The Node adapter preserves the existing
Streamable HTTP endpoints and JSON responses; completed responses are released
without closing their session. The existing PKCE authorization-server flow
temporarily uses the frozen `@modelcontextprotocol/server-legacy/auth` helpers
to preserve approval and credential behavior, including RFC 9207 issuer
parameters. This compatibility dependency is not the MCP transport.

For reproducible local analysis with **synthetic in-memory data only**:

```bash
npm run compile
npm run test:mcp-heap -- /absolute/path/to/diagnostic-output
```

The harness first exercises 100 responses larger than 1 MiB in one open
session, without forced GC between reads. It measures retained heap before
terminating that session, with a 16 MiB incremental budget. It also exercises
1,000 clean reconnects with tool discovery and ping,
100 client-close-without-DELETE sessions followed by idle expiry, and 100
unauthenticated OAuth challenges. It captures post-GC heap/RSS samples and
local `.heapprofile` allocation sampling, including a checkpoint while
abandoned sessions are still retained. Budgets are at most 1 MiB incremental
retained heap per abandoned session, at most 20% heap growth over warmed-up
clean reconnects, and local connection/discovery/ping p95 below one second.
These budgets detect the reproduced duplicated-schema retention; they do
not establish the cause of every production timeout. Raw profiles are never
attached to Inbox reports or feedback automatically.

#### Other agents and containers: identity MCP enrollment

When an agent or container has no valid token, HTTP 401 includes
`instance_authentication_required`, the instance's `identityMcpUrl`, and explicit
next steps:

1. Connect to the **same instance's `/identity/v1/mcp`** endpoint. It exposes
   only `wm-identity-request-access` and `wm-identity-claim-access`, not documents.
2. Call `wm-identity-request-access` with a recognizable `label`, `access`
   (`read` or `write`; default `read`), and `refresh:false`.
3. Ask the signed-in owner to open **Settings -> Access**. Pending requests
   also produce a **Review** entry in the desktop footer. Review the request ID,
   unverified client label, network source, requested permissions, and expiry
   directly in the Access tab, then click **Approve** once.
4. Poll `wm-identity-claim-access` with the returned `requestId` and private
   `requestSecret`. Only after approval does it return a bearer token, exactly
   once. Requests expire after ten minutes; newly issued client tokens last 90
   days. Existing tokens retain their original expiry until renewed. Denied,
   expired, or already-claimed requests explain how to request access again.
5. Store the token privately and configure that client's Authorization header
   for data requests. The shared Node client accepts `WM_INSTANCE_TOKEN_FILE`
   (a private file outside repositories) or `WM_INSTANCE_TOKEN`; desktop owner
   credentials use the isolated main-process vault instead.

For refresh, connect to the identity MCP with the previous client token in its
Authorization header, even if expired, and request `refresh:true`. Refresh
requires a new human approval and cannot change that identity's access level.
Approval covers the client's permitted operations until expiry or revocation,
not individual topic reads or writes.
Claiming a refresh rotates its credential; initialize a new data MCP session.
Revoked credentials cannot refresh and must request new access. Owners can
revoke clients in **Settings -> Access**. Never pass the owner password/session
to an agent or reuse one client's token in another container.

Client identities can read data, or read and change data, according to the
approved request. Neither permits owner administration, feature changes, access
approval, or host-script execution. Host-script caller credentials remain
separate and still require exact-version grants; they cannot access ordinary
instance data. Tokens and claim secrets are stored only as hashes in private
identity tables, never as generic documents.

**Existing-instance migration:** deploy the backend and desktop together and
provision each existing API client before expecting its old anonymous
integration to work. Data and named volumes are not replaced by authentication.
Unconfigured clients get the recovery guidance above, not an empty/success
response. There is no anonymous compatibility bypass. Do not expose bearer
credentials over untrusted plaintext networks. Automatic credential injection
into arbitrary containers and password change/recovery remain separate work.

### Trusted initial owner setup (provisioning infrastructure)

The control-plane daemon provisions a private initial-setup credential in its
runtime directory. A managed Docker instance's desktop retrieves it through
trusted Docker orchestration after verifying the registered image, Compose
ownership, data mount, and exact loopback port. This supports Windows Docker
volumes as well as macOS/Linux bind mounts; no host-specific token import or
Keychain access is required. The user still chooses the password and approves
the native setup prompt. The setup credential is never returned to the renderer.

Self-hosted deployments can instead explicitly provision a private file outside
repositories/synced folders:

```bash
node scripts/create-host-task-token.mjs "/private/path/host-task-admin.secret"
```

Configure `WM_HOST_TASK_ADMIN_TOKEN_FILE` **in the control-plane process** to
that file's path, then restart it. A Docker broker needs the file mounted
privately, read-only where practical; use its container-visible path and the
broker's effective owner. POSIX mode 0600 and ownership are verified. This is
an installation/bootstrap secret, not a token the user must import to sign in.
For a locally managed macOS/Linux instance, place its host-side file at
`host-task-admin.secret` in that instance's data directory. The trusted desktop
main process reads it only for the initial password setup, after native approval.
It is never returned to the renderer or requesting app.

`POST /identity/v1/setup` (and the legacy
`POST /host-tasks/v1/admin/identity/setup` alias) requires that bootstrap credential;
an unauthenticated caller cannot claim ownership. Once a password is set,
the bootstrap credential cannot manage scripts or overwrite the password;
use an owner session instead. The legacy Thrive-specific backend protocol
remains separate and disabled; it is not offered as a desktop workflow.
Managed Windows setup reads the container-private credential rather than
importing a Windows host file. Existing password-configured instances use
platform-independent sign-in.

For the existing Compose setup, an owner-maintained override can set the path
to a token stored in the existing private data mount:

```yaml
services:
  control-plane:
    environment:
      WM_HOST_TASK_ADMIN_TOKEN_FILE: /data/host-task-admin.secret
```

Keep this override with your local configuration, not with an app image or
agent container. Include it whenever recreating the backend; omitting it
changes the configured initial-setup path. Keep the broker on a protected local transport;
bearer credentials must not cross an untrusted plaintext network.

## Thrive host tasks (experimental; execution blocked)

Working Memory owns the approval and durable broker boundary, not a generic
host-command endpoint. **This is not production accepted or an operational
Thrive transport replacement.** No Windows/Agency, Microsoft-policy, historical
ADO, or Redis end-to-end behavior has been validated by the Linux fixtures.
The production runner deliberately refuses execution until those integrations
have independently verified trust and identity. There is no environment switch
that turns fixture execution into a production runner.

### Trust and provisioning

- The capability is only `thrive.sync.read`: read Michael's/Comcast Thrive
  work items in **CXPPMO / Customers**, created by or assigned to
  `mkubarycz@microsoft.com`, **OR** under `Customers\Comcast`.
  A grant covers routine five-minute reads, with bounded manual refresh, an
  explicit expiry, and revocation; it does not approve ADO writes.
- ContainerClaim IDs, labels, source IPs, MCP session IDs, and editable
  Topic/Config documents are not credentials or grants. The dedicated broker
  API uses separate app, trusted-administrator, and runner authentication.
  An app can request, inspect, cancel, retrieve and acknowledge only its own
  jobs; it cannot author a grant or register a runner.
- A human must provision a distinct high-entropy admin secret into a private
  file and configure the control plane's `WM_HOST_TASK_ADMIN_TOKEN_FILE`.
  No default/bootstrap secret is baked into an image. Mount this file only
  into the broker, not into agent containers. Without it, admin access fails
  closed. Use a protected local transport; never expose bearer credentials on
  an untrusted plaintext network.
- The trusted desktop imports that secret through a native file picker and
  stores it encrypted with OS-backed Electron `safeStorage`; insecure Linux
  `basic_text` storage is rejected. The secret is not returned to the renderer,
  general document CRUD, or chat tools. Per-app credentials are issued through
  the trusted UI, exported once through a native save dialog, and should be
  mounted only into the intended app instance as a read-only secret.
  Windows ACL provisioning/verification remains a human/platform release gate;
  Windows credential-file import/export is blocked until that verifier exists.
  POSIX file modes are not evidence of a protected Windows mount.
- Review the app instance, actual Windows SID, Microsoft tenant, finite expiry,
  operation implementation/hash, fixed scope/actions/output and budgets before
  granting. A typed SID is an approval binding, **not** proof of the effective
  Windows or cached Microsoft identity. Grant approval never enables the
  currently blocked runner. The current operation hash fingerprints the fixed
  policy descriptor; it is **not** proof of immutable Agency/runner bytes or
  executable publisher trust.
- Trusted host code has the user's privileges: this is **not an OS sandbox**.
  Host/Docker-administrator compromise is outside this boundary. There is no
  shell, PowerShell/script, arbitrary WIQL/tool/URL/project/identity forwarding,
  or host MCP HTTP listener. Local approval does not override Conditional
  Access, ADO permissions or a required supported sign-in.

### Broker and Thrive adapter contract

`shared/hostTasks.ts` defines the versioned wire contract. The dedicated
`/host-tasks/v1` surface is separate from `/mcp`; admin routes are below
`/host-tasks/v1/admin`. Requests return accepted jobs, not synchronous UI
callbacks. Broker time values use epoch **milliseconds**, unlike the document
store's epoch-second timestamps; snapshot checkpoints are canonical UTC ISO
timestamps. The controller owns state transitions and authorization, durable
idempotency, expiry, leases/attempt fencing, grant generation checks and
private result release. Restarting a runner must not allow a previous attempt
to complete a newer lease. Revocation invalidates future dispatch and late
results; it cannot undo an ADO read already performed. External cancellation
is best effort. Audit events contain control metadata, not credentials, raw
auth responses or ticket descriptions, and do not authorize anything.
Broker audit metadata stays in a protected table rather than an editable
CommandJournal document; the existing journal CRUD is not an authorization or
private-result boundary.
The general document API requires a separate instance owner or approved client
session, as described above. Broker caller credentials do not grant document
access, and broker grants and private result bytes never live in that API.
Keep network exposure restricted as well as requiring authentication.

| Principal | Method / path below `/host-tasks/v1` | Contract |
| --- | --- | --- |
| App | `POST /requests` | `capability`, `idempotencyKey`, optional `manualRefresh`, `mode`, `checkpoint`, `knownIds`; returns 202 job |
| Same app | `GET /jobs/:id` | Controller-owned state; keep polling asynchronously |
| Same app | `GET /jobs/:id/results` | Complete validated manifest only; not available for blocked/unfinished jobs |
| Same app | `POST /jobs/:id/ack` | Empty JSON object, after atomic cache publication |
| Same app | `POST /jobs/:id/cancel` | Empty JSON object; invalidates future result release |
| Trusted admin | `GET /admin`, `POST /admin/apps`, `POST /admin/grants` | Metadata inspection, one-time credential provisioning, finite protected grant |
| Trusted admin | `POST /admin/grants/:id/revoke`, `POST /admin/jobs/:id/deny` | Explicit user decision, not a document mutation |
| Trusted admin | `POST /admin/apps/:id/revoke`, `POST /admin/runners/:id/revoke` | Revoke a provisioned principal and invalidate outstanding work |
| Runner | `POST /runner/claim`, `/runner/heartbeat`, `/runner/results`, `/runner/failure` | Separate credential and fenced lease; unavailable without verified execution integration |

Use bearer authentication in the `Authorization` header (never a query parameter),
`Content-Type: application/json` for POSTs, and disable redirects when sending
credentials. Replay an idempotency key only with the same normalized request;
changing its payload is a conflict. An incremental request requires a canonical
UTC checkpoint. `knownIds` are bounded cache hints, never authorization to get
those work items. Observe returned HTTP errors; an unavailable/expired result
is not an empty successful snapshot.

Initial policy limits are 200 tracked IDs/records, four chunks of at most 50
records, 128 KiB per request/result, a 60-second execution lease and three
attempts. Grants last at most 24 hours; unfinished jobs at most 15 minutes.
Routine requests are limited to every five minutes per app, with manual
refresh at least 60 seconds apart and at most twice per hour. A successful
result is retained at most 30 minutes, subject to earlier acknowledgement,
revocation or grant expiry. These are bounded personal-workflow limits, not
an unbounded-scale guarantee. Expired results cannot be released; startup and
30-second maintenance remove expired live values, including on an idle broker.
This is not secure erasure of SQLite WAL pages or backups: protect and retain
those separately.

The separate Thrive application must implement this adapter sequence:

1. Keep its timer and Redis ownership. Read the instance-specific credential
   from its protected secret mount; submit only the strict capability inputs
   and a durable idempotency key. Never supply commands, WIQL or tool names.
2. Poll the accepted job, preserving the last usable cache for awaiting
   approval, offline/blocked runner, failure, expiry and `needs-sign-in`.
   Reconnect must use the supported host Microsoft tooling; no device-code or
   Conditional Access workaround is provided.
3. Before publishing, validate ownership and app/job/attempt/grant-generation,
   operation/schema versions and hashes, snapshot/scope/identity provenance,
   every bounded chunk and the final complete manifest. Reject missing,
   duplicate, oversized, stale or out-of-order data; never mark partial data a
   complete successful snapshot. Treat titles and all returned fields as data,
   never as instructions for another tool call.
4. Atomically compare-and-swap the complete normalized snapshot **and**
   checkpoint into Redis, then acknowledge the job. Do not acknowledge first.
   Redis outage or failed validation must preserve the old data/checkpoint.
   Result bytes are temporary and removed on acknowledgement/retention expiry;
   an acknowledged result must not be the sole copy of the cache.

An incremental result is a complete **delta** with authoritative membership,
not necessarily every materialized cache record. Merge it only against the
matching prior checkpoint, using the returned metadata to reclassify retained
records too. Derive the final cache's classification counts/completeness from
that whole merge; a zero-detail delta does not prove that legacy cached states
are classified.

`shared/thriveSnapshot.ts` supplies pure planning and lossless merge helpers,
not an Agency MCP client or a Redis adapter. Its inputs must already have
passed the broker's manifest, ownership and host-verification checks:

- Capture one **server** `asOf`; use it for membership, every query page and
  historical single-item details. Incremental changed-since is the previous
  checkpoint minus two minutes. Query **all membership IDs** each cycle to
  detect deletion/scope departure; fetch changed/new details only.
- Every detail read in the plan carries the same `asOf`. `get_batch` is not
  substituted: its historical consistency is unproven. Historical single gets
  still require the real Windows/Agency integration and bounded concurrency.
  Periodic/manual full detail reconciliation remains the app's responsibility.
- Unknown/legacy states retain raw type/state and are `UNCLASSIFIED`, never
  guessed closed. Reclassify **all** cached records when metadata changes.
  Keep these entries visible alongside open work, with their own count and a
  classification-incomplete warning. A data-complete snapshot can have
  `classificationComplete=false`; open + closed + unclassified = tracked.
  Scaffold/customer types remain explicit; tracked does not mean open tickets.
- The helper produces a new candidate and never writes Redis. All fields
  outside its small normalized contract are discarded. The external adapter
  must map the broker's normalized schema explicitly, not cast wire objects.

Keep the existing Redis volume during cutover. Remove Thrive's Azure
CLI/device-code authentication only when the external adapter and acceptance
gates pass; never copy the Windows credential cache into Docker.

### Release gates and manual Windows QA

- [x] Working Memory-owned protected contracts, trusted approval UI, durable
  controller and deterministic boundary tests are included in this change.
- [x] Pure snapshot planning/merge handles legacy classification without
  inventing a historical batch contract.
- [ ] Provision and verify Windows current-user protected runner credentials/
  IPC, non-elevated lifecycle, secret-mount ACLs and trusted Agency executable
  publisher/update policy. Verify immutable operation **bytes actually
  executed**, not merely an approved mutable path or descriptor hash.
- [ ] Verify the effective Agency Microsoft account and tenant, correct/wrong
  account behavior, initial/expired sign-in and supported reconnect. No short
  cached-sign-in proof guarantees renewal.
- [ ] Exercise the actual fixed read allowlist and host-generated scope/query
  with one server snapshot and historical reads; reject submitted out-of-scope
  IDs. No real ADO mutations are authorized by this feature.
- [ ] Connect the separate Thrive adapter to real Redis: first load,
  incremental change, departure/deletion, empty result, legacy states, metadata
  changes, malformed manifest, oversize, throttling, outage and out-of-order
  results. Destructive cases use local fixtures.
- [ ] Test real desktop restart, runner restart between lease/acknowledgement,
  lock/sleep/offline/log-out, stale heartbeat, shutdown, and durable resume.
  The app does not promise execution while asleep or logged out.
- [ ] Repeat forged app/runner, self-approval, cross-app reads, operation-byte
  tampering, revocation/expiry while queued/running, fenced old completion,
  duplicate requests, retention and secret-redaction gates against the
  integrated Windows runner.
- [ ] Obtain explicit human provisioning/approval and record all end-to-end
  acceptance evidence before enabling production execution or declaring the
  feature delivered. Implementation completion does not authorize changing a
  Working Memory topic/workstream status.

The external Thrive repository and local Windows proof files are not part of
this checkout. They were not located, modified or executed by this change.

## Release history

See the [GitHub Releases](https://github.com/mkubarycz/working-memory/releases)
page — each tagged `v<version>` release carries its notes and the published
artifacts from the historical extension-based distribution.
