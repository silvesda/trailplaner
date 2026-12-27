# Trailplaner

Website zum Planen von Trailrunning-Routen mit möglichst wenig Asphalt.

- Start, Ziel und Zwischenziele suchen, auf der Karte antippen oder verschieben
- **Yenz**: Rundkurs ab dem aktuellen Standort mit gewünschter Distanz, gewünschtem Aufstieg und auf Wunsch einem Ziel unterwegs
- Asphalt normal oder maximal vermeiden (maximal: unter 5 %, sonst erscheint eine Meldung), Schwierigkeit nach SAC-Skala begrenzen
- Strecke, Auf- und Abstieg, Untergrund und Höhenprofil
- Download als GPX (Strava, Komoot, Garmin Connect) oder FIT (Garmin-Uhr)
- Die Adresszeile enthält die ganze Route und lässt sich als Lesezeichen speichern oder teilen

## Aufbau

Reines HTML, CSS und JavaScript ohne Build-Schritt.

| Datei | Inhalt |
|---|---|
| `index.html`, `style.css` | Seite und Gestaltung |
| `app.js` | Karte, Eingaben, Anzeige |
| `services.js` | Ortssuche und Routing |
| `yenz.js` | Suche nach Rundkursen |
| `export.js` | GPX- und FIT-Dateien |
| `trail.brf` | BRouter-Profil: hier steht, welche Wege bevorzugt werden |

Lokal braucht es einen Webserver, zum Beispiel `python -m http.server`.

## Dienste und Daten

Routing von [BRouter](https://brouter.de), Ortssuche von [Photon](https://photon.komoot.io), Parkplätze über die
[Overpass API](https://overpass-api.de), Karten von [swisstopo](https://www.swisstopo.admin.ch) und
[OpenStreetMap](https://www.openstreetmap.org/copyright). Alle Dienste sind frei zugänglich und ohne Verfügbarkeitsgarantie.
Eingegebene Orte und für Yenz der eigene Standort werden zur Suche und Berechnung an diese Dienste gesendet.

## So sucht Yenz

BRouter verbindet nur vorgegebene Punkte. Yenz lädt darum das Wegnetz rund um den Start über die Overpass API und ein
[Höhenmodell](https://registry.opendata.aws/terrain-tiles/), vergleicht im Browser tausende Runden nach Distanz, Aufstieg,
Asphalt und doppelten Wegstücken und lässt die drei besten von BRouter berechnen. Passt keine, lernt Yenz aus den Resultaten
und versucht es noch höchstens zweimal. Ein Ziel unterwegs liegt immer auf der Runde; reicht die Distanz nur knapp, ist es
der Umkehrpunkt.

Ohne Belagsangabe in OpenStreetMap gelten Strassen und `grade1`-Wege als asphaltiert, Pfade und übrige Feldwege als Naturweg.
