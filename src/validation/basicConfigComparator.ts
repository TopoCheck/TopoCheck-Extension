
import * as vscode from "vscode";
import { NetworkDevice } from "../models/networkDevice";

/**
 * Vergleicht die grundlegende Soll-Konfiguration mit der
 * tatsächlich eingelesenen Cisco-Konfiguration.
 *
 * Geprüft werden:
 * - Hostname
 * - Vorhandensein der Interfaces
 * - IP-Adressen
 * - Subnetzmasken
 * - Unerwartete Interfaces
 */
export function compareBasicConfiguration(
    document: vscode.TextDocument,
    expected: NetworkDevice,
    actual: NetworkDevice
): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];
    const lines = document.getText().split(/\r?\n/);

    // Prüft den Hostnamen.
    if (expected.hostname !== actual.hostname) {
        const lineIndex = findLine(lines, /^hostname\s+/i);

        addDiagnostic(
            diagnostics,
            document,
            lineIndex,
            `Falscher Hostname: Erwartet "${expected.hostname}", gefunden "${actual.hostname}".`
        );
    }

    // Prüft jedes erwartete Interface.
    for (const expectedInterface of expected.interfaces) {
        const actualInterface = actual.interfaces.find(
            (item) => item.name.toLowerCase() === expectedInterface.name.toLowerCase()
        );

        if (!actualInterface) {
            diagnostics.push(
                new vscode.Diagnostic(
                    new vscode.Range(0, 0, 0, 0),
                    `Interface ${expectedInterface.name} fehlt in der Konfiguration.`,
                    vscode.DiagnosticSeverity.Error
                )
            );
            continue;
        }

        // IP-Adresse vergleichen.
        if (expectedInterface.ipAddress !== actualInterface.ipAddress) {
            const lineIndex = findInterfaceLine(lines, expectedInterface.name);

            addDiagnostic(
                diagnostics,
                document,
                lineIndex,
                `Falsche IP-Adresse bei ${expectedInterface.name}: Erwartet "${expectedInterface.ipAddress ?? "keine IP-Adresse"}", gefunden "${actualInterface.ipAddress ?? "keine IP-Adresse"}".`
            );
        }

        // Subnetzmaske vergleichen.
        if (expectedInterface.subnetMask !== actualInterface.subnetMask) {
            const lineIndex = findInterfaceLine(lines, expectedInterface.name);

            addDiagnostic(
                diagnostics,
                document,
                lineIndex,
                `Falsche Subnetzmaske bei ${expectedInterface.name}: Erwartet "${expectedInterface.subnetMask ?? "keine Subnetzmaske"}", gefunden "${actualInterface.subnetMask ?? "keine Subnetzmaske"}".`
            );
        }

        // Beschreibung vergleichen.
        if (expectedInterface.description !== actualInterface.description) {
            const lineIndex = findInterfaceLine(lines, expectedInterface.name);

            addDiagnostic(
                diagnostics,
                document,
                lineIndex,
                `Falsche Beschreibung bei ${expectedInterface.name}: Erwartet "${expectedInterface.description ?? "keine Beschreibung"}", gefunden "${actualInterface.description ?? "keine Beschreibung"}".`
            );
        }

        // Interface-Status vergleichen.
        if (expectedInterface.enabled !== actualInterface.enabled) {
            const lineIndex = findInterfaceStatusLine(
                lines,
                expectedInterface.name
            );

            addDiagnostic(
                diagnostics,
                document,
                lineIndex >= 0
                    ? lineIndex
                    : findInterfaceLine(lines, expectedInterface.name),
                `Falscher Status bei ${expectedInterface.name}: Erwartet "${expectedInterface.enabled ? "aktiv" : "deaktiviert"}", gefunden "${actualInterface.enabled ? "aktiv" : "deaktiviert"}".`
            );
        }
    }

    // Prüft, ob nicht vorgesehene Interfaces vorhanden sind.
    for (const actualInterface of actual.interfaces) {
        const expectedInterface = expected.interfaces.find(
            (item) => item.name.toLowerCase() === actualInterface.name.toLowerCase()
        );

        if (!expectedInterface) {
            const lineIndex = findInterfaceLine(lines, actualInterface.name);

            addDiagnostic(
                diagnostics,
                document,
                lineIndex,
                `Unerwartetes Interface ${actualInterface.name} gefunden.`
            );
        }
    }

    return diagnostics;
}

/**
 * Sucht eine Zeile anhand eines regulären Ausdrucks.
 */
function findLine(lines: string[], pattern: RegExp): number {
    return lines.findIndex((line) => pattern.test(line.trim()));
}

/**
 * Sucht den Beginn eines Interface-Abschnitts.
 */
function findInterfaceLine(lines: string[], interfaceName: string): number {
    return findLine(
        lines,
        new RegExp(`^interface\\s+${escapeRegExp(interfaceName)}\\s*$`, "i")
    );
}

function findInterfaceStatusLine(
    lines: string[],
    interfaceName: string
): number {
    const interfaceIndex = findInterfaceLine(lines, interfaceName);

    if (interfaceIndex < 0) {
        return -1;
    }

    for (let index = interfaceIndex + 1; index < lines.length; index++) {
        const command = lines[index].trim();

        // Nächstes Interface oder neuer Konfigurationsabschnitt.
        if (/^interface\s+/i.test(command) || command.startsWith("!")) {
            break;
        }

        if (command === "shutdown" || command === "no shutdown") {
            return index;
        }
    }

    return -1;
}

/**
 * Fügt eine Diagnose an der gefundenen Zeile hinzu.
 */
function addDiagnostic(
    diagnostics: vscode.Diagnostic[],
    document: vscode.TextDocument,
    lineIndex: number,
    message: string
): void {
    const safeLineIndex = lineIndex >= 0
        ? Math.min(lineIndex, document.lineCount - 1)
        : 0;

    const diagnostic = new vscode.Diagnostic(
        document.lineAt(safeLineIndex).range,
        message,
        vscode.DiagnosticSeverity.Error
    );

    diagnostic.source = "TopoCheck Soll-Ist-Vergleich";
    diagnostics.push(diagnostic);
}

/**
 * Maskiert Sonderzeichen für reguläre Ausdrücke.
 */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
