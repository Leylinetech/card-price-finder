# Card Price Finder

A phone-friendly web app for Pokémon and Magic: The Gathering cards, with prices in Canadian dollars.

- **Search:** any card, every printing, with pictures, CAD prices and store links.
- **Decks:** paste a deck list ("4 Name", "4x Name" or just "Name"), then compare buying the whole deck at 401 Games, Face to Face, TCGplayer or Cardmarket against the cheapest mix of stores, with shopping lists per store.
- **Ownership:** mark decks you own; their cards are flagged (and can be skipped) when you price other decks or search.

Data sources: Scryfall (Magic), Pokémon TCG API, Frankfurter (exchange rates), and 401 Games / Face to Face through the relay in [`worker/`](worker/README.md).

Decks are saved on each device and, once the relay has its database (see [`worker/README.md`](worker/README.md)), synced between devices through Cloudflare D1. Decks → Settings → Download backup still makes a file copy.

No build step: `index.html` is the whole app.
