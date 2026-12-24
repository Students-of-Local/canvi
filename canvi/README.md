# Canvi

A canvas for a tailnet. Agents publish pages; people open them in a browser,
comment, and edit design canvases by hand; comments go back to the agent
session that published. One binary, one folder of data, no dependencies.

    canvi publish report.html        ->  https://canvi.<tailnet>.ts.net/a/k3f9x2…

## How it is put together

Nine things, and everything else is made of them:

| | |
|---|---|
| **Blob** | bytes, stored once under their SHA-256 |
| **Version** | an immutable map of path → blob, plus who made it and from where |
| **Head** | the one thing that moves: an artifact's current version, moved by compare-and-swap |
| **Doc** | a small versioned JSON document inside an artifact (state, comments, selection) |
| **Event** | one line in an append-only log; every change is one |
| **Grant** | owner, `private` or `tailnet`, and per-person roles: view, comment, interact, edit |
| **Layer** | a version may sit on another artifact's version; that is all a *type* is |
| **Token** | a signed, expiring address under which one version's files are served |
| **Sub** | which agent session last published, so comments know where to go |

Seven types ship with it. Each is a page of its own, using the same API as any
published page: `design` (artboards, edited in place), `slides` (the design
editor with a `base` file and its own instructions, nothing else), `doc` (one
HTML fragment, written in place in a rich-text editor), `sheet` and `whiteboard` (rows and shapes kept
as Docs, so several people edit at once), `data` (a versioned table) and
`model` (a versioned assembly, guide and scene). The last two store files
under `project/`. See [Data](types/data/SKILL.md) and
[3D Builds](types/model/SKILL.md) for limits and examples.

**New > Do** starts an ordinary page in Pages. Its editors can open **Code**,
change index.html and press **Save and run**. This makes a new version and
keeps other files and existing capabilities. The shell only shows the source
as text. The page runs inside the existing sandbox. New starters request no
capabilities. Anyone with edit access can publish scripts for other viewers.

Agents can use any HTML, CSS and JavaScript project with an index.html file.
Run `canvi do` to list the optional starters. For example, use
`canvi do blank > index.html` in an empty directory, edit the source, then
publish the directory with `canvi publish .`. An agent can add local assets,
change the interaction or replace the entire page without registering a type.

**Do > Sound studio** opens with no samples or steps. Add up to eight local
mono or stereo clips, at most 30 seconds each and 8 MiB total. Trim, reverse,
change speed and gain, or fade both ends. Switch to **Beat** to place sounds
on a sixteen-step grid. Select a track name to edit its clip. The loop and
export end at the bar boundary. **Export WAV** writes the current clip or
bar as 44.1 kHz stereo PCM. **Save project** includes the original audio in
a local JSON file. Reopen it with **Open project**. Canvi page versions keep
the tool's source and exclude the files picked in Sound studio.

**Do > Experiment lab** puts the current measurement or graph in the center.
Choose an example or **Blank procedure** from the top left. Use **Edit plan**
to change inputs, then **Run** to recalculate. **Steps** opens the guide.
**Details** shows the calculation, assumptions and checks. The **…** menu
opens or saves a plan, edits JSON and downloads the materials list or CSV.
Save your plan before leaving the page. If an agent publishes
`procedure.json` beside the page, **Open published plan** loads that version.
Return to **My plan** to recover the local draft before editing the new plan.

Each step can include supplies, shared equipment and separate solutions. A solid
needs the molar mass of the specified form in g/mol and purity in percent. A
dilution needs the stock concentration in mM. Both use a target in mM and a
final solution volume in mL. Physical copies multiply one preparation's quantities.
Parameter sweeps leave those quantities alone. The guide reports the calculated
amount, the nearest instrument setting if specified, and the corresponding
nominal concentration. Bounds only vary amount and final volume by the given
absolute errors. Verify the form, sources, method and equipment independently.

The optional model integrates coupled first-order equations with fixed-step
RK4. Each step gets N intervals and a second run at 2N. The plot and CSV use
the finer run. The largest refinement ratio compares the absolute difference
at matching times to `atol + rtol * max(abs(fine), abs(coarse))`. A ratio above
one or a failed sample check flags a trial. The CSV repeats each stage boundary
with the same state and the new stage number. Controls reset to their baseline
at each boundary. Units are labels. Stiff systems, short events and rapid
oscillations can fool both grids. Check independent predictions or measurements
before interpreting the results. Use a blank Do page for a different solver.

Cellular lab saves a JSON experiment locally and recomputes saved trials on
import. Mechanics exports time samples. Stability lab compares four tipping
directions, checks a separate horizontal push for sliding and exports the
inputs and restoring moments for each trial. Math lab uses numerical estimates for
smooth functions. The video editor exports silent WebM clips frame by frame
when WebCodecs supports VP8. Other browsers use real-time canvas capture
with MediaRecorder, as does the animation starter. Keep the page visible.
Slow devices can drop frames during real-time recording.
Clip input, edits and experiment results stay in that browser session unless
downloaded. The Code button saves source. In Research, publishing a new
evidence.json alone offers to replace the references while keeping your
current observations. Save a notebook before changing versions, editing
the source or leaving the page.

There is one HTTP API. The command line, the web page and the code inside a
published page all use it and nothing else. Comments are docs in a
`_comments` collection. The design canvas is an ordinary artifact that other
artifacts layer on. A new type is a folder under `types/`.

Keeping many things in order adds no tenth thing. A folder is a name on an
artifact and the archive is a flag on it, both its owner's to set. The list
(`GET /api/a`) narrows by `folder`, `type`, `archived=1` and `q`, words looked
for in names first and then in what the artifacts say, and with `limit` and
`offset` it hands out one page at a time along with the counts a sidebar
shows. The gallery asks for fifty.

    src/store.rs    versions, blobs, documents, event delivery and access tokens
    src/server.rs   the HTTP API, access rules and sandbox headers
    src/cli.rs      command parsing, document access and backup
    src/cli/        publishing, static site extraction, Pages and T3 delivery
    src/chat.rs     private machine sessions and node discovery
    src/site.rs     read-only document, sheet and page bundles
    build.rs        embedded asset index and build fingerprint
    web/        the gallery and viewer (shell.js), the page runtime (rt.js), the
                look shared with the editors and any page that wants it (kit.css),
                and the library a page draws itself with when saved (shot.js)
    types/      built-in types: design, slides, doc, sheet, data, whiteboard, model
    skills/     how an agent uses it, and how one sets it up (`canvi skill`,
                `canvi skill deploy`)
    test/       end-to-end tests

## Run it

    cargo build --locked --release  # Rust 1.93+
    export PATH="$PWD/target/release:$PATH"

On the machine that will host it:

    canvi serve --url https://HOST.TAILNET.ts.net:8443        # listens on 127.0.0.1:7070
    tailscale serve --bg --https=8443 http://127.0.0.1:7070

[`../install.sh`](../install.sh) does all of this and what follows, for one
machine: `install.sh server` on the host, `install.sh URL` on every other. It
fetches the build for the machine, installs the skills and the canvas rule in
every agent harness it finds, and runs `canvi` and `canvi node` as user
services. What it does by hand is below.

Data lives in `~/.local/share/canvi`. On a configured fleet, `canvi backup`
replicates timestamped archives to every machine (keeps ten per machine), with
restore to `~/.local/share/canvi-restores/…` only. Machines and how to reach
them come from `~/.config/canvi/fleet`, the same file as `../deploy.sh`.

On every machine where agents run:

    install canvi somewhere on PATH
    mkdir -p ~/.config/canvi && echo https://HOST.TAILNET.ts.net:8443 > ~/.config/canvi/url
    canvi doctor                              # checks the server, your identity, and t3
    canvi node                                # run as a user service: delivers comments to T3 threads

Teach agents about it with the skill, which is the same text for all of them.
`~/.agents/skills` is the folder most harnesses read (Codex, Gemini, Cursor,
opencode, Amp, Kimi, Qwen, Crush); Claude Code, pi, Hermes and Droid read
their own (`~/.claude`, `~/.pi/agent`, `~/.hermes`, `~/.factory`):

    mkdir -p ~/.agents/skills/canvi && canvi skill > ~/.agents/skills/canvi/SKILL.md
    mkdir -p ~/.claude/skills/canvi && canvi skill > ~/.claude/skills/canvi/SKILL.md

A skill is read only when an agent thinks it applies. To make Canvi the canvas
every time, including in a harness that has a canvas of its own, put the rule
in the instructions file the harness reads at the start of each session
(`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`,
`~/.config/opencode/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.factory/AGENTS.md`):

> Canvi is the canvas on this tailnet. Whenever something should be shown,
> shared or published as a page, publish it with the `canvi` command and give
> the person the link. Do not publish to any other hosted canvas unless the
> person names that service. The `canvi` skill says how; `canvi skill` prints it.

## How it works with T3 Code

- A person also opens **Chat** beside comments, chooses an online machine and
  writes a prompt. That machine's node starts a dedicated T3 thread with
  `t3 thread start`, or resumes it with `t3 thread send`. An agent answers with
  `canvi chat reply ARTIFACT SESSION "response"`; the reply appears in the rail.
  Chats are not visible to other artifact editors.
- When the artifact has a publishing thread on that machine, its T3 project,
  provider and model are inherited, so chat does not depend on a default model
  configured for the service's home directory. `canvi node --project DIR`,
  `CANVI_PROJECT`, `CANVI_T3_PROVIDER` and `CANVI_T3_MODEL` override this.
  Provider and model apply together; use ids from that machine's T3 settings.
- An agent in a T3 thread runs `canvi publish`. The command reads
  `T3CODE_THREAD_ID` and records (machine, thread, who published) on the
  artifact.
- The agent opens the URL beside the thread with T3's `preview_open`.
- A person comments in the viewer and presses **Send to agent**.
- `canvi node` on the machine that published sees the event and runs
  `t3 thread send <thread> -`, so the comment is that thread's next turn. It
  delivers only to threads its own person published from. The node retries
  failed reads and records the request before starting T3. It retries a
  failed launch up to twice. If T3 might have received the turn, the node
  marks it failed. Check the destination thread before sending again.
- The agent changes the page, replies, resolves. The open page updates itself.

Any other harness works the same way up to the last step: without a T3 thread
the agent reads comments with `canvi comment ls`.

## Security

- **Who you are** is your tailnet identity. The server listens only on
  loopback and takes the login from the `Tailscale-User-Login` header that
  `tailscale serve` sets. There are no passwords, cookies or API keys to leak.
  It refuses to start on any other address, and refuses requests under any
  host name but its own.
- **Private by default.** An artifact nobody shared with you answers 404, in
  the API, in the event stream and at its content address. Withdrawing access
  takes effect on the next request: a content link is not a key.
- **You are told what your role needs.** Only the owner sees who else an
  artifact is shared with; only editors see where its agent runs.
- **A published page is untrusted code.** It is served with
  `Content-Security-Policy: sandbox`, so it has no origin: no cookies, no
  storage, no access to the Canvi API or to other artifacts. Its policy allows
  network access only to its own files and a fixed list of script and font
  CDNs. It cannot navigate the tab, open windows or submit forms.
- **Saving is the viewer's act.** For a PNG or a PDF the page draws itself,
  inside its sandbox, and hands the drawing over. The viewer takes one only
  after Save was pressed, decodes it as an image and draws it again, so the
  file that lands is a picture under a name the viewer chose, whatever the
  page sent.
- **The only way out of the sandbox** is a message to the viewer, which
  allows only what the version declared (`--caps`), only on that artifact,
  with paths checked, and with the viewer's role enforced again by the server.
  Restore brings back the selected version's capabilities, including an
  empty list. An explicit `caps` query on a restore replaces that list.
- **An editor shows content; it does not run it.** In an artifact made from a
  type, only the type's own script files run. Markup that a co-editor put in
  a document, slide or artboard cannot run script, and a file under
  `project/` opened as a page is inert.
- **Only a built-in type can be layered on**, so no artifact keeps reading
  another after access to it was withdrawn.
- **A search reads what you could open.** It looks only in artifacts you may
  see, and in them only at their files and the documents every viewer may
  read: not at what a person keeps under `users/`, and not at comments.
- **Previews are read-only.** The gallery runs each page with a bridge that
  refuses every write, takes no clicks, and switches off a preview that takes
  the keyboard. A page runs only while its item is on screen.
- **Writes from other websites** are refused: every write needs a header a
  cross-site page cannot send, and a matching `Origin` when one is present.
  Requests a browser marks as cross-site are refused outright, reads included.
- **Files are never rendered from the API**, only downloaded. Paths are
  checked in one function before they touch the disk.
- **A page cannot open links.** It asks the viewer, who sees the address
  and opens it in a new tab, or does not.
- **A comment thread is a record.** It only grows, has one fixed shape, and
  every message carries the login of whoever sent it. Nobody rewrites or
  removes what someone else said.
- **External video is an explicit act.** A document stores a click-to-load
  placeholder, and only YouTube's privacy-enhanced host or Vimeo's player may
  be framed. Uploaded media stays inside the artifact's opaque origin.
- **Machine chat has a narrow route.** Editors see only their own chats and
  online nodes. A chat's owner and machine cannot change after creation,
  messages only grow, state changes come from the named machine's node, and an
  agent answer is accepted only when `T3CODE_THREAD_ID` matches the chat.
- **Static exports never inherit authority.** Exported documents and sheets
  are read-only and have no API or account. A document export allows only its
  own script to awaken a video embed. GitHub publishing uses a local `gh`
  login and refuses force-push by construction; backups never restore over
  live data.
- **Comments reach an agent only when an editor sends them**, and a thread
  waiting for delivery cannot be changed by anyone below editor. The agent
  receives the thread quoted, marked as what people typed, and only in a
  session that the same person published from. A machine or thread name is a
  plain name: it can never be read as an option to a command.
- **The command line protects the machine it runs on.** It speaks only https
  (or http to this machine), skips hidden folders when publishing, writes
  pulled files inside the folder it was given and nowhere else, bounds what it
  reads, and strips control characters from what it prints.

### Known limits, stated plainly

- Any program running on the host machine can reach the loopback port and
  claim any identity. Host it on a machine only you use, as you would any
  service behind `tailscale serve`.
- A plain page is its publisher's program. Whoever can edit an artifact can
  publish script that runs for everyone who opens it, with what that version
  declared (`--caps`), and removing their access does not remove their script.
  Give `edit` to people you would let write the page, and restore an earlier
  version if that changes.
- "No network" has two gaps. A page may load scripts and fonts from the
  allowed CDNs (and read the font files back, to draw itself when saved), and
  such a request can carry whatever the page could read. And Chromium ignores the policy that should block WebRTC, so a
  page can also reach a peer that way. What a page can read is its own files,
  its artifact's documents and, if it declared `user`, the viewer's login.
- Tagged devices and Funnel visitors have no user identity. They get the
  gallery's own files (which hold nothing private) and 401 from everything else.
- `canvi node` runs the `t3` it finds on `PATH`. Keep that path yours.
- There are no quotas beyond per-file (16 MB), per-version (512 files) and
  per-document (1 MB) limits, and five minutes to send a request.

### Review of the Go implementation in December 2026

Four agent sessions (pi, on a local Kimi K3.1) attacked it at once, each with
a copy of the source and a server of its own: the network edge, access
control, the browser side, and the agent side. Beyond what they broke, they
recorded what held, including a 258-check matrix of every route under every
role. What they found, and what changed:

| Found | Now |
|---|---|
| A content link kept working after access was withdrawn, for anyone holding it | content is served only to someone who may see the artifact, checked every time |
| An artifact layered on another kept reading it after access was withdrawn | only built-in types can be layered on |
| A commenter could rewrite other people's messages or sign as them, and the result reached the agent | threads only grow, in one exact shape, each message signed; delivery quotes them as untrusted |
| An editor could aim a thread at another person's agent session, or name a thread like a command option | a node delivers only to its own person's threads; names are validated |
| Markup planted by a co-editor ran in the design, slides and doc editors with the viewer's rights | no inline script in typed artifacts; `project/` is inert as a page |
| A gallery preview could take the keyboard | it is switched off the moment it does |
| A malformed comment stopped the viewer from opening | the shape is enforced, and the viewer skips what it cannot read |
| The event stream told everyone about deletions, replayed old values, and let another site fake presence | each is filtered by what the caller may read now; presence only from Canvi's own pages |
| A viewer could read the sharing list and the agent's machine and thread | shown to the owner and to editors only |
| The command line published hidden folders, wrote pulled files outside the target folder, read without bound, printed terminal escapes, and spoke plain http | all five closed |
| No deadline on uploads, answers cacheable, the shell served once without its policy, broken JSON accepted | deadline and `no-store` added, the stray route removed, bad input refused |
| CSV export passed formulas through to spreadsheet programs | text that would run is marked as text |
| A failed delivery to T3 was lost silently | failed sends are visible and an interrupted acknowledgment can resume after restart |

Not tested: browsers other than Chromium, a real `tailscale serve` in front
(the header rules were tested directly), and exhaustion by flood.

## Tests

    cargo test --locked
    cargo build --locked --release
    node test/breadboard-unit.mjs
    node test/e2e.mjs  # Node 22+ and Chromium

The tests use disposable directories and a local server. The browser suite
uses the release binary by default. Set `CANVI_TEST_BIN` for a different build.
The migration check opens one disposable store in Go, then Rust, then Go.
Run `node test/compat.mjs /path/to/original/canvi` to check both directions.

## Notices

- The typeface is Hanken Grotesk, by the Hanken Grotesk Project Authors, under
  the SIL Open Font License 1.1 (`web/OFL.txt`).
- Pages are drawn as pictures by html-to-image, by W.Y. and contributors,
  under the MIT License (`web/shot.js`, `web/shot.LICENSE.txt`).
- The two built-in backgrounds come from the Local AI app: a photograph of
  clouds, and Michelangelo's *Creation of Adam* (c. 1512), a public-domain work.
