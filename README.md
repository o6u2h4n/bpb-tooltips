# BPB Tooltips

Item tooltips for Backpack Battles streams. When you or your viewers hover an item in your
backpack, in the shop or in your opponent's backpack, a card shows the item's details and what
sits on its star and diamond squares.

Unofficial fan project, not made by or affiliated with PlayWithFurcifer. Item data and pictures
come from the [Backpack Battles Wiki](https://backpackbattles.wiki.gg/) under CC BY-SA.

## The three parts

    game (-write_state) -> state.json -> helper (your PC)
        -> backend (Cloudflare Worker) -> Twitch Extension PubSub -> viewers' video overlay

| Folder | What it is |
| --- | --- |
| `helper/` | Small Windows program (Go). Reads the game's `state.json`, serves an OBS overlay page at `http://127.0.0.1:8765/`, and sends your backpack to the backend once linked. |
| `worker/` | The extension's backend, a Cloudflare Worker. Signs messages with your extension secret and broadcasts them to viewers. It stores no keys; the secret lives only in Cloudflare. |
| `extension/` | The Twitch video overlay (viewers) and config page (streamer). It reuses the overlay code from `helper/web/`. |

## Setup

You need: the game on Steam, OBS, a Twitch account, a free Cloudflare account, Node.js (LTS) and,
to build the helper yourself, Go 1.22 or newer.

### 1. Register the extension on Twitch

1. Go to https://dev.twitch.tv/console/extensions and click **Create Extension** (Twitch may ask
   you to turn on two-factor sign-in first). Pick the type **Video - Fullscreen**.
2. In the version's **Asset Hosting**: View Path `video_overlay.html`, Config Path `config.html`.
3. In **Capabilities**, choose **Extensions Configuration Service**.
4. In the extension's **Settings**, copy the **Client ID**, and under **Secret Keys** click
   **Create New Secret**. Keep the secret for step 2; it goes only into Cloudflare, never into a file.

### 2. Deploy the backend

    cd worker
    # edit wrangler.toml: replace PASTE_CLIENT_ID_HERE with your Client ID
    npx wrangler login
    npx wrangler deploy                       # prints https://bpb-helper.<subdomain>.workers.dev
    npx wrangler secret put EXTENSION_SECRET  # paste the secret from step 1.4

Open the backend address in a browser. It should say `"ready":true`. (You can also set
`EXTENSION_SECRET` in the Cloudflare dashboard under the Worker's Settings > Variables and Secrets.)

Don't commit your edited `wrangler.toml` if you fork this repository publicly.

### 3. Build and upload the extension

    sh extension/build.sh https://bpb-helper.<subdomain>.workers.dev

This writes `extension/dist/bpb-tooltips-twitch.zip`. In the developer console:

1. In **Capabilities**, add the backend address to the URL fetching and image domain allowlists.
2. In **Files**, upload the zip, then in **Status** move the version to **Hosted Test**.
3. Click **View on Twitch and Install**, then on your Creator Dashboard > Extensions activate it
   as an **Overlay**. Every new version has to be installed again this way.

Hosted Test versions are visible only to the test accounts on the allowlist. For all viewers the
extension has to pass Twitch's review.

### 4. Run the helper

1. In Steam: Backpack Battles > Properties > Launch options: `-write_state`.
2. Build the helper (or use a release download, if there is one):

       cd helper
       GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bpb-overlay.exe .

3. Run `bpb-overlay.exe` and keep it open while you stream.
4. In OBS add a Browser source: `http://127.0.0.1:8765/?setup=1`, canvas size, above the game.
   Use Interact to drag the gold grid onto the game's backpack, then remove `?setup=1`.
   See [helper/README.md](helper/README.md) for details.
5. On Twitch, open the extension's **Configure** page, click **Get connection code**, paste it at
   `http://127.0.0.1:8765/twitch` and click **Link**. Keep the code to yourself.

The helper saves the link and grid position in `%APPDATA%\bpb-overlay\config.json`.

## Tests

    (cd worker && node test/worker.test.mjs)
    (cd helper && BPB_DUMP=/tmp/bpb-push.json go test ./...)
    (cd helper && go build -o /tmp/bpb-overlay . && JSDOM_MODULE=/path/to/jsdom node dev/test-overlay.cjs /tmp/bpb-overlay)
    sh extension/build.sh https://bpb-helper.example.workers.dev
    JSDOM_MODULE=/path/to/jsdom node dev/test-chain.mjs /tmp/bpb-push.json

Two helper tests read real game files from `helper/dev/samples/` and skip when that folder is
empty; it isn't included here.

## Privacy policy and terms

- [Privacy policy](docs/PRIVACY.md)
- [Terms of use](docs/TERMS.md)

## Credits and license notes

Item data and pictures: Backpack Battles Wiki contributors, CC BY-SA. Backpack Battles is a game by
PlayWithFurcifer; this project only reads the file the game writes with `-write_state`.
