# Brooxplore

Explore real Brooklyn in your browser: swing between buildings, drive, and ride the buses and subway, all built from real OpenStreetMap data.

**Play:** https://akimchad.github.io/brooxplore/

Controls: WASD move · move the mouse or glide on the touchpad (one or two fingers) to look · Shift sprint · Space jump / climb · hold E (or Left Click) web swing · Q (or Right Click) zip to a ledge · F get in a car, board a bus or train · M pick a neighborhood or search an address.

Add `#lat,lon` to the link to drop someone at a specific spot, e.g. `#40.6250,-73.9615`.

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the [ODbL](https://opendatacommons.org/licenses/odbl/).

All of Brooklyn ships with the game in `data/700/`, one JSON file per 700 m block, so it loads without any map server. Past the borough line the game asks public Overpass API servers live. The game itself is one file with no build step: `index.html`, with Three.js from a CDN.

To refresh the saved Brooklyn data, download a New York City extract (for example BBBike's `NewYork.osm.pbf`) and run:

```
node tools/pbf2tiles.mjs NewYork.osm.pbf tools/tiles.json data/700
```
