# BPB Tooltips: privacy policy

Last updated: December 17, 2026

BPB Tooltips is a free, unofficial fan tool for the game Backpack Battles. It is not made by or
affiliated with PlayWithFurcifer or Twitch. This policy covers the BPB Tooltips Twitch extension,
its streamer helper program (bpb-overlay.exe) and its backend.

## Viewers

- The extension does not ask for, collect or store any personal information about viewers.
- It does not use your Twitch identity. There are no accounts, ads, analytics or tracking.
- To show item cards, your browser loads item data and pictures from the extension's backend,
  which runs on Cloudflare Workers and keeps a cached copy of the Backpack Battles Wiki
  (backpackbattles.wiki.gg). Like any website, Cloudflare receives standard request details such
  as your IP address. BPB Tooltips does not keep or look at them.
- Item data may be cached in your browser's local storage so cards load faster next time.

## Streamers

- The helper runs on the streamer's computer. It reads only the file the game writes when it is
  started with `-write_state`: the names and squares of the items in the streamer's backpack, the
  shop and, during fights, the opponent's backpack. That file contains no player names.
- The helper sends that item list, the grid position the streamer set up, and the channel's
  connection code to the backend. The backend checks the code and passes the item list to the
  channel's viewers through Twitch, and keeps the latest copy in the extension's Twitch
  configuration so viewers who join later see it.
- The helper keeps its settings (connection code and grid position) in
  `%APPDATA%\bpb-overlay\config.json` on the streamer's computer.
- Nothing else on the streamer's computer is read or sent.

## Third parties

- Twitch handles the extension, its configuration and its messages under Twitch's own privacy
  policy.
- Cloudflare runs the backend and may keep standard technical request logs under Cloudflare's own
  privacy policy.
- The Backpack Battles Wiki provides the item data under CC BY-SA.

## Changes

This policy may change. The date above shows the latest version.

## Contact

Questions about this policy: open an issue at https://github.com/o6u2h4n/bpb-tooltips/issues
