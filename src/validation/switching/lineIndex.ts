/**
 * Ordnet Befunde Zeilen der Konfigurationsdatei zu.
 *
 * Befunde verweisen auf IOS-Befehle ("channel-group auf Fa0/2"), nicht auf Zeilen.
 * Der Index liest die Datei mit derselben Abkürzungslogik wie der Parser,
 * damit auch "int fa0/2" oder "ch 1 mo act" der richtigen Zeile zugeordnet werden.
 */

import { expandCiscoCommand } from "../../parser/ciscoIosAbbreviations";
import type { FindingLocation, GlobalCommandKey, InterfaceCommandKey } from "./findings";

export interface ConfigLineIndex {
    hostname?: number;
    vlans: Map<number, number>;
    globals: Map<GlobalCommandKey, number>;
    interfaces: Map<string, { header: number; commands: Map<InterfaceCommandKey, number> }>;
}

const INTERFACE_COMMANDS: [RegExp, InterfaceCommandKey][] = [
    [/^switchport\s+mode\b/, "switchport mode"],
    [/^switchport\s+access\s+vlan\b/, "switchport access vlan"],
    [/^switchport\s+trunk\s+native\s+vlan\b/, "switchport trunk native vlan"],
    [/^switchport\s+trunk\s+allowed\s+vlan\b/, "switchport trunk allowed vlan"],
    [/^(?:no\s+)?switchport\s+nonegotiate\b/, "switchport nonegotiate"],
    [/^(?:no\s+)?channel-group\b/, "channel-group"],
    [/^(?:no\s+)?spanning-tree\s+portfast\b/, "spanning-tree portfast"],
    [/^(?:no\s+)?spanning-tree\s+bpduguard\b/, "spanning-tree bpduguard"],
    [/^(?:no\s+)?shutdown$/, "shutdown"]
];

const INTERFACE_ONLY = /^(?:no\s+)?(?:description|speed|duplex|ip\s+address|encapsulation|switchport|cdp|mdix)\b/;

/** Zeilennummern sind 0-basiert (wie in VS Code). */
export function indexConfigLines(text: string): ConfigLineIndex {
    const index: ConfigLineIndex = { vlans: new Map(), globals: new Map(), interfaces: new Map() };
    let current: { header: number; commands: Map<InterfaceCommandKey, number> } | undefined;

    text.split(/\r\n|\n|\r/).forEach((raw, line) => {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("!")) { current = undefined; return; }
        const command = expandCiscoCommand(trimmed, current ? "interface" : "global").command;

        const header = /^interface\s+(\S+)$/.exec(command);
        if (header) {
            current = index.interfaces.get(header[1]) ?? { header: line, commands: new Map() };
            index.interfaces.set(header[1], current);
            return;
        }
        if (command === "exit" || command === "end") { current = undefined; return; }

        const interfaceKey = INTERFACE_COMMANDS.find(([pattern]) => pattern.test(command))?.[1];
        const globalSpanningTree = /^spanning-tree\s+(mode|vlan)\b/.exec(command);
        // Unterbefehl: eingerückt oder ein typischer Interface-Befehl (Dateien sind nicht immer eingerückt).
        const isChild = !globalSpanningTree && (/^\s/.test(raw) || !!interfaceKey || INTERFACE_ONLY.test(command));
        if (current && isChild) {
            // Bei Wiederholung zählt die letzte Zeile – sie ist in IOS wirksam.
            if (interfaceKey) { current.commands.set(interfaceKey, line); }
            return;
        }
        current = undefined;

        const vlan = /^vlan\s+(\d+)$/.exec(command);
        if (vlan && !index.vlans.has(Number(vlan[1]))) { index.vlans.set(Number(vlan[1]), line); }
        if (/^hostname\b/.test(command)) { index.hostname = line; }
        if (globalSpanningTree) {
            const key = `spanning-tree ${globalSpanningTree[1]}` as GlobalCommandKey;
            if (!index.globals.has(key)) { index.globals.set(key, line); }
        }
    });
    return index;
}

/**
 * Zeile eines Befunds. Fehlt der genaue Befehl (z. B. "switchport mode" wurde vergessen),
 * wird die nächstpassende Stelle markiert: Interface-Kopf → Abschnitt → Hostname → erste Zeile.
 */
export function lineOf(location: FindingLocation, index: ConfigLineIndex): number {
    const fallback = index.hostname ?? 0;
    switch (location.kind) {
        case "interface": {
            const entry = index.interfaces.get(location.name);
            return (location.command && entry?.commands.get(location.command)) ?? entry?.header ?? fallback;
        }
        case "vlan":
            return index.vlans.get(location.vlanId) ?? firstOf(index.vlans) ?? fallback;
        case "global":
            // Fehlt der Befehl, wird der jeweils andere STP-Befehl markiert – dort gehört er hin.
            return index.globals.get(location.command) ??
                index.globals.get(location.command === "spanning-tree vlan" ? "spanning-tree mode" : "spanning-tree vlan") ?? fallback;
        default:
            return fallback;
    }
}

function firstOf(map: Map<number, number>): number | undefined {
    return map.size ? Math.min(...map.values()) : undefined;
}
