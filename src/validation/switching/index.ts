/**
 * H4b – Switching-Konfiguration validieren.
 *
 * Drei Prüfebenen, alle ohne VS-Code-Abhängigkeit:
 *   1. Plausibilität  – die Datei allein (immer)
 *   2. Soll-Ist       – gegen die H3b-Planung aus der Topologie (wenn zugeordnet)
 *   3. Verbindungen   – gegen die Konfiguration der Nachbar-Switches (wenn vorhanden)
 */

import type { NetworkDevice } from "../../models";
import { ProtocolType } from "../../models/protocolType";
import type { Topology } from "../../modules/topology/models";
import { DEFAULT_SWITCHING_OPTIONS, planSwitching, switchingInputFromTopology } from "../../generator/switching";
import type { SwitchPlan } from "../../generator/switching/types";
import { analyzeSwitchConfiguration } from "./analyzeSwitchConfig";
import { checkLinks, SwitchLink } from "./checkLinks";
import { compareSwitchConfiguration, CompareOptions } from "./compareSwitchConfig";
import { viewOf } from "./effectiveConfig";
import type { FindingSeverity, SwitchingFinding } from "./findings";

export * from "./findings";
export { indexConfigLines, lineOf } from "./lineIndex";
export type { SwitchLink } from "./checkLinks";

export interface ExpectedSwitch {
    plan: SwitchPlan;
    options: CompareOptions;
    /** Verbindungen zu anderen Switches; peerDevice wird vom Aufrufer befüllt. */
    links: Omit<SwitchLink, "peerDevice">[];
    peerDeviceIds: Map<string, string>;
}

export interface SwitchValidationInput {
    actual: NetworkDevice;
    expected?: ExpectedSwitch;
    /** Geparste Nachbar-Konfigurationen je Hostname. */
    peers?: ReadonlyMap<string, NetworkDevice>;
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = { error: 0, warning: 1, info: 2 };

export function validateSwitchConfiguration(input: SwitchValidationInput): SwitchingFinding[] {
    const view = viewOf(input.actual);
    const findings = [
        ...analyzeSwitchConfiguration(view, { bestPractice: !input.expected }),
        ...(input.expected ? compareSwitchConfiguration(input.expected.plan, view, input.expected.options) : []),
        ...(input.expected && input.peers
            ? checkLinks(input.actual, input.expected.links.map((link) => ({ ...link, peerDevice: input.peers!.get(link.peerHostname) })))
            : [])
    ];
    return dedupe(findings).sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/**
 * Soll-Konfiguration eines Switches aus der gespeicherten Topologie.
 * Verwendet denselben Planer wie die Generierung (H3b) – Soll und Generator können nicht auseinanderlaufen.
 */
export function expectedSwitchFromTopology(topology: Topology, deviceId: string): ExpectedSwitch | undefined {
    const { input } = switchingInputFromTopology(topology);
    const plan = planSwitching(input).switches.find((item) => item.deviceId === deviceId);
    const device = topology.devices.find((item) => item.id === deviceId);
    if (!plan || !device) { return undefined; }

    const owner = new Map<string, { hostname: string; name: string; type: string; deviceId: string }>();
    for (const item of topology.devices) {
        for (const iface of item.interfaces) { owner.set(iface.id, { hostname: item.hostname, name: iface.name, type: item.type, deviceId: item.id }); }
    }
    const links: ExpectedSwitch["links"] = [];
    const peerDeviceIds = new Map<string, string>();
    for (const connection of topology.connections) {
        const a = owner.get(connection.interfaceAId);
        const b = owner.get(connection.interfaceBId);
        if (!a || !b) { continue; }
        const [mine, theirs] = a.deviceId === deviceId ? [a, b] : b.deviceId === deviceId ? [b, a] : [undefined, undefined];
        if (!mine || !theirs || theirs.type !== "switch") { continue; }
        links.push({ localInterface: mine.name, peerHostname: theirs.hostname, peerInterface: theirs.name });
        peerDeviceIds.set(theirs.hostname, theirs.deviceId);
    }

    const chosen = (device.protocols ?? []).some((p) => p.enabled && (p.type === ProtocolType.Stp || p.type === ProtocolType.Rstp));
    return {
        plan, links, peerDeviceIds,
        options: {
            stpModeChosen: chosen,
            secondaryRootPriority: DEFAULT_SWITCHING_OPTIONS.secondaryRootPriority,
            blackholeVlan: DEFAULT_SWITCHING_OPTIONS.blackholeVlan
        }
    };
}

function dedupe(findings: SwitchingFinding[]): SwitchingFinding[] {
    const seen = new Set<string>();
    return findings.filter((finding) => {
        const key = `${finding.code}|${JSON.stringify(finding.location)}`;
        if (seen.has(key)) { return false; }
        seen.add(key);
        return true;
    });
}
