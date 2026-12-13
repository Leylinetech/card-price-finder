# ManaLedger

Search Magic: The Gathering cards, compare prices in Canadian dollars, and keep your deck lists. A phone-friendly web app you can add to your home screen.

- **Search:** any card, every printing, with pictures, CAD prices and store links.
- **Price a deck:** paste a list ("4 Name", "4x Name" or just "Name"), then compare buying the whole deck at 401 Games, Face to Face, TCGplayer or Cardmarket against the cheapest mix of stores, with a shopping list per store.
- **Keep your decks:** mark decks you own; those cards are flagged (and can be skipped) when you price other decks or search. Decks sync between devices.

Data sources: Scryfall (cards, images, TCGplayer and Cardmarket prices), Frankfurter (exchange rates), and 401 Games / Face to Face through the relay in [`worker/`](worker/README.md), which also holds the deck database (Cloudflare D1).

ManaLedger is unofficial Fan Content permitted under the Wizards of the Coast Fan Content Policy. Not approved or endorsed by Wizards. Card data and images courtesy of Scryfall.

No build step: `index.html` is the whole app.
