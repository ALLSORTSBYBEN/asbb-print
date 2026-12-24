# ASBB Print: one-tap "reconnect last printer" (plan, 24 Dec 2026)

Ben (TG 8815): remember the last Bluetooth printer and give a 1-click "last connected" button. Plan only.

## What's already there (v1.3.2)
- js/printer.js already saves the last printer (localStorage `asbb-print-printer`: kind, id, name).
- On app open it tries a silent reconnect (`printer.restore`). This only works if Chrome lets the app
  see printers it was allowed before (`navigator.bluetooth.getDevices()`). On many Android Chrome builds
  that list comes back empty, so the silent reconnect fails and Ben has to go Settings > Connect > find the
  printer in the full list every time.
- There is no button for it, and nothing on screen says which printer was last used.

## Plan
1. Save more about the last printer: name, type (Bluetooth LE / Classic / USB) and when it was last used.
2. New big button at the top of Settings > Printer: "Reconnect PM2410BT…" with "last used 2 hours ago"
   under it. Only shows when there is a saved printer and it isn't connected.
3. Top-bar printer chip: when not connected it reads "Reconnect PM2410BT…" and one tap reconnects
   (today it just opens Settings).
4. What the tap does:
   a. Try the silent reconnect first (10 second limit, it must actually answer).
   b. If Chrome won't allow silent: open Chrome's printer list filtered to that printer's name only,
      so your printer is the only thing in the list (one more tap to confirm). Chrome always asks for
      this tap when it has forgotten the permission; a web app can't skip it.
   c. If it still fails (printer off or out of range): plain message "Switch the printer on and keep it
      close", plus the normal Connect button.
5. Pressing Print when nothing is connected tries the reconnect straight away instead of opening Settings.
6. Small "Forget this printer" link next to the button, for if you get a new printer.
7. On Bluetooth LE, when Chrome supports it, listen for the printer to switch on and reconnect by itself
   (no tap needed at all).
8. Tests: new test with a pretend printer for each path (silent works / list only / printer off / forget),
   plus the existing tests. Phone check on Ben's PM-241 before release.
9. Release as v1.4.0 (update `sw.js` VERSION so phones get it), push to allsortsbyben.github.io.

## Open point
- Check on Ben's phone whether Chrome allows the fully silent reconnect (step 4a). If it doesn't, the best
  that works is 4b: tap the button, then tap the printer, which is the only one in the list.
