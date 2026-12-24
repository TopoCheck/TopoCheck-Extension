import * as vscode from "vscode";
import { NetworkDevice } from "../models";
import { DhcpProtocol } from "../models/ciscoProtocols";

export function compareDhcpConfiguration(
    document: vscode.TextDocument,
    expected: NetworkDevice,
    actual: NetworkDevice
): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];
    const lines = document.getText().split(/\r?\n/);

    const expectedDhcp = expected.protocols.find(
        protocol => protocol instanceof DhcpProtocol
    ) as DhcpProtocol | undefined;

    const actualDhcp = actual.protocols.find(
        protocol => protocol instanceof DhcpProtocol
    ) as DhcpProtocol | undefined;

    const expectedPools = expectedDhcp?.pools ?? [];
    const actualPools = actualDhcp?.pools ?? [];

    const addDiagnostic = (line: number, message: string): void => {
        const safeLine = Math.max(0, Math.min(line, lines.length - 1));
        const range = new vscode.Range(
            safeLine,
            0,
            safeLine,
            lines[safeLine]?.length ?? 0
        );

        diagnostics.push(
            new vscode.Diagnostic(
                range,
                message,
                vscode.DiagnosticSeverity.Error
            )
        );
    };

    const findPoolLine = (poolName: string): number => {
        const index = lines.findIndex(line =>
            new RegExp(
                `^\\s*ip\\s+dhcp\\s+pool\\s+${escapeRegExp(poolName)}\\s*$`,
                "i"
            ).test(line)
        );

        return index >= 0 ? index : 0;
    };

    const normalizeAddresses = (addresses?: string[]): string[] =>
        [...(addresses ?? [])].sort();

    for (const expectedPool of expectedPools) {
        const actualPool = actualPools.find(
            pool => pool.name === expectedPool.name
        );

        const line = findPoolLine(expectedPool.name);

        if (!actualPool) {
            addDiagnostic(
                line,
                `DHCP-Pool ${expectedPool.name} fehlt.`
            );
            continue;
        }

        const fields: {
            label: string;
            expected: string | undefined;
            actual: string | undefined;
        }[] = [
            {
                label: "Interface",
                expected: expectedPool.interfaceName,
                actual: actualPool.interfaceName
            },
            {
                label: "Netzwerk",
                expected: expectedPool.network,
                actual: actualPool.network
            },
            {
                label: "Subnetzmaske",
                expected: expectedPool.subnetMask,
                actual: actualPool.subnetMask
            },
            {
                label: "Default-Router",
                expected: expectedPool.defaultRouter,
                actual: actualPool.defaultRouter
            },
            {
                label: "DNS-Server",
                expected: expectedPool.dnsServer,
                actual: actualPool.dnsServer
            }
        ];

        for (const field of fields) {
            if (field.expected !== field.actual) {
                addDiagnostic(
                    line,
                    `DHCP-Pool ${expectedPool.name}: ${field.label} stimmt nicht überein. ` +
                    `Erwartet: ${field.expected ?? "nicht gesetzt"}, ` +
                    `vorhanden: ${field.actual ?? "nicht gesetzt"}.`
                );
            }
        }

        const expectedExcluded = normalizeAddresses(
            expectedPool.excludedAddresses
        );
        const actualExcluded = normalizeAddresses(
            actualPool.excludedAddresses
        );

        if (
            JSON.stringify(expectedExcluded) !==
            JSON.stringify(actualExcluded)
        ) {
            addDiagnostic(
                line,
                `DHCP-Pool ${expectedPool.name}: ausgeschlossene IP-Adressen stimmen nicht überein.`
            );
        }
    }

    for (const actualPool of actualPools) {
        const exists = expectedPools.some(
            pool => pool.name === actualPool.name
        );

        if (!exists) {
            addDiagnostic(
                findPoolLine(actualPool.name),
                `Unerwarteter DHCP-Pool ${actualPool.name}.`
            );
        }
    }

    return diagnostics;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}