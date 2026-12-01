/**
 * H4b: Befunde der Switching-Prüfung.
 *
 * Ein Befund ist unabhängig von VS Code: Er nennt WAS falsch ist (code, message)
 * und WO (location als Bezug auf IOS-Befehle, nicht auf Zeilennummern).
 * Erst der VS-Code-Adapter übersetzt die Location in eine markierte Zeile.
 */

/**
 * error   = funktioniert in der Praxis nicht oder widerspricht der geplanten Topologie
 * warning = funktioniert, verstößt aber gegen Sicherheits- oder Best-Practice-Regeln
 * info    = Hinweis ohne Handlungsbedarf
 */
export type FindingSeverity = "error" | "warning" | "info";

export type FindingCategory = "vlan" | "port" | "stp" | "etherchannel" | "link";

export type InterfaceCommandKey =
    | "switchport mode"
    | "switchport access vlan"
    | "switchport trunk native vlan"
    | "switchport trunk allowed vlan"
    | "switchport nonegotiate"
    | "channel-group"
    | "spanning-tree portfast"
    | "spanning-tree bpduguard"
    | "shutdown";

export type GlobalCommandKey = "spanning-tree mode" | "spanning-tree vlan";

export type FindingLocation =
    | { kind: "interface"; name: string; command?: InterfaceCommandKey }
    | { kind: "vlan"; vlanId: number }
    | { kind: "global"; command: GlobalCommandKey }
    | { kind: "device" };

export type SwitchingFindingCode =
    // VLANs
    | "VLAN_MISSING"
    | "VLAN_NAME_MISMATCH"
    | "VLAN_UNEXPECTED"
    | "VLAN_NOT_DEFINED"
    // Ports
    | "PORT_MISSING"
    | "PORT_MODE_NOT_SET"
    | "PORT_MODE_MISMATCH"
    | "ACCESS_VLAN_MISMATCH"
    | "ACCESS_PORT_IN_VLAN1"
    | "NATIVE_VLAN_MISMATCH"
    | "NATIVE_VLAN_DEFAULT"
    | "ALLOWED_VLANS_MISSING"
    | "ALLOWED_VLANS_EXTRA"
    | "DTP_ACTIVE"
    | "PORT_SETTINGS_IGNORED"
    | "PORT_SHUTDOWN"
    | "UNUSED_PORT_ACTIVE"
    // Spanning Tree
    | "STP_MODE_MISSING"
    | "STP_MODE_DEFAULT"
    | "STP_MODE_MISMATCH"
    | "STP_ROOT_PRIORITY_MISSING"
    | "STP_ROOT_PRIORITY_WEAK"
    | "STP_ROOT_MACRO"
    | "STP_SECONDARY_MISSING"
    | "STP_UNEXPECTED_ROOT"
    | "PORTFAST_MISSING"
    | "BPDUGUARD_MISSING"
    | "PORTFAST_TOWARDS_SWITCH"
    | "PORTFAST_ON_TRUNK"
    // EtherChannel
    | "CHANNEL_MISSING"
    | "CHANNEL_PARTIAL"
    | "CHANNEL_SPLIT"
    | "CHANNEL_UNEXPECTED"
    | "CHANNEL_MODE_MISMATCH"
    | "CHANNEL_MODE_MIXED"
    | "CHANNEL_MODE_ON"
    | "CHANNEL_SINGLE_MEMBER"
    | "CHANNEL_TOO_MANY_MEMBERS"
    | "CHANNEL_SPEED_MIXED"
    | "CHANNEL_MEMBER_INCONSISTENT"
    | "CHANNEL_INTERFACE_MISSING"
    // Verbindung zur Gegenstelle
    | "LINK_MODE_MISMATCH"
    | "LINK_NATIVE_MISMATCH"
    | "LINK_ALLOWED_MISMATCH"
    | "LINK_CHANNEL_ONE_SIDED"
    | "LINK_CHANNEL_PROTOCOL_MISMATCH"
    | "LINK_LACP_BOTH_PASSIVE";

export interface SwitchingFinding {
    code: SwitchingFindingCode;
    category: FindingCategory;
    severity: FindingSeverity;
    message: string;
    location: FindingLocation;
    /** IOS-Befehl(e), die das Problem beheben; wird als Vorschlag angezeigt. */
    suggestion?: string;
    /** Bei Verbindungsfehlern: der betroffene Port der Gegenstelle. */
    peer?: { hostname: string; interfaceName: string };
}

/** Kurzschreibweise wie in "show"-Ausgaben: FastEthernet0/1 → Fa0/1. */
export function shortName(name: string): string {
    return name
        .replace(/^GigabitEthernet/, "Gi")
        .replace(/^FastEthernet/, "Fa")
        .replace(/^Ethernet/, "Et")
        .replace(/^Port-channel/, "Po");
}

/** IOS-Schreibweise für VLAN-Listen: [10, 20, 21, 22, 99] → "10,20-22,99". */
export function vlanList(vlans: Iterable<number>): string {
    const sorted = [...new Set(vlans)].sort((a, b) => a - b);
    const parts: string[] = [];
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i];
        let end = start;
        while (i + 1 < sorted.length && sorted[i + 1] === end + 1) { end = sorted[++i]; }
        parts.push(end - start >= 2 ? `${start}-${end}` : end === start ? `${start}` : `${start},${end}`);
    }
    return parts.join(",");
}
