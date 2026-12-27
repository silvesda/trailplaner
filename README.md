# Trailplaner

Website zum Planen von Trailrunning-Routen mit möglichst wenig Asphalt.

- Start, Ziel und Zwischenziele suchen, auf der Karte antippen oder verschieben
- **Yenz**: Rundkurs ab dem aktuellen Standort mit gewünschter Distanz und gewünschtem Aufstieg
- Asphalt in drei Stufen vermeiden, Schwierigkeit nach SAC-Skala begrenzen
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

BRouter verbindet nur vorgegebene Punkte. Yenz skizziert darum viele zufällige Runden, schätzt ihren Aufstieg mit einem
[Höhenmodell](https://registry.opendata.aws/terrain-tiles/) und lässt pro Durchgang die drei besten berechnen. Aus den
Resultaten lernt der nächste Durchgang. Nach höchstens vier Durchgängen steht die beste gefundene Runde.

Ohne Belagsangabe in OpenStreetMap gelten Strassen und `grade1`-Wege als asphaltiert, Pfade und übrige Feldwege als Naturweg.
