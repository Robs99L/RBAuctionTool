# Charity Auction – Prüfbericht vom 7. Dezember 2026

Die geprüften Kernabläufe funktionieren. Eine uneingeschränkte Freigabe für eine Veranstaltung mit 200–300 Personen kann ich noch nicht geben: Es gibt konkrete Sicherheits- und Betriebsbefunde, und der tatsächliche Durchsatz der gehosteten Gebotsannahme wurde nicht gemessen.

Geprüft wurden der lokale Stand `031ba2b`, die Website https://rbchristmasauction.netlify.app und das zugehörige Supabase-Projekt. Alle Auktionsänderungen erfolgten ausschließlich in lokalen Datenbanken oder Browser-Fixtures. Es wurden keine Live-Events gestartet, Teilnehmer angelegt, Gebote abgegeben oder Auktionsdaten gelöscht. Drei echte Realtime-Verbindungen wurden kurzzeitig in einem separaten Presence-Testraum geprüft und danach geschlossen.

## Ergebnisse

| Bereich | Ergebnis und Nachweis |
| --- | --- |
| Automatisierte Tests | 272 bestehende Tests bestanden. Zusätzlich 5 neue Audit-Tests bestanden: Excel-Persistenz mit 30 und 500 Events, lesender Reset-Versionscheck, Gewinnerfinalisierung/CSV und Export-Zugriffsschutz. Insgesamt 277 Tests in getrennten Läufen. |
| Codeprüfung | ESLint und TypeScript erfolgreich; die ergänzten Testskripte wurden gesondert mit ESLint geprüft. |
| Produktionsbuild | Kompilierung, TypeScript und Erzeugung aller Seiten erfolgreich. Der Befehl endet anschließend mit `SecurityFatalError` und Exit-Code 1 wegen bekannter Next.js-Sicherheitsmeldungen; der Build ist damit nicht vollständig erfolgreich. |
| Präsentationsstart | 13 Browserszenarien bestanden: QR-Willkommensseite, Neuladen, getrenntes Starten von Auktion und Event, 15-Sekunden-Countdown, Rundenschluss und nächstes Event. |
| Präsentationsauswahl | 8 weitere Szenarien bestanden, darunter unveröffentlichte Formularänderungen und Sperre während aktiver Gebote. |
| Admin mit 30 Events | 8 Szenarien bestanden: eigene Scrollliste, Suche, Statusfilter, Auswahl von Event 30, Desktop/Tablet/Handy und RESET-Schutz. |
| Teilnehmer-Wiederanmeldung | 4 Szenarien mit zahlreichen Einzelprüfungen bestanden: verlorene oder ungültige Session, falsche E-Mail, erneute Sessionverluste, Sign-out und Wiederanmeldung nach Eventende. |
| Ranglisten und Gebotsbursts | 22 Szenarien mit Postgres-Changes-Fixtures und 23 mit Broadcast-Fixtures bestanden. Vier getrennte Browserkontexte verarbeiteten Daten von 300 simulierten Teilnehmern, 1.000 Gebote mit 2.000 ungeordneten/doppelten Benachrichtigungen, weitere 1.000 Gebote und 600 Folgegebote einer Person. Verspätete Antworten, Gewinner, Summen und Wiederverbindungen blieben konsistent. |
| Aussagekraft der Simulation | Die 300 Teilnehmer sind Datenfixtures in vier Browserkontexten, keine 300 echten Verbindungen zur Datenbank. Die gemessenen Anzeigezeiten sind keine Messung der Supabase-/Netlify-Kapazität. |
| Layout | QR-Seite auf 1280×720, 1920×1080, 3840×2160 und 390×844 geprüft. Admin mit 30 Events auf 1440×900, 1024×768 und 390×844 ohne horizontalen Überlauf. |
| QR-Ziel | Quelldatei und alle vier gerenderten Größen decodiert. Der QR enthält https://qr.fm/piVfOM; dieser leitet aktuell mit HTTP 302 auf https://rbchristmasauction.netlify.app/ weiter, dort HTTP 200. Der Full-HD-Code wurde separat aus seinem Bildbereich decodiert. |
| Excel-Import | Live-Vorlage ist eine lesbare XLSX-Datei. Lokaler echter Parser und vollständige PostgreSQL-Migrationen speichern 30 bzw. 500 Events mit korrekter Reihenfolge, Startpreis und Gewinnerzahl. Ein schreibender Live-Import wurde nicht durchgeführt. Eingebettete Excel-Bilder werden nicht importiert; HTTPS-Bild-URLs werden unterstützt. |
| Gewinnerexport | Live-Endpunkt liefert korrekt CSV; derzeit gibt es live keine Gewinner. Lokal wurden echte SQL-Gewinner finalisiert und durch den Export verarbeitet, einschließlich Kontakten, Beträgen, UTF-8-BOM, Anführungszeichen und Schutz vor Formelauswertung. Ohne Adminsession wird Zugriff abgewiesen. Der Export ist CSV, kein natives XLSX. |
| Reset | Lokal funktionieren vollständiger Reset, Rollback, Wiederholung, optionale Broadcast-Outbox und Rollen-/Bestätigungsschutz. Live ist die Funktion vorhanden; eine ungültige Bestätigung wird abgelehnt, öffentliche Ausführung ist gesperrt. Die genaue live installierte DELETE-Korrektur und ein echter Live-Reset wurden nicht bestätigt. |
| Live-Seiten/API | Teilnehmer- und Adminseite erreichbar. Präsentation ohne Adminsession leitet zum Login; mit gültiger Session erreichbar. Geschützte Lese-Endpunkte, Uhrzeit, Excel-Vorlage und CSV liefern erwartete Antworten. Anonyme Supabase-Anmeldungen sind aktiviert. |
| Online-Anzeige | Drei echte Verbindungen mit zwei Browserkennungen korrekt gezählt; Schließen einer bzw. der letzten Registerkarte korrekt verarbeitet. |
| Logs | 26 verfügbare Netlify-Function-Logeinträge aus dem Prüfzeitraum der letzten 48 Stunden gelesen; darin keine neuen Anwendungsfehler. Das belegt keine Fehlerfreiheit unter Veranstaltungslast. |

## Befunde vor dem Veranstaltungseinsatz

1. **Der aktuelle Admin-Schlüssel steht in der versionierten Word-Anleitung.**
   `docs/Charity_Auction_Admin_Kurzanleitung.docx` enthält den aktuellen Wert von `ADMIN_SECRET`. Dieselbe Datei liegt bereits auf dem Remote-Branch `BranchLocal1`; der Datei-Hash stimmt überein. Auf `main` ist diese Word-Datei nicht enthalten. Die zehn geprüften öffentlichen JavaScript-Dateien enthielten weder den aktuellen Admin- noch den Service-Schlüssel. Den Admin-Schlüssel aus der Anleitung entfernen und wechseln; bloßes Entfernen aus der aktuellen Datei entfernt ihn nicht aus der Git-Historie. Wechsel invalidiert bestehende Adminsessions. Die Supabase-Service-Rolle wurde in den geprüften versionierten Dateien nicht gefunden.

2. **Abhängigkeiten haben bekannte Sicherheitsmeldungen.**
   Next.js 16.4.2 fällt unter sieben moderate npm-Meldungen; der eigene Next.js-Sicherheitscheck empfiehlt ein Update. Nicht jede Meldung ist mit der vorhandenen App-Konfiguration ausnutzbar, ein erfolgreicher Build ersetzt das Update jedoch nicht. `npm audit` meldet insgesamt 15 moderate Paketbefunde und einen kritischen Paketbefund. Der kritische Befund betrifft `cross-spawn` 7.0.6 als Entwicklungsabhängigkeit und Windows-Prozessaufrufe; das ist kein Nachweis einer kritischen Lücke im Linux-Livehosting. Weitere produktive Meldungen betreffen transitive `glob`-/`uuid`-Abhängigkeiten von ExcelJS. Updates gezielt durchführen und anschließend testen; kein pauschales `audit fix --force` mit ExcelJS-Downgrade.

3. **Netlify veröffentlicht weiterhin den älteren Stand wegen eines Deploy-Locks.**
   Veröffentlicht ist `d6d0581` vom 5. Dezember, 18:41 Uhr MEZ. `published_deploy.locked` ist `true`. Der Reset-Fix auf `main` (`ce5374d`) ist damit nicht der veröffentlichte Git-Stand. Die SQL-Korrektur selbst benötigt keinen neuen Frontend-Deploy: Git-Push und Netlify-Build wenden Supabase-Migrationen nicht an. Vor Veröffentlichung weiterer Änderungen den Lock bewusst aufheben bzw. das gewünschte Deployment veröffentlichen.

4. **Die aktuelle live installierte Reset-Version ist noch zu bestätigen.**
   Der frühere Fehler `DELETE requires a WHERE clause` wurde im Code korrigiert und lokal geprüft. Die vorhandene Live-RPC und ihre RESET-Abfrage beweisen allein nicht, dass bereits der neue Funktionskörper installiert ist. [audit_reset_read_only.sql](../supabase/audit_reset_read_only.sql) im Supabase SQL Editor ausführen: Erwartet werden `reset_installed=true`, `latest_delete_guard_fix_installed=true`, `server_can_reset=true`, `anonymous_can_reset=false`, `participant_can_reset=false`. Dieser Check löscht keine Daten. Wenn die Korrektur fehlt, die aktuelle [Reset-Migration](../supabase/migrations/20261202180422_reset_auction_data.sql) erneut installieren. Auch deren Installation löscht keine Daten.

5. **Kapazität für 200–300 Personen ist noch keine gemessene Freigabe.**
   `NEXT_PUBLIC_BATCHED_REALTIME=true` ist in Netlifys Produktionskonfiguration gesetzt. Die Broadcast-Logik besteht die lokalen Tests; die tatsächliche gehostete Cron-Ausführung, Ressourcen und kundenspezifischen Grenzen wurden nicht vollständig eingesehen. Supabase dokumentiert für Pro standardmäßig 500 gleichzeitige Realtime-Verbindungen und 500 Nachrichten/Sekunde. Registerkarten, Admin und Präsentation zählen ebenfalls. Anonyme Anmeldungen sind standardmäßig auf 30 je Stunde und IP begrenzt; die tatsächliche Einstellung dieses Projekts war nicht einsehbar. Bei gemeinsamem WLAN kann das den Zutritt blockieren. Vor dem Termin das anonyme Anmeldelimit für Teilnehmerzahl plus Wiederanmeldungen und die Realtime-/Presence-Grenzen prüfen. Da kein isoliertes Testprojekt vorhanden ist, wurde der schreibende echte Lasttest entsprechend der Nutzerentscheidung nicht ausgeführt.

6. **Die Excel-Vorlage enthält falsche Hinweise zum Startpreis.**
   Auch die live heruntergeladene Vorlage sagt „keine Gebotsuntergrenze“ und erlaubt laut Beschreibung Gebote „unter dem Startpreis“. Die aktuelle Datenbankfunktion lehnt diese ab. Die Hinweise in `src/lib/auction-excel.ts` müssen an die Regel „Gebot mindestens Startpreis und positiv“ angepasst werden. Der Import selbst funktioniert in den lokalen Integrationsprüfungen.

7. **Bildbereinigung beim Bearbeiten/Löschen prüft den Ursprung einer URL nicht.**
   `removeProductImageIfUnused` in `src/app/api/admin/auction/route.ts` prüft den Bucket-Pfad, aber nicht den Host. Eine importierte externe URL mit demselben `product-images`-Pfad kann dadurch die Bereinigung eines lokalen Objekts auslösen. Der Reset-Endpunkt hat bereits die erforderliche Ursprungsprüfung. Das ist ein Codebefund; ein tatsächlicher Live-Bildverlust wurde nicht beobachtet oder provoziert. Die Ursprungsprüfung auch bei normalem Bearbeiten/Löschen anwenden.

## Grenzen des Zugangsmodells

Teilnehmer melden sich anonym an. Wiederanmeldung mit gleichem Namen und gleicher E-Mail hat keinen E-Mail-Besitznachweis. Wer beide Angaben kennt, kann die vorhandene Registrierung übernehmen. Das ist das implementierte Verhalten, keine verifizierte Personenidentität.

Gebotsbeträge sind während der Runde in der öffentlichen Oberfläche ausgeblendet. Die Browser erhalten sie zur Ranglistenberechnung trotzdem; über Netzwerkwerkzeuge sind sie einsehbar. Die geprüfte Funktion ist eine Anzeigeausblendung, kein geheimes Bietverfahren. Der sichtbare Eventtimer beendet Gebote nicht automatisch; der Admin muss die Runde schließen.

## Nachweise und lokale Änderungen

Die JSON-Nachweise liegen unter `qa/audit-*-2026-12-07.json`; bestehende QA-Ergebnisdateien und einige Screenshots wurden mit aktuellen Prüfläufen aktualisiert. Ergänzt wurden fünf Audit-Tests, ein Admin-Browserskript und der lesende SQL-Check. Zwei vorhandene Browser-Testskripte unterstützen jetzt reservierte `.invalid`-Adressen für vollständig getrennte Fixtures; eine falsche Testannahme über anonyme Broadcast-Zuschauersessions wurde berichtigt. Produktcode, Produktionskonfiguration und Auktionsdaten wurden bei dieser Prüfung nicht geändert; es wurde nichts gepusht.

Supabase-Referenzen: [Auth-Limits](https://supabase.com/docs/guides/auth/rate-limits), [Realtime-Limits](https://supabase.com/docs/guides/realtime/quotas). Konkrete npm-Meldungen stehen in `qa/audit-dependencies-2026-12-07.json` und `qa/audit-production-advisories-2026-12-07.json`.

Abschließendes Build-Ergebnis: `npm run build` kompiliert und erzeugt alle Seiten, wird aber beim Abschluss durch den Next.js-Sicherheitscheck angehalten. Vor dem Veranstaltungseinsatz das Sicherheitsupdate durchführen und einen Build mit Exit-Code 0 bestätigen.
