/**
 * H4b: Switching-Befehle, die über VLAN und switchport hinausgehen:
 *   global:    spanning-tree mode / vlan … priority|root / portfast default / portfast bpduguard default
 *   Interface: channel-group, spanning-tree portfast, spanning-tree bpduguard
 *
 * Der Parser prüft nur Syntax und Wertebereiche (wie IOS beim Eintippen).
 * Ob die Konfiguration zur Topologie passt, prüft src/validation/switching.
 */

import { DeviceType, InterfaceType, NetworkInterface } from "../models";
import type { ChannelGroupMode, SpanningTreeMode } from "../models/ciscoProtocols";
import { parseVlanList, ReportDiagnostic } from "./ciscoIosProtocolParser";

export interface SpanningTreeState {
    seen: boolean;
    mode?: SpanningTreeMode;
    priorities: Record<number, number>;
    rootMacros: Record<number, "primary" | "secondary">;
    portfastDefault: boolean;
    bpduGuardDefault: boolean;
}

export function createSpanningTreeState(): SpanningTreeState {
    return { seen: false, priorities: {}, rootMacros: {}, portfastDefault: false, bpduGuardDefault: false };
}

const CHANNEL_MODES: readonly ChannelGroupMode[] = ["active", "passive", "on", "desirable", "auto"];
/** IOS: Bridge-Priority in Schritten von 4096 (die unteren 12 Bit sind die VLAN-ID). */
const PRIORITY_STEP = 4096;
const MAX_PRIORITY = 61440;

/** Globale Formen sind eindeutig von den Interface-Formen (portfast/bpduguard ohne "default") unterscheidbar. */
export function isGlobalSpanningTreeCommand(command: string): boolean {
    return /^(?:no\s+)?spanning-tree\s+(?:mode|vlan|portfast\s+(?:default|bpduguard\s+default))(?:\s|$)/.test(command);
}

export function isInterfaceSwitchingCommand(command: string): boolean {
    return /^(?:no\s+)?(?:channel-group|spanning-tree\s+(?:portfast|bpduguard))(?:\s|$)/.test(command);
}

export function parseGlobalSpanningTree(command: string, state: SpanningTreeState,
    deviceType: DeviceType, report: ReportDiagnostic): void {
    if (deviceType !== DeviceType.Switch) {
        report("error", "Spanning-Tree-Befehle sind nur auf Switches möglich.");
        return;
    }
    state.seen = true;
    const negated = command.startsWith("no ");
    const body = negated ? command.slice(3) : command;

    let match = /^spanning-tree\s+mode\s+(\S+)$/.exec(body);
    if (match) {
        if (negated) { state.mode = undefined; return; }
        const mode = (["pvst", "rapid-pvst", "mst"] as const).find((item) => item === match![1]);
        if (!mode) {
            report("error", "Erwartet: spanning-tree mode pvst | rapid-pvst | mst.");
            return;
        }
        state.mode = mode;
        return;
    }

    if (/^spanning-tree\s+portfast\s+default$/.test(body)) { state.portfastDefault = !negated; return; }
    if (/^spanning-tree\s+portfast\s+bpduguard\s+default$/.test(body)) { state.bpduGuardDefault = !negated; return; }

    match = /^spanning-tree\s+vlan\s+(\S+)\s+(\S+)\s*(\S*)$/.exec(body);
    const vlans = match ? parseVlanList(match[1]) : undefined;
    if (!match || !vlans || vlans.length === 0) {
        report("error", "Erwartet: spanning-tree vlan <VLAN-Liste> priority <0–61440> oder spanning-tree vlan <VLAN-Liste> root primary|secondary.");
        return;
    }
    const [, , keyword, value] = match;
    if (isPrefix(keyword, "priority", 2)) {
        if (negated) { vlans.forEach((vlan) => delete state.priorities[vlan]); return; }
        const priority = Number(value);
        if (!/^\d+$/.test(value) || priority > MAX_PRIORITY || priority % PRIORITY_STEP !== 0) {
            // IOS lehnt den Befehl ab; die unteren 12 Bit der Bridge-ID sind für die VLAN-ID reserviert.
            report("error", `Ungültige Bridge-Priority ${value}: erlaubt sind 0–61440 in Schritten von 4096 (z. B. 4096, 8192, 24576).`);
            return;
        }
        vlans.forEach((vlan) => { state.priorities[vlan] = priority; });
        return;
    }
    if (isPrefix(keyword, "root", 2)) {
        if (negated) { vlans.forEach((vlan) => delete state.rootMacros[vlan]); return; }
        const role = isPrefix(value, "primary", 1) ? "primary" : isPrefix(value, "secondary", 1) ? "secondary" : undefined;
        if (!role) {
            report("error", "Erwartet: spanning-tree vlan <VLAN-Liste> root primary oder root secondary.");
            return;
        }
        vlans.forEach((vlan) => { state.rootMacros[vlan] = role; });
        return;
    }
    report("warning", `Nicht unterstützter Spanning-Tree-Befehl: ${command}`);
}

export function parseInterfaceSwitching(command: string, networkInterface: NetworkInterface,
    deviceType: DeviceType, report: ReportDiagnostic): void {
    if (deviceType !== DeviceType.Switch) {
        report("error", "channel-group und spanning-tree sind nur auf Switch-Ports möglich.");
        return;
    }

    if (/^no\s+channel-group$/.test(command)) {
        networkInterface.channelGroup = undefined;
        return;
    }
    let match = /^channel-group\s+(\d+)(?:\s+(\S+)\s+(\S+))?$/.exec(command);
    if (match) {
        if (networkInterface.type === InterfaceType.PortChannel) {
            report("error", "channel-group gehört auf die physischen Mitglieds-Ports, nicht auf das Port-channel-Interface.");
            return;
        }
        const group = Number(match[1]);
        const mode = match[2] && isPrefix(match[2], "mode", 1)
            ? CHANNEL_MODES.find((item) => isPrefix(match![3], item, item === "auto" || item === "active" ? 2 : 1))
            : undefined;
        if (group < 1 || group > 64 || !mode) {
            report("error", "Erwartet: channel-group <1–64> mode active | passive | on | desirable | auto.");
            return;
        }
        networkInterface.channelGroup = { group, mode };
        return;
    }
    if (/^channel-group(?:\s|$)/.test(command)) {
        report("error", "Erwartet: channel-group <1–64> mode active | passive | on | desirable | auto.");
        return;
    }

    const settings = networkInterface.spanningTree ?? {};
    if ((match = /^(no\s+)?spanning-tree\s+portfast(?:\s+(trunk|edge|disable))?$/.exec(command))) {
        // "spanning-tree portfast disable" schaltet einen global aktivierten PortFast-Default ab.
        settings.portfast = !match[1] && match[2] !== "disable";
    } else if ((match = /^(no\s+)?spanning-tree\s+bpduguard(?:\s+(enable|disable))?$/.exec(command))) {
        if (!match[1] && !match[2]) {
            report("error", "Erwartet: spanning-tree bpduguard enable oder spanning-tree bpduguard disable.");
            return;
        }
        settings.bpduGuard = !match[1] && match[2] === "enable";
    } else {
        report("warning", `Nicht unterstützter Spanning-Tree-Befehl am Interface: ${command}`);
        return;
    }
    networkInterface.spanningTree = settings;
}

/** IOS akzeptiert eindeutige Präfixe ab einer Mindestlänge ("prio", "act", "pri"). */
function isPrefix(word: string | undefined, full: string, minLength: number): boolean {
    return !!word && word.length >= minLength && full.startsWith(word.toLowerCase());
}
