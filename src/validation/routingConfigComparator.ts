
import * as vscode from "vscode";
import { NetworkDevice } from "../models/networkDevice";
import { RipProtocol, OspfProtocol } from "../models/ciscoProtocols";

/**
 * Vergleicht die erwartete RIP-/OSPF-Konfiguration
 * mit der tatsächlich eingelesenen Konfiguration.
 */
export function compareRoutingConfiguration(
    document: vscode.TextDocument,
    expected: NetworkDevice,
    actual: NetworkDevice
): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];

    const lines = document.getText().split(/\r?\n/);

    const expectedRip = expected.protocols.find(
        (protocol): protocol is RipProtocol =>
            protocol instanceof RipProtocol && protocol.enabled
    );

    const actualRip = actual.protocols.find(
        (protocol): protocol is RipProtocol =>
            protocol instanceof RipProtocol && protocol.enabled
    );

    const expectedOspf = expected.protocols.find(
        (protocol): protocol is OspfProtocol =>
            protocol instanceof OspfProtocol && protocol.enabled
    );

    const actualOspf = actual.protocols.find(
        (protocol): protocol is OspfProtocol =>
            protocol instanceof OspfProtocol && protocol.enabled
    );

    function addDiagnostic(message: string, lineIndex: number): void {
        const safeIndex = Math.max(0, Math.min(lineIndex, document.lineCount - 1));

        const diagnostic = new vscode.Diagnostic(
            document.lineAt(safeIndex).range,
            message,
            vscode.DiagnosticSeverity.Error
        );

        diagnostic.source = "TopoCheck Soll-Ist-Vergleich";
        diagnostics.push(diagnostic);
    }

    function findSection(section: string): number {
        return lines.findIndex(line =>
            new RegExp(`^\\s*${section}\\b`, "i").test(line)
        );
    }

    // Unerwartete RIP-Konfiguration erkennen
    if (!expectedRip && actualRip) {
        addDiagnostic(
            "Unerwartete RIP-Konfiguration: RIP ist für diesen Router nicht aktiviert.",
            Math.max(0, findSection("router rip"))
        );
    }

    // Unerwartete OSPF-Konfiguration erkennen
    if (!expectedOspf && actualOspf) {
        addDiagnostic(
            "Unerwartete OSPF-Konfiguration: OSPF ist für diesen Router nicht aktiviert.",
            Math.max(0, findSection("router ospf"))
        );
    }

    // RIP vergleichen
    if (expectedRip && !actualRip) {
        addDiagnostic(
            "RIP-Konfiguration fehlt: Der Befehl 'router rip' wurde nicht gefunden.",
            0
        );
    }

    if (expectedRip && actualRip) {
        const ripLine = findSection("router rip");

        if (expectedRip.version !== actualRip.version) {
            addDiagnostic(
                `Falsche RIP-Version. Erwartet: ${expectedRip.version}, gefunden: ${actualRip.version}.`,
                Math.max(0, ripLine)
            );
        }

        if (expectedRip.noAutoSummary !== actualRip.noAutoSummary) {
            addDiagnostic(
                "Die RIP-Einstellung 'no auto-summary' stimmt nicht mit der Soll-Konfiguration überein.",
                Math.max(0, ripLine)
            );
        }

        for (const network of expectedRip.networks) {
            if (!actualRip.networks.some(item => item.address === network.address)) {
                addDiagnostic(
                    `RIP-Netzwerk fehlt oder ist falsch: ${network.address}.`,
                    Math.max(0, ripLine)
                );
            }
        }

        for (const network of actualRip.networks) {
            if (!expectedRip.networks.some(item => item.address === network.address)) {
                addDiagnostic(
                    `Unerwartetes RIP-Netzwerk: ${network.address}.`,
                    Math.max(0, ripLine)
                );
            }
        }
    }

    // OSPF vergleichen
    if (expectedOspf && !actualOspf) {
        addDiagnostic(
            "OSPF-Konfiguration fehlt: Es wurde kein OSPF-Prozess gefunden.",
            0
        );
    }

    if (expectedOspf && actualOspf) {
        for (const expectedProcess of expectedOspf.processes) {
            const actualProcess = actualOspf.processes.find(
                process => process.processId === expectedProcess.processId
            );

            const ospfLine = findSection(`router ospf ${expectedProcess.processId}`);

            if (!actualProcess) {
                addDiagnostic(
                    `OSPF-Prozess ${expectedProcess.processId} fehlt.`,
                    0
                );
                continue;
            }

            if (expectedProcess.routerId !== actualProcess.routerId) {
                addDiagnostic(
                    `Falsche Router-ID im OSPF-Prozess ${expectedProcess.processId}.`,
                    Math.max(0, ospfLine)
                );
            }

            if (
                expectedProcess.passiveInterfaceDefault !==
                actualProcess.passiveInterfaceDefault
            ) {
                addDiagnostic(
                    `Die Einstellung 'passive-interface default' im OSPF-Prozess ${expectedProcess.processId} ist falsch.`,
                    Math.max(0, ospfLine)
                );
            }

            // Einzelne Passive-Interface-Einstellungen vergleichen
            const interfaceNames = new Set([
                ...Object.keys(expectedProcess.passiveInterfaces),
                ...Object.keys(actualProcess.passiveInterfaces)
            ]);

            for (const interfaceName of interfaceNames) {
                if (
                    expectedProcess.passiveInterfaces[interfaceName] !==
                    actualProcess.passiveInterfaces[interfaceName]
                ) {
                    addDiagnostic(
                        `Falsche Passive-Interface-Einstellung für ${interfaceName} im OSPF-Prozess ${expectedProcess.processId}.`,
                        Math.max(0, ospfLine)
                    );
                }
            }

            for (const network of expectedProcess.networks) {
                const exists = actualProcess.networks.some(
                    item =>
                        item.address === network.address &&
                        item.wildcardMask === network.wildcardMask &&
                        item.area === network.area
                );

                if (!exists) {
                    addDiagnostic(
                        `OSPF-Netzwerk fehlt oder ist falsch: ${network.address} ${network.wildcardMask} area ${network.area}.`,
                        Math.max(0, ospfLine)
                    );
                }
            }

            for (const network of actualProcess.networks) {
                const exists = expectedProcess.networks.some(
                    item =>
                        item.address === network.address &&
                        item.wildcardMask === network.wildcardMask &&
                        item.area === network.area
                );

                if (!exists) {
                    addDiagnostic(
                        `Unerwartetes OSPF-Netzwerk: ${network.address} ${network.wildcardMask} area ${network.area}.`,
                        Math.max(0, ospfLine)
                    );
                }
            }
        }

        for (const actualProcess of actualOspf.processes) {
            if (
                !expectedOspf.processes.some(
                    process => process.processId === actualProcess.processId
                )
            ) {
                addDiagnostic(
                    `Unerwarteter OSPF-Prozess: ${actualProcess.processId}.`,
                    0
                );
            }
        }
    }

    return diagnostics;
}
