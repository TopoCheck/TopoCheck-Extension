/**
 * Soll-Ist-Vergleich: geplante Switching-Konfiguration (H3b, SwitchPlan) gegen die
 * vom Benutzer geschriebene und geparste Konfiguration.
 *
 * Grundsätze:
 *  - Verglichen werden wirksame Werte (IOS-Standards eingerechnet), nicht Textzeilen.
 *  - Ist ein Port grundsätzlich falsch (fehlt, falscher Modus), werden seine Details
 *    nicht mehr geprüft – ein Fehler, eine Meldung, keine Folgefehler.
 */

import type { NetworkInterface } from "../../models";
import type { PortChannelPlan, PortPlan, SwitchPlan } from "../../generator/switching/types";
import {
    DEFAULT_BRIDGE_PRIORITY, SwitchView, accessVlanOf, allowedVlansOf, bpduGuardOf, channelProtocolOf,
    isLacp, modeOf, nativeVlanOf, portfastOf
} from "./effectiveConfig";
import { shortName, SwitchingFinding, vlanList } from "./findings";

export interface CompareOptions {
    /** Hat der Benutzer STP oder RSTP für diesen Switch gewählt? Sonst ist der IOS-Standard zulässig. */
    stpModeChosen: boolean;
    /** Priority der Secondary Root (zur Prüfung, ob die Primary sicher gewinnt). */
    secondaryRootPriority: number;
    /** Blackhole-VLAN für ungenutzte Ports. */
    blackholeVlan: number;
}

export function compareSwitchConfiguration(plan: SwitchPlan, view: SwitchView, options: CompareOptions): SwitchingFinding[] {
    const actualPorts = new Map(view.ports.map((p) => [p.name, p]));
    return [
        ...(plan.vlanEnabled ? compareVlans(plan, view, options) : []),
        ...comparePorts(plan, actualPorts, view, options),
        ...compareSpanningTree(plan, view, options),
        ...compareEtherChannels(plan, actualPorts)
    ];
}

// ---------------------------------------------------------------------------
// VLANs
// ---------------------------------------------------------------------------

function compareVlans(plan: SwitchPlan, view: SwitchView, options: CompareOptions): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const planned = new Set(plan.vlans.map((v) => v.vlanId));
    for (const vlan of plan.vlans) {
        if (!view.vlans.has(vlan.vlanId)) {
            const blackhole = vlan.vlanId === options.blackholeVlan;
            findings.push({
                code: "VLAN_MISSING", category: "vlan", severity: blackhole ? "warning" : "error",
                location: { kind: "vlan", vlanId: vlan.vlanId },
                message: blackhole
                    ? `VLAN ${vlan.vlanId} (${vlan.name}) fehlt. Ungenutzte Ports sollen in diesem ungenutzten VLAN liegen statt in VLAN 1.`
                    : `VLAN ${vlan.vlanId} (${vlan.name}) fehlt. Ohne das VLAN verwirft der Switch dessen Frames – auch als Transit-Switch auf dem Weg zu einem anderen Switch.`,
                suggestion: `vlan ${vlan.vlanId}\n name ${vlan.name}`
            });
            continue;
        }
        const actualName = view.vlans.get(vlan.vlanId);
        if (vlan.name && actualName !== vlan.name) {
            findings.push({
                code: "VLAN_NAME_MISMATCH", category: "vlan", severity: "warning",
                location: { kind: "vlan", vlanId: vlan.vlanId },
                message: actualName === undefined
                    ? `VLAN ${vlan.vlanId} hat keinen Namen (IOS vergibt VLAN${String(vlan.vlanId).padStart(4, "0")}). Geplant ist "${vlan.name}".`
                    : `VLAN ${vlan.vlanId} heißt "${actualName}", geplant ist "${vlan.name}". Einheitliche Namen erleichtern die Fehlersuche über mehrere Switches.`,
                suggestion: `vlan ${vlan.vlanId}\n name ${vlan.name}`
            });
        }
    }
    for (const vlanId of view.vlans.keys()) {
        if (vlanId !== 1 && !planned.has(vlanId)) {
            findings.push({
                code: "VLAN_UNEXPECTED", category: "vlan", severity: "info",
                location: { kind: "vlan", vlanId },
                message: `VLAN ${vlanId} ist nicht Teil der geplanten Topologie.`
            });
        }
    }
    return findings;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

function comparePorts(plan: SwitchPlan, actualPorts: Map<string, NetworkInterface>, view: SwitchView,
    options: CompareOptions): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const unconfiguredUnused: string[] = [];

    for (const planned of plan.ports) {
        const actual = actualPorts.get(planned.name);
        if (planned.role === "unused") {
            if (!actual) { unconfiguredUnused.push(planned.name); continue; }
            findings.push(...compareUnusedPort(actual, plan, options));
            continue;
        }
        if (!actual) {
            findings.push({
                code: "PORT_MISSING", category: "port", severity: "error", location: { kind: "device" },
                message: `${shortName(planned.name)} (${planned.description ?? planned.role}) ist nicht konfiguriert.`,
                suggestion: `interface ${planned.name}`
            });
            continue;
        }
        if (!actual.enabled) {
            findings.push({
                code: "PORT_SHUTDOWN", category: "port", severity: "error",
                location: { kind: "interface", name: actual.name, command: "shutdown" },
                message: `${shortName(actual.name)} ist abgeschaltet, wird laut Topologie aber verwendet (${planned.description ?? planned.role}).`,
                suggestion: "no shutdown"
            });
        }
        if (plan.vlanEnabled && planned.switchport) {
            findings.push(...compareSwitchport(planned, actual));
        }
        findings.push(...compareEdgeProtection(planned, actual, view));
    }

    if (unconfiguredUnused.length) {
        findings.push({
            code: "UNUSED_PORT_ACTIVE", category: "port", severity: "warning", location: { kind: "device" },
            message: `Ungenutzte Ports sind nicht konfiguriert und damit aktiv in VLAN 1: ${unconfiguredUnused.map(shortName).join(", ")}. ` +
                "Ein dort angestecktes fremdes Gerät hätte sofort Netzzugang.",
            suggestion: `interface range ${unconfiguredUnused.map(shortName).join(" , ")}\n switchport mode access\n switchport access vlan ${options.blackholeVlan}\n shutdown`
        });
    }
    return findings;
}

function compareUnusedPort(actual: NetworkInterface, plan: SwitchPlan, options: CompareOptions): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    if (actual.enabled) {
        findings.push({
            code: "UNUSED_PORT_ACTIVE", category: "port", severity: "warning",
            location: { kind: "interface", name: actual.name, command: "shutdown" },
            message: `${shortName(actual.name)} wird nicht verwendet, ist aber eingeschaltet. Ungenutzte Ports abschalten, damit kein fremdes Gerät Zugang erhält.`,
            suggestion: "shutdown"
        });
    }
    if (plan.vlanEnabled && actual.enabled && modeOf(actual) !== "trunk" && accessVlanOf(actual) === 1) {
        findings.push({
            code: "ACCESS_PORT_IN_VLAN1", category: "port", severity: "warning",
            location: { kind: "interface", name: actual.name, command: "switchport access vlan" },
            message: `${shortName(actual.name)} liegt in VLAN 1. Ungenutzte Ports gehören in ein ungenutztes VLAN (hier ${options.blackholeVlan}).`,
            suggestion: `switchport access vlan ${options.blackholeVlan}`
        });
    }
    return findings;
}

function compareSwitchport(planned: PortPlan, actual: NetworkInterface): SwitchingFinding[] {
    const expected = planned.switchport!;
    const at = (command: Parameters<typeof location>[1]) => location(actual, command);
    const actualMode = modeOf(actual);

    if (actualMode === undefined) {
        return [{
            code: "PORT_MODE_NOT_SET", category: "port", severity: "error", location: at("switchport mode"),
            message: `${shortName(actual.name)}: Kein switchport mode. Ein 2960 steht dann auf "dynamic auto" und handelt den Modus per DTP aus – ` +
                `mit einer Gegenstelle ohne DTP (nonegotiate) entsteht kein Trunk. Geplant: ${expected.mode}.`,
            suggestion: `switchport mode ${expected.mode}`
        }];
    }
    if (actualMode !== expected.mode) {
        return [{
            code: "PORT_MODE_MISMATCH", category: "port", severity: "error", location: at("switchport mode"),
            message: `${shortName(actual.name)} ist ${actualMode === "trunk" ? "ein Trunk" : "ein Access-Port"}, geplant ist ` +
                `${expected.mode === "trunk" ? "ein Trunk" : "ein Access-Port"} (${planned.description ?? planned.role}).` +
                (expected.mode === "trunk" ? " Über einen Access-Port wird nur ein VLAN übertragen." : " Endgeräte verstehen keine 802.1Q-Tags."),
            suggestion: `switchport mode ${expected.mode}`
        }];
    }

    const findings: SwitchingFinding[] = [];
    if (expected.mode === "access") {
        const wanted = expected.accessVlan ?? 1;
        if (accessVlanOf(actual) !== wanted) {
            findings.push({
                code: "ACCESS_VLAN_MISMATCH", category: "port", severity: "error", location: at("switchport access vlan"),
                message: `${shortName(actual.name)} liegt in VLAN ${accessVlanOf(actual)}, geplant ist VLAN ${wanted}. Das angeschlossene Gerät landet im falschen Netz.`,
                suggestion: `switchport access vlan ${wanted}`
            });
        }
        return findings;
    }

    const wantedNative = expected.nativeVlan ?? 1;
    if (nativeVlanOf(actual) !== wantedNative) {
        findings.push({
            code: "NATIVE_VLAN_MISMATCH", category: "port", severity: "error", location: at("switchport trunk native vlan"),
            message: `Native VLAN von ${shortName(actual.name)} ist ${nativeVlanOf(actual)}, geplant ist ${wantedNative}. ` +
                "Weicht es von der Gegenstelle ab, landet ungetaggter Verkehr im falschen VLAN (CDP meldet NATIVE_VLAN_MISMATCH).",
            suggestion: `switchport trunk native vlan ${wantedNative}`
        });
    }
    const wantedAllowed = new Set(expected.allowedVlans ?? []);
    const actualAllowed = allowedVlansOf(actual);
    const missing = [...wantedAllowed].filter((vlan) => actualAllowed && !actualAllowed.has(vlan));
    if (missing.length) {
        findings.push({
            code: "ALLOWED_VLANS_MISSING", category: "port", severity: "error", location: at("switchport trunk allowed vlan"),
            message: `Trunk ${shortName(actual.name)} lässt VLAN ${vlanList(missing)} nicht durch. Geräte in diesen VLANs erreichen einander über diesen Link nicht.`,
            suggestion: `switchport trunk allowed vlan ${vlanList(wantedAllowed)}`
        });
    }
    const extra = actualAllowed === undefined ? undefined : [...actualAllowed].filter((vlan) => !wantedAllowed.has(vlan));
    if (actualAllowed === undefined || extra!.length) {
        findings.push({
            code: "ALLOWED_VLANS_EXTRA", category: "port", severity: "warning", location: at(actualAllowed === undefined ? "switchport mode" : "switchport trunk allowed vlan"),
            message: actualAllowed === undefined
                ? `Trunk ${shortName(actual.name)} lässt alle VLANs durch (IOS-Standard). Nur benötigte VLANs erlauben: weniger Broadcasts, kleinere Angriffsfläche.`
                : `Trunk ${shortName(actual.name)} lässt zusätzlich VLAN ${vlanList(extra!)} durch, die hier nicht benötigt werden.`,
            suggestion: `switchport trunk allowed vlan ${vlanList(wantedAllowed)}`
        });
    }
    if (planned.nonegotiate && !actual.switchport?.nonegotiate) {
        findings.push({
            code: "DTP_ACTIVE", category: "port", severity: "warning", location: at("switchport mode"),
            message: `Auf dem Trunk ${shortName(actual.name)} ist DTP aktiv. Ein Angreifer könnte sich als Switch ausgeben und einen Trunk aushandeln (Switch Spoofing).`,
            suggestion: "switchport nonegotiate"
        });
    }
    return findings;
}

/** PortFast/BPDU Guard gehören genau auf Ports zu Endgeräten – nie Richtung Switch. */
function compareEdgeProtection(planned: PortPlan, actual: NetworkInterface, view: SwitchView): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const towardsSwitch = planned.role === "trunk" || planned.role === "channel-member";
    if (towardsSwitch && portfastOf(actual, view) && modeOf(actual) !== "trunk" && !actual.channelGroup) {
        // Trunk- und Channel-Ports meldet bereits die Plausibilitätsprüfung.
        findings.push({
            code: "PORTFAST_TOWARDS_SWITCH", category: "stp", severity: "error", location: location(actual, "spanning-tree portfast"),
            message: `PortFast auf ${shortName(actual.name)}, obwohl dort laut Topologie ein Switch angeschlossen ist. PortFast überspringt die Schleifenprüfung von STP.`,
            suggestion: "no spanning-tree portfast"
        });
    }
    if (planned.portfast && !portfastOf(actual, view)) {
        findings.push({
            code: "PORTFAST_MISSING", category: "stp", severity: "warning", location: location(actual, "spanning-tree portfast"),
            message: `${shortName(actual.name)} führt zu einem Endgerät, hat aber kein PortFast. Das Gerät wartet nach dem Einstecken 30 s (bei RSTP mehrere Sekunden), bis der Port weiterleitet – DHCP kann dabei scheitern.`,
            suggestion: "spanning-tree portfast"
        });
    }
    if (planned.bpduGuard && !bpduGuardOf(actual, view)) {
        findings.push({
            code: "BPDUGUARD_MISSING", category: "stp", severity: "warning", location: location(actual, "spanning-tree bpduguard"),
            message: `${shortName(actual.name)} hat kein BPDU Guard. Wird dort ein Switch angesteckt, schaltet BPDU Guard den Port ab (err-disabled), bevor eine Schleife entsteht.`,
            suggestion: "spanning-tree bpduguard enable"
        });
    }
    return findings;
}

function location(port: NetworkInterface, command: NonNullable<Extract<SwitchingFinding["location"], { kind: "interface" }>["command"]>): SwitchingFinding["location"] {
    return { kind: "interface", name: port.name, command };
}

// ---------------------------------------------------------------------------
// Spanning Tree
// ---------------------------------------------------------------------------

function compareSpanningTree(plan: SwitchPlan, view: SwitchView, options: CompareOptions): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const expectedMode = plan.stp.mode;
    const actualMode = view.stp?.mode;
    const modeName = (mode: string | undefined) => mode === "rapid-pvst" ? "Rapid PVST+ (RSTP)" : mode === "mst" ? "MST" : "PVST+ (STP)";

    if (actualMode === undefined) {
        // IOS-Standard ist PVST+: Fehlt der Befehl, läuft trotzdem STP – nur eben nicht RSTP.
        if (expectedMode === "rapid-pvst" && options.stpModeChosen) {
            findings.push({
                code: "STP_MODE_MISSING", category: "stp", severity: "error", location: { kind: "global", command: "spanning-tree mode" },
                message: "Fehlende STP-Konfiguration: Für diesen Switch ist RSTP gewählt, es fehlt aber spanning-tree mode rapid-pvst. " +
                    "Ohne den Befehl läuft PVST+ mit 30–50 s Umschaltzeit.",
                suggestion: "spanning-tree mode rapid-pvst"
            });
        } else if (!options.stpModeChosen) {
            findings.push({
                code: "STP_MODE_DEFAULT", category: "stp", severity: "warning", location: { kind: "global", command: "spanning-tree mode" },
                message: "Kein spanning-tree mode konfiguriert – IOS verwendet PVST+. Empfohlen ist RSTP (spanning-tree mode rapid-pvst), das in wenigen Sekunden umschaltet.",
                suggestion: "spanning-tree mode rapid-pvst"
            });
        }
    } else if (options.stpModeChosen && actualMode !== expectedMode) {
        findings.push({
            code: "STP_MODE_MISMATCH", category: "stp", severity: "error", location: { kind: "global", command: "spanning-tree mode" },
            message: `Spanning-Tree-Modus ist ${modeName(actualMode)}, gewählt wurde ${modeName(expectedMode)}. ` +
                "Gemischte Modi funktionieren zwar, die Domäne fällt an den Grenzen aber auf die langsame Umschaltung zurück.",
            suggestion: `spanning-tree mode ${expectedMode}`
        });
    }

    findings.push(...compareRootPriority(plan, view, options));
    return findings;
}

/** PVST+ berechnet je VLAN einen eigenen Baum – die Root-Rolle wird daher je VLAN geprüft. */
function compareRootPriority(plan: SwitchPlan, view: SwitchView, options: CompareOptions): SwitchingFinding[] {
    const vlans = plan.stp.vlans;
    const explicit = (vlan: number) => view.stp?.priorities[vlan];
    const macro = (vlan: number) => view.stp?.rootMacros[vlan];
    const at = { kind: "global" as const, command: "spanning-tree vlan" as const };
    const findings: SwitchingFinding[] = [];
    const role = plan.stp.rootRole;

    if (role === "primary") {
        const missing = vlans.filter((v) => explicit(v) === undefined && macro(v) === undefined);
        const weak = vlans.filter((v) => (explicit(v) ?? 0) >= options.secondaryRootPriority);
        const viaMacro = vlans.filter((v) => explicit(v) === undefined && macro(v) === "primary");
        if (missing.length) {
            findings.push({
                code: "STP_ROOT_PRIORITY_MISSING", category: "stp", severity: "error", location: at,
                message: `Dieser Switch soll Root-Bridge sein (am Router/Zentrum der Topologie), hat für VLAN ${vlanList(missing)} aber keine Priority. ` +
                    "Dann gewinnt der Switch mit der niedrigsten MAC-Adresse – oft ein alter Access-Switch am Rand.",
                suggestion: `spanning-tree vlan ${vlanList(vlans)} priority ${plan.stp.priority}`
            });
        }
        if (weak.length) {
            findings.push({
                code: "STP_ROOT_PRIORITY_WEAK", category: "stp", severity: "error", location: at,
                message: `Priority ${explicit(weak[0])} für VLAN ${vlanList(weak)} ist zu hoch: Der Backup-Switch hat ${options.secondaryRootPriority}. ` +
                    "Bei Gleichstand entscheidet die MAC-Adresse, sonst wird der Backup zur Root.",
                suggestion: `spanning-tree vlan ${vlanList(vlans)} priority ${plan.stp.priority}`
            });
        }
        if (viaMacro.length) {
            findings.push({
                code: "STP_ROOT_MACRO", category: "stp", severity: "warning", location: at,
                message: `"root primary" (VLAN ${vlanList(viaMacro)}) ist ein Makro: IOS berechnet beim Eingeben einmalig eine Priority (meist 24576). ` +
                    `Hat ein anderer Switch später eine niedrigere Priority (hier der Backup mit ${options.secondaryRootPriority}), verliert dieser Switch die Root-Rolle.`,
                suggestion: `spanning-tree vlan ${vlanList(vlans)} priority ${plan.stp.priority}`
            });
        }
    } else if (role === "secondary") {
        const missing = vlans.filter((v) => explicit(v) === undefined && macro(v) === undefined);
        const tooLow = vlans.filter((v) => (explicit(v) ?? Infinity) < options.secondaryRootPriority);
        if (missing.length) {
            findings.push({
                code: "STP_SECONDARY_MISSING", category: "stp", severity: "warning", location: at,
                message: `Dieser Switch ist als Backup-Root geplant, hat für VLAN ${vlanList(missing)} aber keine Priority. ` +
                    "Fällt die Root aus, entscheidet sonst die MAC-Adresse über die neue Root.",
                suggestion: `spanning-tree vlan ${vlanList(vlans)} priority ${plan.stp.priority}`
            });
        }
        if (tooLow.length) {
            findings.push({
                code: "STP_UNEXPECTED_ROOT", category: "stp", severity: "error", location: at,
                message: `Priority ${explicit(tooLow[0])} für VLAN ${vlanList(tooLow)} ist niedriger als die des Backups – dieser Switch konkurriert mit der geplanten Root-Bridge.`,
                suggestion: `spanning-tree vlan ${vlanList(vlans)} priority ${plan.stp.priority}`
            });
        }
    } else {
        const competing = vlans.filter((v) => (explicit(v) ?? DEFAULT_BRIDGE_PRIORITY) <= options.secondaryRootPriority || macro(v) !== undefined);
        if (competing.length) {
            findings.push({
                code: "STP_UNEXPECTED_ROOT", category: "stp", severity: "error", location: at,
                message: `Dieser Switch ist nicht als Root geplant, bewirbt sich aber für VLAN ${vlanList(competing)} mit niedriger Priority bzw. root-Makro. ` +
                    "Er kann die Root-Rolle übernehmen und den Verkehr über einen ungünstigen Weg lenken.",
                suggestion: `no spanning-tree vlan ${vlanList(competing)} priority`
            });
        }
    }
    return findings;
}

// ---------------------------------------------------------------------------
// EtherChannel
// ---------------------------------------------------------------------------

function compareEtherChannels(plan: SwitchPlan, actualPorts: Map<string, NetworkInterface>): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const plannedMembers = new Set<string>();

    for (const channel of plan.portChannels) {
        const members = channel.memberInterfaceIds
            .map((id) => plan.ports.find((p) => p.interfaceId === id)!)
            .map((p) => ({ planned: p, actual: actualPorts.get(p.name) }))
            .filter((m): m is { planned: PortPlan; actual: NetworkInterface } => m.actual !== undefined);
        members.forEach((m) => plannedMembers.add(m.planned.name));
        findings.push(...compareChannel(channel, members));
    }

    for (const [name, actual] of actualPorts) {
        if (actual.channelGroup && !plannedMembers.has(name)) {
            const planned = plan.ports.find((p) => p.name === name);
            findings.push({
                code: "CHANNEL_UNEXPECTED", category: "etherchannel", severity: "error",
                location: { kind: "interface", name, command: "channel-group" },
                message: `${shortName(name)} ist in Po${actual.channelGroup.group}, laut Topologie gibt es hier aber keine parallelen Links zum selben Switch` +
                    `${planned?.description ? ` (${planned.description})` : ""}. Ein EtherChannel braucht mindestens zwei gleichartige Verbindungen zum selben Nachbarn.`,
                suggestion: "no channel-group"
            });
        }
    }
    return findings;
}

function compareChannel(channel: PortChannelPlan, members: { planned: PortPlan; actual: NetworkInterface }[]): SwitchingFinding[] {
    const without = members.filter((m) => !m.actual.channelGroup);
    const names = (list: typeof members) => list.map((m) => shortName(m.actual.name)).join(", ");
    const suggestion = `channel-group ${channel.number} mode ${channel.lacpMode}`;

    if (members.length && without.length === members.length) {
        return [{
            code: "CHANNEL_MISSING", category: "etherchannel", severity: "error",
            location: { kind: "interface", name: members[0].actual.name, command: "channel-group" },
            message: `EtherChannel zu ${channel.peerHostname} fehlt: ${names(members)} sind parallele Links, aber nicht gebündelt. ` +
                "STP blockiert dann alle bis auf einen – die zusätzliche Bandbreite bleibt ungenutzt.",
            suggestion
        }];
    }

    const findings: SwitchingFinding[] = without.map((m) => ({
        code: "CHANNEL_PARTIAL" as const, category: "etherchannel" as const, severity: "error" as const,
        location: { kind: "interface" as const, name: m.actual.name, command: "channel-group" as const },
        message: `${shortName(m.actual.name)} gehört zum EtherChannel zu ${channel.peerHostname}, hat aber kein channel-group. ` +
            "STP behandelt ihn als eigenen Link und blockiert ihn oder den Channel.",
        suggestion
    }));

    const bundled = members.filter((m) => m.actual.channelGroup);
    const groups = new Set(bundled.map((m) => m.actual.channelGroup!.group));
    if (groups.size > 1) {
        findings.push({
            code: "CHANNEL_SPLIT", category: "etherchannel", severity: "error",
            location: { kind: "interface", name: bundled[1].actual.name, command: "channel-group" },
            message: `Die Links zu ${channel.peerHostname} (${names(bundled)}) liegen in verschiedenen Channel-Groups (${[...groups].map((g) => `Po${g}`).join(", ")}). ` +
                "Parallele Links zum selben Nachbarn gehören in denselben Channel.",
            suggestion
        });
    }

    for (const member of bundled) {
        const mode = member.actual.channelGroup!.mode;
        if (mode === channel.lacpMode) { continue; }
        const lacp = isLacp(mode);
        findings.push({
            code: "CHANNEL_MODE_MISMATCH", category: "etherchannel", severity: lacp ? "warning" : "error",
            location: { kind: "interface", name: member.actual.name, command: "channel-group" },
            message: lacp
                ? `${shortName(member.actual.name)} ist LACP ${mode}, geplant ist ${channel.lacpMode}. Das funktioniert nur, solange die Gegenstelle active ist.`
                : `${shortName(member.actual.name)} verwendet ${channelProtocolOf(mode)}, geplant ist LACP. ${channel.peerHostname} handelt LACP aus – mit ${channelProtocolOf(mode)} kommt kein Channel zustande.`,
            suggestion
        });
    }
    return findings;
}
