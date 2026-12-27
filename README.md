# Trailplaner

Website zum Planen von Trailrunning-Routen mit möglichst wenig Asphalt.

- Start, Ziel und Zwischenziele suchen, auf der Karte antippen oder verschieben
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
| `export.js` | GPX- und FIT-Dateien |
| `trail.brf` | BRouter-Profil: hier steht, welche Wege bevorzugt werden |

Lokal braucht es einen Webserver, zum Beispiel `python -m http.server`.

## Dienste und Daten

Routing von [BRouter](https://brouter.de), Ortssuche von [Photon](https://photon.komoot.io), Parkplätze über die
[Overpass API](https://overpass-api.de), Karten von [swisstopo](https://www.swisstopo.admin.ch) und
[OpenStreetMap](https://www.openstreetmap.org/copyright). Alle Dienste sind frei zugänglich und ohne Verfügbarkeitsgarantie.
Eingegebene Orte werden zur Suche und Berechnung an diese Dienste gesendet.

Ohne Belagsangabe in OpenStreetMap gelten Strassen und `grade1`-Wege als asphaltiert, Pfade und übrige Feldwege als Naturweg.
