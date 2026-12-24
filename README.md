# TopoCheck – VS Code Extension

TopoCheck ist eine Visual-Studio-Code-Erweiterung zur Erstellung grafischer Netzwerktopologien und zur Überprüfung von Cisco-IOS-Konfigurationen.

Geräte, Schnittstellen und unterstützte Protokolle können über eine grafische Benutzeroberfläche konfiguriert werden. Die erstellten Topologien werden lokal gespeichert. Zusätzlich können Cisco-IOS-Konfigurationsdateien analysiert und auf bestimmte Fehler überprüft werden.

**Aktuelle Version:** 0.0.3  
**Status:** In Entwicklung

## Funktionen

### Grafische Netzwerktopologie

- Router, Switches und PCs hinzufügen
- Geräte auswählen, verschieben, umbenennen und löschen
- Geräte durch Kabelverbindungen miteinander verbinden
- Netzwerktopologien grafisch darstellen und bearbeiten
- Erstellte Topologien lokal speichern

### Gerätekonfiguration

- Gerätenamen und Hostnamen festlegen
- Domain und Benutzernamen konfigurieren
- Zugangspasswörter und Banner festlegen
- Schnittstellen konfigurieren
- IPv4-Adressen, Subnetzmasken und Beschreibungen festlegen
- Schnittstellen aktivieren oder deaktivieren
- Unterstützte Protokolle für Schnittstellen auswählen
- Schnittstellen über einen Filter anzeigen

### Validierung

TopoCheck überprüft eingegebene Konfigurationen auf verschiedene Fehler und Unstimmigkeiten.

Dazu gehören unter anderem:

- Überprüfung erforderlicher Eingabefelder
- Prüfung von Hostnamen und IP-Adressen
- Prüfung von Subnetzmasken
- Überprüfung der Protokollkompatibilität
- Erkennung bestimmter Konfigurationsfehler

### Überprüfung von Konfigurationsdateien

- Cisco-IOS-Konfigurationsdateien können analysiert werden.
- Die Erweiterung verwendet einen Cisco-IOS-Parser.
- Erkannte Probleme werden als Diagnosen in Visual Studio Code angezeigt.
- Die Ergebnisse sind im Bereich **Problems** einsehbar.

## Installation

Die Veröffentlichung von TopoCheck im Visual Studio Code Marketplace ist vorgesehen, befindet sich derzeit jedoch noch in Vorbereitung.

Nach der Veröffentlichung kann die Erweiterung über den Marketplace installiert werden:

1. Visual Studio Code öffnen.
2. Die Erweiterungsansicht öffnen.
3. Nach **TopoCheck** suchen.
4. Die Erweiterung installieren.

Bis zur Veröffentlichung kann TopoCheck über die lokale Entwicklungsumgebung gestartet und getestet werden. Die dafür notwendigen Schritte sind im folgenden Abschnitt beschrieben.

## Lokale Entwicklung und Start

### Voraussetzungen

Für die lokale Entwicklung werden benötigt:

- [Visual Studio Code](https://code.visualstudio.com/)
- [Node.js](https://nodejs.org/) inklusive npm
- [Git](https://git-scm.com/)

Die Erweiterung setzt Visual Studio Code ab Version **1.125.0** voraus.

### Repository herunterladen

Das Projekt kann über Git geklont werden:

```bash
git clone https://github.com/TopoCheck/TopoCheck-Extension.git
```

Anschließend in das Projektverzeichnis wechseln:

```bash
cd TopoCheck-Extension
```

### Abhängigkeiten installieren

```bash
npm install
```

### Projekt kompilieren

```bash
npm run compile
```

### Erweiterung starten

1. Das Projektverzeichnis in Visual Studio Code öffnen.
2. Mit **F5** die Erweiterung starten.
3. Es öffnet sich ein neues Fenster, der sogenannte **Extension Development Host**.
4. In diesem Fenster kann TopoCheck getestet werden.

## Verwendung

### Topologie erstellen

1. Im Extension Development Host die Befehlspalette öffnen.
2. Den Befehl `TopoCheck: Topologie erstellen` ausführen.
3. Geräte zur Topologie hinzufügen.
4. Geräte über Kabelverbindungen miteinander verbinden.
5. Die Geräte und ihre Schnittstellen konfigurieren.

### Topologieansicht öffnen

Mit dem Befehl

```text
TopoCheck: Topologie-Ansicht öffnen
```

kann die grafische Topologieansicht geöffnet werden. Dort können Geräte und ihre Verbindungen angezeigt und bearbeitet werden.

### Geräte konfigurieren

Die Geräte können über die Benutzeroberfläche konfiguriert werden. Dabei lassen sich unter anderem Hostnamen, Zugangsdaten und Schnittstellenparameter festlegen.

### Konfigurationsdateien überprüfen

1. Eine unterstützte Cisco-IOS-Konfigurationsdatei mit der Endung `.cfg` in Visual Studio Code öffnen.
2. Den Befehl `TopoCheck: Aktuelle Konfiguration überprüfen` ausführen.
3. Die erkannten Probleme im Bereich **Problems** überprüfen.

## Entwicklungsbefehle

Für die Entwicklung stehen folgende npm-Skripte zur Verfügung:

| Befehl | Beschreibung |
|---|---|
| `npm run compile` | Kompiliert das Projekt. |
| `npm run watch` | Startet den Kompilierungsvorgang im Watch-Modus. |
| `npm run check-types` | Überprüft die TypeScript-Typen. |
| `npm run lint` | Führt die Code-Analyse aus. |
| `npm run test` | Führt die Tests aus. |
| `npm run inspect:device-model` | Überprüft das Gerätemodell. |
| `npm run package` | Erstellt den Produktions-Build. |

**Hinweis:** Der Befehl `npm run package` erzeugt nicht automatisch eine installierbare VSIX-Datei. Dafür wird der separate Packaging-Befehl von `vsce` verwendet.

## Projektstruktur

Das Projekt enthält unter anderem folgende Dateien und Verzeichnisse:

```text
TopoCheck-Extension/
├── .vscode/
├── images/
├── src/
├── package.json
├── README.md
├── CHANGELOG.md
├── LICENSE
├── .vscodeignore
└── ...
```

Die Verzeichnisstruktur kann je nach aktuellem Entwicklungsstand weitere Dateien und Unterverzeichnisse enthalten.

## Aktueller Entwicklungsstand

Die Entwicklung von TopoCheck ist weitgehend abgeschlossen. Der Großteil der geplanten Funktionen wurde bereits umgesetzt. Derzeit konzentriert sich die weitere Entwicklung hauptsächlich auf kleinere Verbesserungen und Anpassungen.

Dazu gehören insbesondere:

- Optimierungen und Feinschliff an der Benutzeroberfläche
- Weitere Verbesserungen bei der Überprüfung und Validierung von Konfigurationsbefehlen

Die Erweiterung befindet sich damit in der abschließenden Entwicklungs- und Verbesserungsphase.

## Lizenz

Die Lizenzbedingungen des Projekts sind in der Datei `LICENSE` im Repository festgehalten.