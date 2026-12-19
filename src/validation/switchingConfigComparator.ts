import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";

import type { NetworkDevice } from "../models";
import { DeviceType } from "../models/deviceType";
import { parseCiscoConfig } from "../parser";
import type { Topology } from "../modules/topology/models";
import { configFileName, samePath } from "../modules/config/configPaths";
import {
    expectedSwitchFromTopology,
    indexConfigLines,
    lineOf,
    validateSwitchConfiguration,
    type FindingSeverity,
    type SwitchingFinding
} from "./switching";

const SOURCE = "TopoCheck Switching";

const SEVERITY: Record<FindingSeverity, vscode.DiagnosticSeverity> = {
    error: vscode.DiagnosticSeverity.Error,
    warning: vscode.DiagnosticSeverity.Warning,
    info: vscode.DiagnosticSeverity.Information
};

interface PeerConfig {
    device: NetworkDevice;
    uri: vscode.Uri;
    text: string;
}

/**
 * H4b: Switching-Prüfung eines zugeordneten Switches (Plausibilität, Soll-Ist, Verbindungen).
 */
export async function compareSwitchingConfiguration(
    document: vscode.TextDocument,
    topology: Topology,
    deviceId: string,
    actual: NetworkDevice,
    configDirectory?: string
): Promise<vscode.Diagnostic[]> {
    const expected = expectedSwitchFromTopology(topology, deviceId);
    const peers = expected ? await loadPeerConfigs(topology, expected.peerDeviceIds, configDirectory) : new Map<string, PeerConfig>();
    const findings = validateSwitchConfiguration({
        actual,
        expected,
        peers: new Map([...peers].map(([hostname, peer]) => [hostname, peer.device]))
    });
    return toDiagnostics(document, findings, peers);
}

/**
 * Datei ohne Topologie-Zuordnung: nur Plausibilität, aber nur, wenn sie nach Switch aussieht.
 */
export function checkUnmappedSwitchConfiguration(document: vscode.TextDocument): vscode.Diagnostic[] {
    const text = document.getText();
    if (!looksLikeSwitchConfig(text)) { return []; }
    const { device } = parseCiscoConfig(text, { deviceId: "unmapped", deviceType: DeviceType.Switch });
    return device ? toDiagnostics(document, validateSwitchConfiguration({ actual: device }), new Map()) : [];
}

export function looksLikeSwitchConfig(text: string): boolean {
    return /^\s*(?:switchport|spanning-tree|channel-group|vlan\s+\d)/im.test(text);
}

function toDiagnostics(
    document: vscode.TextDocument,
    findings: SwitchingFinding[],
    peers: ReadonlyMap<string, PeerConfig>
): vscode.Diagnostic[] {
    const index = indexConfigLines(document.getText());
    return findings.map((finding) => {
        const diagnostic = new vscode.Diagnostic(
            lineRange(document, lineOf(finding.location, index)),
            finding.suggestion ? `${finding.message}\nVorschlag: ${finding.suggestion}` : finding.message,
            SEVERITY[finding.severity]
        );
        diagnostic.source = SOURCE;
        diagnostic.code = finding.code;

        // Bei Verbindungsfehlern zusätzlich die Gegenstelle verlinken.
        const peer = finding.peer && peers.get(finding.peer.hostname);
        if (finding.peer && peer) {
            const line = lineOf({ kind: "interface", name: finding.peer.interfaceName }, indexConfigLines(peer.text));
            diagnostic.relatedInformation = [new vscode.DiagnosticRelatedInformation(
                new vscode.Location(peer.uri, new vscode.Position(line, 0)),
                `Gegenstelle ${finding.peer.hostname} ${finding.peer.interfaceName}`
            )];
        }
        return diagnostic;
    });
}

/** Markiert die Zeile ab dem ersten Zeichen, damit die Einrückung nicht unterstrichen wird. */
function lineRange(document: vscode.TextDocument, line: number): vscode.Range {
    const safe = Math.max(0, Math.min(line, document.lineCount - 1));
    const textLine = document.lineAt(safe);
    return new vscode.Range(safe, textLine.firstNonWhitespaceCharacterIndex, safe, textLine.text.length);
}

/** Offene (evtl. ungespeicherte) Editoren haben Vorrang vor der Datei auf der Festplatte. */
async function loadPeerConfigs(topology: Topology, peerDeviceIds: ReadonlyMap<string, string>,
    configDirectory?: string): Promise<Map<string, PeerConfig>> {
    const peers = new Map<string, PeerConfig>();
    for (const [hostname, deviceId] of peerDeviceIds) {
        const peer = topology.devices.find((device) => device.id === deviceId);
        if (!peer) { continue; }
        // Never mix generated and user-written switch configurations in a link check.
        const filePath = configDirectory ? path.join(configDirectory, configFileName(peer)) : peer.config?.filePath;
        if (!filePath) { continue; }

        const resolved = path.resolve(filePath);
        const open = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === "file" && samePath(doc.uri.fsPath, resolved));
        const text = open?.getText() ?? await fs.readFile(resolved, "utf8").catch(() => undefined);
        if (text === undefined) { continue; }

        const { device } = parseCiscoConfig(text, { deviceId, deviceType: DeviceType.Switch });
        if (device) { peers.set(hostname, { device, uri: open?.uri ?? vscode.Uri.file(resolved), text }); }
    }
    return peers;
}
