import * as vscode from "vscode";
import { NetworkDevice } from "../models";
import { StaticRouteProtocol } from "../models/ciscoProtocols";

export function compareStaticRouteConfiguration(
    document: vscode.TextDocument,
    expected: NetworkDevice,
    actual: NetworkDevice
): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];
    const lines = document.getText().split(/\r?\n/);

    const expectedStaticRoutes = expected.protocols.find(
        protocol => protocol instanceof StaticRouteProtocol
    ) as StaticRouteProtocol | undefined;

    const actualStaticRoutes = actual.protocols.find(
        protocol => protocol instanceof StaticRouteProtocol
    ) as StaticRouteProtocol | undefined;

    const expectedRoutes = expectedStaticRoutes?.routes ?? [];
    const actualRoutes = actualStaticRoutes?.routes ?? [];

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

    const findRouteLine = (
        destination: string,
        subnetMask: string
    ): number => {
        const index = lines.findIndex(line => {
            const match = /^\s*ip\s+route\s+(\S+)\s+(\S+)\s+/.exec(line);
            return match?.[1] === destination &&
                match?.[2] === subnetMask;
        });

        return index >= 0 ? index : 0;
    };

    const sameRoute = (
        first: typeof expectedRoutes[number],
        second: typeof actualRoutes[number]
    ): boolean =>
        first.destination === second.destination &&
        first.subnetMask === second.subnetMask &&
        (first.nextHop ?? undefined) === (second.nextHop ?? undefined) &&
        (first.outgoingInterface ?? undefined) ===
            (second.outgoingInterface ?? undefined) &&
        (first.administrativeDistance ?? undefined) ===
            (second.administrativeDistance ?? undefined);

    for (const expectedRoute of expectedRoutes) {
        const actualRoute = actualRoutes.find(route =>
            route.destination === expectedRoute.destination &&
            route.subnetMask === expectedRoute.subnetMask
        );

        const line = findRouteLine(
            expectedRoute.destination,
            expectedRoute.subnetMask
        );

        if (!actualRoute) {
            addDiagnostic(
                line,
                `Statische Route zu ${expectedRoute.destination} ` +
                `mit Maske ${expectedRoute.subnetMask} fehlt.`
            );
            continue;
        }

        if (!sameRoute(expectedRoute, actualRoute)) {
            const differences: string[] = [];

            if (expectedRoute.nextHop !== actualRoute.nextHop) {
                differences.push(
                    `Next Hop: erwartet ${expectedRoute.nextHop ?? "nicht gesetzt"}, ` +
                    `vorhanden ${actualRoute.nextHop ?? "nicht gesetzt"}`
                );
            }

            if (
                expectedRoute.outgoingInterface !==
                actualRoute.outgoingInterface
            ) {
                differences.push(
                    `Ausgangsinterface: erwartet ` +
                    `${expectedRoute.outgoingInterface ?? "nicht gesetzt"}, ` +
                    `vorhanden ${actualRoute.outgoingInterface ?? "nicht gesetzt"}`
                );
            }

            if (
                expectedRoute.administrativeDistance !==
                actualRoute.administrativeDistance
            ) {
                differences.push(
                    `Administrative Distanz: erwartet ` +
                    `${expectedRoute.administrativeDistance ?? "Standard"}, ` +
                    `vorhanden ${actualRoute.administrativeDistance ?? "Standard"}`
                );
            }

            addDiagnostic(
                line,
                `Statische Route zu ${expectedRoute.destination}: ` +
                differences.join("; ") + "."
            );
        }
    }

    for (const actualRoute of actualRoutes) {
        const exists = expectedRoutes.some(route =>
            route.destination === actualRoute.destination &&
            route.subnetMask === actualRoute.subnetMask
        );

        if (!exists) {
            addDiagnostic(
                findRouteLine(
                    actualRoute.destination,
                    actualRoute.subnetMask
                ),
                `Unerwartete statische Route zu ${actualRoute.destination} ` +
                `mit Maske ${actualRoute.subnetMask}.`
            );
        }
    }

    return diagnostics;
}