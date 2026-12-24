/**
 * Wirksame Werte eines Switch-Ports, wie IOS sie anwendet.
 * Nicht konfiguriert heißt in IOS nicht "leer", sondern "Standardwert":
 * Access-VLAN 1, Native VLAN 1, alle VLANs auf dem Trunk, Port eingeschaltet.
 */

import { InterfaceType, NetworkDevice, NetworkInterface } from "../../models";
import { SpanningTreeProtocol, VlanProtocol } from "../../models/ciscoProtocols";

export const DEFAULT_VLAN = 1;
export const DEFAULT_BRIDGE_PRIORITY = 32768;
/** Priority, die das IOS-Makro "root primary" bzw. "root secondary" typischerweise setzt. */
export const ROOT_PRIMARY_MACRO_PRIORITY = 24576;
export const ROOT_SECONDARY_MACRO_PRIORITY = 28672;

export interface SwitchView {
    device: NetworkDevice;
    vlans: Map<number, string | undefined>;
    stp: SpanningTreeProtocol | undefined;
    /** Physische Ports (ohne Port-channel und SVIs). */
    ports: NetworkInterface[];
    portChannels: Map<number, NetworkInterface>;
}

export function viewOf(device: NetworkDevice): SwitchView {
    const vlanProtocol = device.protocols.find((p): p is VlanProtocol => p instanceof VlanProtocol);
    const vlans = new Map<number, string | undefined>((vlanProtocol?.vlans ?? []).map((v) => [v.vlanId, v.name]));
    const portChannels = new Map<number, NetworkInterface>();
    const ports: NetworkInterface[] = [];
    for (const iface of device.interfaces) {
        if (iface.type === InterfaceType.PortChannel) {
            portChannels.set(Number(/\d+$/.exec(iface.name)?.[0]), iface);
        } else if (iface.type !== InterfaceType.Vlan && iface.type !== InterfaceType.Loopback) {
            ports.push(iface);
        }
    }
    return {
        device, vlans, ports, portChannels,
        stp: device.protocols.find((p): p is SpanningTreeProtocol => p instanceof SpanningTreeProtocol)
    };
}

/** undefined = kein "switchport mode" → 2960-Standard "dynamic auto" (DTP entscheidet). */
export function modeOf(iface: NetworkInterface): "access" | "trunk" | undefined {
    return iface.switchport?.mode;
}

export function accessVlanOf(iface: NetworkInterface): number {
    return iface.switchport?.accessVlan ?? DEFAULT_VLAN;
}

export function nativeVlanOf(iface: NetworkInterface): number {
    return iface.switchport?.nativeVlan ?? DEFAULT_VLAN;
}

/** undefined = IOS-Standard "alle VLANs". */
export function allowedVlansOf(iface: NetworkInterface): Set<number> | undefined {
    const allowed = iface.switchport?.allowedVlans;
    return allowed === undefined ? undefined : new Set(allowed);
}

/** Ein expliziter Port-Befehl hat Vorrang vor "spanning-tree portfast default" (gilt nur für Access-Ports). */
export function portfastOf(iface: NetworkInterface, view: SwitchView): boolean {
    return iface.spanningTree?.portfast ?? (!!view.stp?.portfastDefault && modeOf(iface) === "access");
}

/** "spanning-tree portfast bpduguard default" wirkt nur auf Ports, auf denen PortFast aktiv ist. */
export function bpduGuardOf(iface: NetworkInterface, view: SwitchView): boolean {
    return iface.spanningTree?.bpduGuard ?? (!!view.stp?.bpduGuardDefault && portfastOf(iface, view));
}

export function isLacp(mode: string): boolean { return mode === "active" || mode === "passive"; }
export function isPagp(mode: string): boolean { return mode === "desirable" || mode === "auto"; }

export function channelProtocolOf(mode: string): "LACP" | "PAgP" | "statisch (on)" {
    return isLacp(mode) ? "LACP" : isPagp(mode) ? "PAgP" : "statisch (on)";
}

/** Wirksame Bridge-Priority eines VLANs inkl. IOS-Makro und Standardwert. */
export function bridgePriorityOf(view: SwitchView, vlan: number): number {
    const explicit = view.stp?.priorities[vlan];
    if (explicit !== undefined) { return explicit; }
    const macro = view.stp?.rootMacros[vlan];
    return macro === "primary" ? ROOT_PRIMARY_MACRO_PRIORITY
        : macro === "secondary" ? ROOT_SECONDARY_MACRO_PRIORITY
            : DEFAULT_BRIDGE_PRIORITY;
}
