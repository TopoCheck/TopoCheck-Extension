/**
 * Prüfung beider Enden einer Switch-Switch-Verbindung.
 *
 * Viele Fehler sind nur sichtbar, wenn man beide Seiten vergleicht – genau die Fälle,
 * die in der Praxis CDP oder "show etherchannel summary" melden. Geprüft wird nur,
 * wenn die Konfiguration der Gegenstelle vorliegt (zugeordnete Datei).
 */

import type { NetworkDevice, NetworkInterface } from "../../models";
import { allowedVlansOf, channelProtocolOf, modeOf, nativeVlanOf } from "./effectiveConfig";
import { shortName, SwitchingFinding, vlanList } from "./findings";

export interface SwitchLink {
    localInterface: string;
    peerHostname: string;
    peerInterface: string;
    /** Geparste Konfiguration der Gegenstelle; undefined = nicht vorhanden, keine Prüfung. */
    peerDevice: NetworkDevice | undefined;
}

export function checkLinks(local: NetworkDevice, links: readonly SwitchLink[]): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    for (const link of links) {
        const mine = local.interfaces.find((i) => i.name === link.localInterface);
        const theirs = link.peerDevice?.interfaces.find((i) => i.name === link.peerInterface);
        if (!mine || !theirs) { continue; }
        findings.push(...checkLink(mine, theirs, link));
    }
    return findings;
}

function checkLink(mine: NetworkInterface, theirs: NetworkInterface, link: SwitchLink): SwitchingFinding[] {
    const findings: SwitchingFinding[] = [];
    const peer = { hostname: link.peerHostname, interfaceName: link.peerInterface };
    const other = `${link.peerHostname} ${shortName(link.peerInterface)}`;
    const here = shortName(mine.name);
    const myMode = modeOf(mine);
    const theirMode = modeOf(theirs);

    // Ein fester Modus auf beiden Seiten, aber unterschiedlich: kein Trunk, kein DTP-Ausweg.
    if (myMode && theirMode && myMode !== theirMode) {
        findings.push({
            code: "LINK_MODE_MISMATCH", category: "link", severity: "error", peer,
            location: { kind: "interface", name: mine.name, command: "switchport mode" },
            message: `${here} ist ${myMode === "trunk" ? "Trunk" : "Access"}, die Gegenstelle ${other} aber ${theirMode === "trunk" ? "Trunk" : "Access"}. ` +
                "Über diesen Link läuft nur ein VLAN, getaggte Frames werden verworfen."
        });
        return findings;
    }

    if (myMode === "trunk" && theirMode === "trunk") {
        if (nativeVlanOf(mine) !== nativeVlanOf(theirs)) {
            findings.push({
                code: "LINK_NATIVE_MISMATCH", category: "link", severity: "error", peer,
                location: { kind: "interface", name: mine.name, command: "switchport trunk native vlan" },
                message: `Native VLAN ${nativeVlanOf(mine)} auf ${here}, aber ${nativeVlanOf(theirs)} auf ${other}. ` +
                    "Ungetaggter Verkehr wechselt dadurch unbemerkt das VLAN; CDP meldet NATIVE_VLAN_MISMATCH und STP kann Ports blockieren."
            });
        }
        const a = allowedVlansOf(mine);
        const b = allowedVlansOf(theirs);
        if (a && b) {
            const onlyHere = [...a].filter((v) => !b.has(v));
            if (onlyHere.length) {
                findings.push({
                    code: "LINK_ALLOWED_MISMATCH", category: "link", severity: "warning", peer,
                    location: { kind: "interface", name: mine.name, command: "switchport trunk allowed vlan" },
                    message: `VLAN ${vlanList(onlyHere)} ist auf ${here} erlaubt, auf ${other} aber nicht. Der Verkehr dieser VLANs endet an der Gegenstelle.`
                });
            }
        }
    }

    const myChannel = mine.channelGroup;
    const theirChannel = theirs.channelGroup;
    if (myChannel && !theirChannel) {
        findings.push({
            code: "LINK_CHANNEL_ONE_SIDED", category: "link", severity: "error", peer,
            location: { kind: "interface", name: mine.name, command: "channel-group" },
            message: `${here} ist in Po${myChannel.group}, ${other} aber in keinem EtherChannel. ` +
                (myChannel.mode === "on"
                    ? "Mit mode on bündelt nur diese Seite – es entsteht eine Schleife, bis STP eingreift."
                    : "Ohne Partner kommt kein Bündel zustande; der Port bleibt einzeln (LACP: Zustand I/stand-alone).")
        });
    } else if (myChannel && theirChannel) {
        const mineProtocol = channelProtocolOf(myChannel.mode);
        const theirProtocol = channelProtocolOf(theirChannel.mode);
        if (mineProtocol !== theirProtocol) {
            findings.push({
                code: "LINK_CHANNEL_PROTOCOL_MISMATCH", category: "link", severity: "error", peer,
                location: { kind: "interface", name: mine.name, command: "channel-group" },
                message: `${here} verwendet ${mineProtocol}, ${other} aber ${theirProtocol}. Unterschiedliche Protokolle handeln keinen gemeinsamen EtherChannel aus.`
            });
        } else if (myChannel.mode === "passive" && theirChannel.mode === "passive") {
            findings.push({
                code: "LINK_LACP_BOTH_PASSIVE", category: "link", severity: "error", peer,
                location: { kind: "interface", name: mine.name, command: "channel-group" },
                message: `${here} und ${other} sind beide LACP passive. Passive Ports warten nur auf LACP-Pakete – mindestens eine Seite muss active sein.`,
                suggestion: `channel-group ${myChannel.group} mode active`
            });
        } else if (myChannel.mode === "auto" && theirChannel.mode === "auto") {
            findings.push({
                code: "LINK_LACP_BOTH_PASSIVE", category: "link", severity: "error", peer,
                location: { kind: "interface", name: mine.name, command: "channel-group" },
                message: `${here} und ${other} sind beide PAgP auto. Mindestens eine Seite muss desirable sein.`,
                suggestion: `channel-group ${myChannel.group} mode desirable`
            });
        }
    }
    return findings;
}
