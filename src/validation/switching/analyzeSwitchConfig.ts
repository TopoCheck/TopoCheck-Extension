/**
 * Plausibilitätsprüfung einer Switch-Konfiguration – ohne Topologie.
 *
 * Erkennt Fehler, die sich aus der Datei allein ergeben: In sich widersprüchliche
 * Port- und EtherChannel-Einstellungen, die IOS ignoriert oder mit "suspended" quittiert.
 * Best-Practice-Hinweise (Native VLAN 1, DTP, STP-Modus) werden nur gemeldet, wenn
 * keine Soll-Konfiguration vorliegt – sonst deckt der Soll-Ist-Vergleich sie genauer ab.
 */

import type { NetworkInterface } from "../../models";
import {
    SwitchView, accessVlanOf, allowedVlansOf, channelProtocolOf, modeOf, nativeVlanOf, portfastOf
} from "./effectiveConfig";
import { shortName, SwitchingFinding } from "./findings";

export interface AnalyzeOptions {
    /** false, wenn ein Soll-Ist-Vergleich läuft und Best Practice bereits aus dem Soll kommt. */
    bestPractice: boolean;
}

/** LACP bündelt bis zu 16 Ports, davon sind höchstens 8 gleichzeitig aktiv. */
const MAX_ACTIVE_MEMBERS = 8;

export function analyzeSwitchConfiguration(view: SwitchView, options: AnalyzeOptions): SwitchingFinding[] {
    return [
        ...checkVlanReferences(view),
        ...checkPorts(view, options),
        ...checkSpanningTree(view, options),
        ...checkEtherChannels(view)
    ];
}

// ---------------------------------------------------------------------------
// VLANs
// ---------------------------------------------------------------------------

function checkVlanReferences(view: SwitchView): SwitchingFinding[] {
    if (view.vlans.size === 0 && !view.ports.some((p) => p.switchport?.accessVlan || p.switchport?.nativeVlan)) {
        return [];
    }
    const findings: SwitchingFinding[] = [];
    for (const port of [...view.ports, ...view.portChannels.values()]) {
        const mode = modeOf(port);
        const used: [number, "switchport access vlan" | "switchport trunk native vlan"][] = [];
        if (mode !== "trunk" && port.switchport?.accessVlan !== undefined) { used.push([accessVlanOf(port), "switchport access vlan"]); }
        if (mode === "trunk" && port.switchport?.nativeVlan !== undefined) { used.push([nativeVlanOf(port), "switchport trunk native vlan"]); }
        for (const [vlan, command] of used) {
            if (vlan === 1 || view.vlans.has(vlan)) { continue; }
            findings.push({
                code: "VLAN_NOT_DEFINED", category: "vlan", severity: "warning",
                location: { kind: "interface", name: port.name, command },
                message: `${shortName(port.name)} verwendet VLAN ${vlan}, das auf diesem Switch nicht angelegt ist. ` +
                    "IOS legt es beim Einfügen zwar automatisch an, aber ohne Namen; über Trunks wird es auf anderen Switches nicht bekannt gemacht.",
                suggestion: `vlan ${vlan}\n name <Name>`
            });
        }
    }
    return findings;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

function checkPorts(view: SwitchView, options: AnalyzeOptions): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    for (const port of view.ports) {
        const mode = modeOf(port);
        const sw = port.switchport;
        if (mode === "access" && (sw?.nativeVlan !== undefined || sw?.allowedVlans !== undefined)) {
            findings.push({
                code: "PORT_SETTINGS_IGNORED", category: "port", severity: "warning",
                location: { kind: "interface", name: port.name, command: sw?.nativeVlan !== undefined ? "switchport trunk native vlan" : "switchport trunk allowed vlan" },
                message: `${shortName(port.name)} ist ein Access-Port, hat aber Trunk-Einstellungen. IOS ignoriert sie – vermutlich ist der Port-Modus falsch.`
            });
        }
        if (mode === "trunk" && sw?.accessVlan !== undefined) {
            findings.push({
                code: "PORT_SETTINGS_IGNORED", category: "port", severity: "warning",
                location: { kind: "interface", name: port.name, command: "switchport access vlan" },
                message: `${shortName(port.name)} ist ein Trunk, hat aber ein Access-VLAN. IOS ignoriert es – vermutlich ist der Port-Modus falsch.`
            });
        }
        if (mode === "trunk" && port.spanningTree?.portfast) {
            findings.push({
                code: "PORTFAST_ON_TRUNK", category: "stp", severity: "warning",
                location: { kind: "interface", name: port.name, command: "spanning-tree portfast" },
                message: `PortFast auf dem Trunk ${shortName(port.name)} ist wirkungslos (IOS: "will only have effect when the interface is in a non-trunking mode"). ` +
                    "Trunks führen zu Switches – dort muss STP normal durchlaufen, sonst drohen Schleifen.",
                suggestion: "no spanning-tree portfast"
            });
        }
        if (!options.bestPractice || !port.enabled) { continue; }
        if (mode === "trunk" && nativeVlanOf(port) === 1) {
            findings.push({
                code: "NATIVE_VLAN_DEFAULT", category: "port", severity: "warning",
                location: { kind: "interface", name: port.name, command: "switchport mode" },
                message: `Trunk ${shortName(port.name)} verwendet das Standard-Native-VLAN 1. Ein eigenes, ungenutztes Native VLAN schützt vor VLAN-Hopping (Double Tagging).`,
                suggestion: "switchport trunk native vlan 99"
            });
        }
        if (mode === "trunk" && !sw?.nonegotiate) {
            findings.push({
                code: "DTP_ACTIVE", category: "port", severity: "warning",
                location: { kind: "interface", name: port.name, command: "switchport mode" },
                message: `Auf dem Trunk ${shortName(port.name)} ist DTP aktiv. Ein Angreifer könnte sich als Switch ausgeben und einen Trunk aushandeln (Switch Spoofing).`,
                suggestion: "switchport nonegotiate"
            });
        }
        if (mode === "access" && accessVlanOf(port) === 1) {
            findings.push({
                code: "ACCESS_PORT_IN_VLAN1", category: "port", severity: "warning",
                location: { kind: "interface", name: port.name, command: "switchport mode" },
                message: `Access-Port ${shortName(port.name)} liegt im Standard-VLAN 1. Endgeräte gehören in ein eigenes VLAN.`,
                suggestion: "switchport access vlan <VLAN>"
            });
        }
    }
    return findings;
}

// ---------------------------------------------------------------------------
// Spanning Tree
// ---------------------------------------------------------------------------

function checkSpanningTree(view: SwitchView, options: AnalyzeOptions): SwitchingFinding[] {
    if (!options.bestPractice || view.stp?.mode) { return []; }
    return [{
        code: "STP_MODE_DEFAULT", category: "stp", severity: "warning",
        location: { kind: "global", command: "spanning-tree mode" },
        message: "Kein spanning-tree mode konfiguriert – IOS verwendet PVST+ (802.1D). Nach einer Topologieänderung dauert es 30–50 s, bis Ports wieder weiterleiten.",
        suggestion: "spanning-tree mode rapid-pvst"
    }];
}

// ---------------------------------------------------------------------------
// EtherChannel – entspricht den Prüfungen, mit denen IOS Mitglieder "suspended" setzt
// ---------------------------------------------------------------------------

function checkEtherChannels(view: SwitchView): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const groups = new Map<number, NetworkInterface[]>();
    for (const port of view.ports) {
        if (port.channelGroup) {
            groups.set(port.channelGroup.group, [...(groups.get(port.channelGroup.group) ?? []), port]);
        }
    }

    for (const [group, members] of [...groups].sort(([a], [b]) => a - b)) {
        const first = members[0];
        const at = (port: NetworkInterface) => ({ kind: "interface" as const, name: port.name, command: "channel-group" as const });
        const names = members.map((m) => shortName(m.name)).join(", ");

        const protocols = new Set(members.map((m) => channelProtocolOf(m.channelGroup!.mode)));
        if (protocols.size > 1) {
            findings.push({
                code: "CHANNEL_MODE_MIXED", category: "etherchannel", severity: "error", location: at(first),
                message: `Po${group} mischt ${[...protocols].join(" und ")} (${names}). IOS lehnt das ab – alle Mitglieder brauchen dasselbe Protokoll.`
            });
        } else if (members.some((m) => m.channelGroup!.mode === "on")) {
            findings.push({
                code: "CHANNEL_MODE_ON", category: "etherchannel", severity: "warning", location: at(first),
                message: `Po${group} ist statisch gebündelt (mode on). Ohne Aushandlung erkennt der Switch keine Fehlverkabelung – ist die Gegenseite nicht gleich konfiguriert, entstehen Schleifen.`,
                suggestion: `channel-group ${group} mode active`
            });
        }

        if (members.length === 1) {
            findings.push({
                code: "CHANNEL_SINGLE_MEMBER", category: "etherchannel", severity: "warning", location: at(first),
                message: `Po${group} hat nur ein Mitglied (${names}). Ein EtherChannel bringt erst ab zwei parallelen Links Bandbreite und Redundanz.`
            });
        }
        if (members.length > MAX_ACTIVE_MEMBERS) {
            findings.push({
                code: "CHANNEL_TOO_MANY_MEMBERS", category: "etherchannel", severity: "warning", location: at(members[MAX_ACTIVE_MEMBERS]),
                message: `Po${group} hat ${members.length} Mitglieder. Höchstens ${MAX_ACTIVE_MEMBERS} sind gleichzeitig aktiv, die übrigen sind nur Reserve (LACP hot-standby).`
            });
        }

        const types = new Set(members.map((m) => m.type));
        if (types.size > 1) {
            findings.push({
                code: "CHANNEL_SPEED_MIXED", category: "etherchannel", severity: "error", location: at(first),
                message: `Po${group} bündelt Ports mit unterschiedlicher Geschwindigkeit (${names}). IOS setzt die abweichenden Ports auf "suspended".`
            });
        }

        // Alle Mitglieder (und das Port-channel-Interface) müssen identisch konfiguriert sein.
        const reference = describePort(first);
        for (const member of members.slice(1)) {
            const difference = differenceOf(reference, describePort(member));
            if (difference) {
                findings.push({
                    code: "CHANNEL_MEMBER_INCONSISTENT", category: "etherchannel", severity: "error",
                    location: { kind: "interface", name: member.name, command: "switchport mode" },
                    message: `${shortName(member.name)} ist anders konfiguriert als ${shortName(first.name)} (${difference}). ` +
                        `IOS setzt das Mitglied von Po${group} auf "suspended" – alle Mitglieder brauchen identische Switchport-Einstellungen.`
                });
            }
        }

        const portChannel = view.portChannels.get(group);
        if (!portChannel) {
            findings.push({
                code: "CHANNEL_INTERFACE_MISSING", category: "etherchannel", severity: "warning", location: at(first),
                message: `interface Port-channel${group} ist nicht konfiguriert. IOS legt es zwar an, Trunk-Einstellungen gehören aber auf das Port-channel – sie werden von dort auf alle Mitglieder übertragen.`,
                suggestion: `interface Port-channel${group}\n switchport mode trunk`
            });
        } else {
            const difference = differenceOf(describePort(portChannel), reference);
            if (difference) {
                findings.push({
                    code: "CHANNEL_MEMBER_INCONSISTENT", category: "etherchannel", severity: "error",
                    location: { kind: "interface", name: portChannel.name, command: "switchport mode" },
                    message: `Port-channel${group} passt nicht zu seinen Mitgliedern (${difference}). Die Mitglieder gehen dadurch in "suspended".`
                });
            }
        }

        for (const member of members) {
            if (portfastOf(member, view)) {
                findings.push({
                    code: "PORTFAST_TOWARDS_SWITCH", category: "stp", severity: "error",
                    location: { kind: "interface", name: member.name, command: "spanning-tree portfast" },
                    message: `PortFast auf ${shortName(member.name)}: EtherChannel-Mitglieder führen zu einem Switch. PortFast überspringt dort die Schleifenprüfung von STP.`,
                    suggestion: "no spanning-tree portfast"
                });
            }
        }
    }
    return findings;
}

interface PortDescription { mode: string; access: number; native: number; allowed: string }

function describePort(port: NetworkInterface): PortDescription {
    const allowed = allowedVlansOf(port);
    return {
        mode: modeOf(port) ?? "dynamic auto",
        access: accessVlanOf(port),
        native: nativeVlanOf(port),
        allowed: allowed ? [...allowed].sort((a, b) => a - b).join(",") : "all"
    };
}

function differenceOf(a: PortDescription, b: PortDescription): string | undefined {
    if (a.mode !== b.mode) { return `Modus ${b.mode} statt ${a.mode}`; }
    if (a.mode === "trunk" && a.native !== b.native) { return `Native VLAN ${b.native} statt ${a.native}`; }
    if (a.mode === "trunk" && a.allowed !== b.allowed) { return `Allowed VLANs ${b.allowed} statt ${a.allowed}`; }
    if (a.mode !== "trunk" && a.access !== b.access) { return `Access-VLAN ${b.access} statt ${a.access}`; }
    return undefined;
}
