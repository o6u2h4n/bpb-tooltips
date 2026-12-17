# BPB Overlay (0.4)

Item tooltips over your Backpack Battles backpack on stream. Nothing is drawn on top of the game.
When someone hovers an item in the game's own backpack, a card shows the item's details and its
star and diamond squares: which items sit on them and which are empty.

A small Windows program reads the file the game writes with the `-write_state` launch option and
serves the page. Item data and pictures come from the Backpack Battles Wiki (CC BY-SA).
Unofficial, not made by PlayWithFurcifer.

## Run it

1. In Steam: right-click Backpack Battles > Properties > Launch options, type `-write_state`.
2. Double-click `bpb-overlay.exe`. Windows may say it's from an unknown publisher, because the
   program isn't signed: click More info > Run anyway. Keep its window open while you stream.
3. In OBS: Sources > + > Browser, URL `http://127.0.0.1:8765/?setup=1`, width and height the same
   as your canvas (for example 1920 x 1080). Put it above your game capture, covering the canvas.

## Line it up once

1. Start a run so the backpack shows in OBS.
2. Right-click the browser source > Interact. A gold 9 x 7 grid appears.
3. Drag the grid onto the game's backpack squares, and drag its round corner to resize it.
   Arrow keys nudge it, Shift+arrows resize it, Alt makes the steps bigger.
4. Close Interact, then change the source's URL back to `http://127.0.0.1:8765/`.

The position saves in OBS by itself. The setup panel also shows it as `grid=…`; adding that to the
URL (`http://127.0.0.1:8765/?grid=52,22,40,54`) sets it too. If you move or resize the game
capture, line it up again.

## Shop

Hovering an item on the shop's shelves shows its card too. The five shop boxes follow the grid, so
there's nothing more to line up: in setup mode they show as blue dashed boxes, to check that they
sit on the shelves. `?shop=0` turns shop hover off.

## Fights

During a fight the game's file also lists the opponent's backpack. A second invisible grid sits over
it, to the right of yours and the same size, so hovering the opponent's items works too. It follows
your grid, so there's nothing more to line up: in setup mode it shows as a red dashed grid. While a
fight is on, the shop boxes step aside.

## Where the card shows

The card sits over a character: yours for your backpack and the shop, the opponent's for their
items in a fight. `?card=mouse` puts it next to the mouse instead (OBS page only).

## Hover

Viewers can't hover an OBS source, so on stream only you see cards, through Interact. Viewers get
hover through the BPB Tooltips Twitch extension, which uses the same grid position.

## Twitch extension

The helper sends your backpack and the grid position to the extension's backend, which passes them
to viewers. It sends nothing until you link it:

1. On Twitch, open the extension's settings (Creator Dashboard > Extensions > BPB Tooltips > Configure)
   and click **Get connection code**.
2. Open `http://127.0.0.1:8765/twitch` in your browser, paste the code and click **Link**.

The link and the grid position are saved in `%APPDATA%\bpb-overlay\config.json`, so you do it once.
The grid position is learned from the OBS overlay page each time it loads, and when you move it in
setup mode. The link page shows what was last sent.

Star and diamond squares come from the wiki's shape for each item. The game doesn't say how an
item is turned, so it's worked out from the order of the item's squares in the game's file. That
works for the long items you tested (Broom, Relic Case). Odd shapes are untested.

`?demo=1` uses a sample backpack, so you can try hovering without the game.

## Flags

`bpb-overlay.exe -port 8765 -state "C:\path\to\state.json" -config "C:\path\to\config.json"`

## Build and test

    go test ./...
    GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/bpb-overlay.exe .
    go build -o /tmp/bpb-overlay . && node dev/test-overlay.cjs /tmp/bpb-overlay   # needs jsdom

`web/wikitext.js` and `web/data.js` are shared with the BPB Helper for Twitch extension.
`web/chrome-shim.js` lets them run in a normal page through the helper.
