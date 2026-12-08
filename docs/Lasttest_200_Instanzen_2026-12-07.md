# Charity Auction – lokaler Test mit 200 Teilnehmerinstanzen

Der abschließende Test vom **7. Dezember 2026, 23:35–23:40 Uhr MEZ**, hat bestanden. 200 getrennte Teilnehmerseiten nahmen parallel an derselben lokalen Auktion teil. Alle 1.000 Gebote wurden gespeichert; Ranglisten, Wiederverbindungen, Ergebnisdialoge und Gewinnerexport waren konsistent. Die gemessenen Wartezeiten und die Grenzen der lokalen Umgebung stehen unten.

Geprüft wurde Next.js **16.5.0** mit den Produktdateien des auf `main` veröffentlichten Commits `5e3b79a`. Der lokale Ausgangscommit `e834c2e` enthält dieselben Produktdateien und zusätzliche Auditdateien. Produktionscode, Produktionskonfiguration und Produktionsdaten wurden bei diesem Test nicht verändert.

## Testumgebung

- Eine eigene Headless-Edge-Instanz mit **200 Teilnehmer-Tabs**, einem Admin-Tab und einem Präsentations-Tab. Jede Teilnehmerseite hatte eine eigene lokale Origin, eigenen LocalStorage und eine eigene anonyme Anmeldesession. Die 200 unterschiedlichen Auth-IDs wurden geprüft.
- **202 echte lokale WebSocket-Verbindungen** zum Testgateway, zusätzlich echte lokale HTTP-Anfragen. Der tatsächliche Supabase-JavaScript-Client wurde verwendet.
- Ein isolierter Produktionsbuild mit Webpack, synthetischen Schlüsseln und der reservierten Adresse `auction-fixture.invalid`. `.env.local` und die Word-Datei wurden nicht übernommen.
- Die vollständigen Anwendungsmigrationen liefen in einer frischen **PGlite-Testdatenbank**. Registrierungen, Gebote, Ranglisten, Broadcast-Outbox und Gewinnerfinalisierung verwendeten die vorhandenen SQL-Funktionen.
- Auth, PostgREST, Realtime und Cron wurden durch lokale Adapter bereitgestellt. Ein eigener lokaler Publisher führte die Originalfunktion `private.publish_auction_live_batch()` aus und übertrug ihre Nachrichten an die Browser.
- Reduzierte Animationen und maximal vier Rendererprozesse begrenzten den Aufwand von 202 Tabs auf einem Rechner. Es liefen keine 200 separaten Betriebssystemprozesse oder Endgeräte.

## Ergebnisse

| Prüfung | Ergebnis |
| --- | --- |
| Registrierung | 200 unterschiedliche Teilnehmer erfolgreich registriert |
| Gleichzeitige Gebote | Je Runde 200 gleichzeitig offene POST-Anfragen; der Gateway wartete auf alle Einsendungen vor deren Verarbeitung |
| Speicherung | 5 × 200 = **1.000 akzeptierte Gebote**, exakter Datenbankcount |
| Teilnehmer-Ranglisten | Alle 200 Seiten zeigten dieselbe vollständige Reihenfolge |
| Admin | Alle 200 Namen, Ränge und höchsten persönlichen Beträge korrekt |
| Präsentation | Die zehn Gewinnerplätze zeigten die korrekten Teilnehmer |
| Online-Anzeige | Admin und Präsentation zeigten **202** Instanzen |
| Wiederverbindung | 20 lokale WebSocket-Verbindungen gezielt getrennt; alle automatisch wieder verbunden und vor der nächsten Gebotsrunde synchronisiert |
| Rundenabschluss | Originalfunktion `end_auction` ausgeführt; alle 200 Gebotsformulare gesperrt und Ergebnisdialoge angezeigt |
| Gewinner | Zehn korrekte, endgültig gespeicherte Gewinner |
| Export | Echter Admin-Exportendpunkt lieferte CSV mit Kopfzeile und zehn Gewinnern |
| Fehler | Keine erfassten JavaScript-Laufzeitfehler oder Gateway-Fehler im abschließenden 200er-Lauf |

Der Startpreis betrug 20 EUR. Die fünf Runden prüften höhere, niedrigere und identische persönliche Gebote. Das jeweils höchste Gebot einer Person blieb für die Rangliste maßgeblich.

## Gemessene Wartezeiten

| Runde | Gebote je Person | Bis alle 200 Bestätigungen sichtbar waren | Bis alle Teilnehmer-Ranglisten geprüft waren |
| --- | --- | ---: | ---: |
| 1 | 100–299 EUR | 15,79 s | 16,06 s |
| 2 | 50 EUR, unter dem persönlichen Höchstgebot | 15,75 s | 15,90 s |
| 3 | Erneut 100–299 EUR | 11,43 s | 11,61 s |
| 4 | 1.000–1.199 EUR | 12,30 s | 12,49 s |
| 5 | 50 EUR nach Wiederverbindung von 20 Seiten | 7,69 s | 7,80 s |

Die 200 Registrierungen benötigten zusammen 32,73 Sekunden. Die clientseitig gemessenen Gebotsanfragen hatten einen Median von **4,53 Sekunden**, einen p95-Wert von **6,22 Sekunden** und einen Maximalwert von **6,56 Sekunden**. Der Rundenabschluss einschließlich Prüfung aller Ergebnisdialoge und des Exports dauerte 22,98 Sekunden.

Diese Werte enthalten die Wartebarriere für 200 Einsendungen und den Aufwand, 200 Oberflächen auf einem gemeinsam genutzten Rechner zu bedienen. Sie belegen Wartezeiten in dieser Testumgebung. Sie sind keine Messung der Antwortzeiten von Netlify oder des gehosteten Supabase-Projekts.

## Aussagekraft für die Veranstaltung

Der Test bestätigt die fachliche Verarbeitung und Konsistenz bei 200 gleichzeitig aktiven lokalen Teilnehmerseiten. **Die Kapazität der gehosteten Datenbank und des Hostings bleibt ungemessen.** PGlite verarbeitet Datenbankarbeit auf einer Verbindung; mehrere echte PostgreSQL-Verbindungen, deren Sperrkonflikte und Connection-Pooling wurden damit nicht belastet. Auch Supabase-Anmeldelimits je IP, Realtime-Quoten und Netlify-Ressourcen wurden nicht getestet.

Für eine belastbare Freigabe der Live-Kapazität wäre weiterhin eine isolierte Supabase-Testumgebung mit echtem Dienstlasttest erforderlich. Entsprechend der Vorgabe „produktionsfrei prüfen“ wurden keine Live-Teilnehmer oder Live-Gebote angelegt.

## Nachweise und Wiederholung

- [Vollständiger 200er-Nachweis](../qa/load-200-instances-2026-12-07.json)
- [Erfolgreicher abschließender 10er-Probelauf](../qa/load-200-pilot.json)
- [Testskript](../qa/load-200-instances.mjs)
- [Lokaler Testgateway](../qa/local-auction-gateway.mjs)

Der vorbereitende Probelauf identifizierte fehlende CORS-Header im neuen Testadapter. Außerdem wartet der Test nach einer gezielten Verbindungstrennung auf die erneute Synchronisation, bevor er neue Gebote absendet. Beide Anpassungen betreffen das Testszenario; der abschließende 10er-Probelauf und der anschließende 200er-Lauf bestanden. Die Testskripte wurden mit ESLint geprüft.

Mit installierten Projektabhängigkeiten, Node.js 22 und Edge lässt sich der Test lokal wiederholen:

```powershell
node --experimental-strip-types qa/load-200-instances.mjs
```

Der Test erstellt eine temporäre Umgebung mit Testschlüsseln. Eigene Server, Browser und temporäre Builds wurden nach dem abschließenden Lauf beendet bzw. entfernt. Die bisherigen Entwicklungsserver blieben unangetastet.
