### Picking

Mobile Kommissionierung für ERPNext, gebaut mit Frappe Studio.

> **Proof of Concept.** Die App zeigt, wie Kommissionierung am Handy oder Handscanner mit ERPNext aussehen kann. Sie ist nicht für den Produktivbetrieb gedacht. Die bekannten Grenzen stehen unten.

### Funktionen

- Arbeitsliste pro Company und Lager: Lieferschein-Entwürfe oder offene Aufträge, mit Status (lieferbar, teilweise lieferbar, nicht lieferbar, in Bearbeitung, versandbereit). Der Bestand wird in Datumsreihenfolge verteilt und berücksichtigt Reservierungen.
- Lieferschein aus einem Auftrag anlegen, bei Bedarf auf den freien Bestand gekürzt.
- Positionen picken: Artikelcode oder EAN scannen, Seriennummern und Chargen scannen oder auswählen. Reservierte Seriennummern können auf Wunsch durch freie ersetzt werden.
- Fehlmengen mit Grund. Die eingestellten Empfänger bekommen ein ToDo.
- Ein Lieferschein ist belegt, sobald jemand darauf pickt. Andere sehen ihn nur lesend, bis sie ihn übernehmen.
- Lieferschein buchen (abschaltbar).
- Einstellungen in **Picking Settings**.

### Voraussetzungen

- Frappe Framework und ERPNext. Der Branch `version-16` ist für Version 16, `develop` für die Entwicklungsversion.
- Frappe Studio (Teil des Frameworks).

### Installation

```bash
cd $PATH_TO_YOUR_BENCH
bench get-app $URL_OF_THIS_REPO --branch version-16
bench --site $SITE install-app picking
```

Die Installation legt die Rolle "Picker" mit Leserechten auf Lieferschein, Auftrag, Lager und Artikel an. Picken darf, wer diese Rolle oder Schreibrecht auf Lieferscheine hat. Welche Lager jemand sieht, steuern die normalen Benutzerberechtigungen auf Lager oder Company.

Die App läuft danach unter `/picking`. `bench get-app` und `bench build` bauen sie automatisch. Nach Änderungen an den Seiten muss man sie in Studio erneut veröffentlichen und `bench build --app picking` ausführen. Die Vorschau unter `/dev/picking` zeigt auch unveröffentlichte Änderungen, braucht aber Leserecht auf **Studio Page**.

### Bekannte Grenzen

- **Product Bundles:** Das Set selbst wird ohne Picken geliefert. Die Bestandteile (Packed Items) werden weder gepickt noch beim Bestand geprüft. Fehlt ein Bestandteil, fällt das erst beim Buchen auf. Seriennummern und Chargen der Bestandteile wählt ERPNext beim Buchen selbst.
- **Chargen:** Eine Charge pro Position. Abgelaufene Chargen zählen in der Arbeitsliste als Bestand. Mengen, die andere Entwürfe aus derselben Charge gepickt haben, werden nicht abgezogen. Keine FEFO-Reihenfolge.
- **Serial and Batch Bundle:** Lieferscheine, die im Desk mit einem Serial and Batch Bundle angelegt wurden, können beim Buchen einen Konflikt mit den in der App erfassten Seriennummern und Chargen haben.
- **Pick zurücksetzen** stellt die offene Auftragsmenge wieder her, auch wenn der Lieferschein als Teillieferung angelegt wurde.
- **Lieferscheine mit Positionen aus mehreren Lagern:** Die Arbeitsliste zählt nur die Positionen des gewählten Lagers. Gebucht werden kann erst, wenn alle Positionen gepickt sind.
- **Belegung:** Ein Lieferschein bleibt belegt, bis er gebucht oder übernommen wird. Freigegeben wird er nur, wenn der Picker ihn mit dem Zurück-Pfeil der App verlässt und noch nichts gepickt hat. Eine Freigabe nach Zeit gibt es nicht.
- **Lagerort:** Keine Lagerplätze und keine Laufweg-Sortierung.
- Übersetzt ist die Oberfläche bisher nur ins Deutsche. Quelltexte sind Englisch, weitere Sprachen kommen als `.po`-Datei nach `picking/locale/`.

### Tests

```bash
bench --site $SITE set-config allow_tests true
bench --site $SITE run-tests --app picking
```

### Contributing

This app uses `pre-commit` for code formatting and linting. Please [install pre-commit](https://pre-commit.com/#installation) and enable it for this repository:

```bash
cd apps/picking
pre-commit install
```

Pre-commit is configured to use the following tools for checking and formatting your code:

- ruff
- eslint
- prettier
- pyupgrade

### License

mit
