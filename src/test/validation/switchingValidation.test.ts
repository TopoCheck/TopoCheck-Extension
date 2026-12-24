import * as assert from "assert";
import { ProtocolType } from "../../models/protocolType";
import { DeviceType } from "../../models/deviceType";
import type { NetworkDevice } from "../../models";
import type { Device, Topology } from "../../modules/topology/models";
import { generateSwitchingConfigurations, switchingInputFromTopology } from "../../generator/switching";
import { parseCiscoConfig } from "../../parser";
import {
    expectedSwitchFromTopology,
    indexConfigLines,
    lineOf,
    validateSwitchConfiguration,
    type SwitchingFinding
} from "../../validation/switching";

/*
 * Demo-Topologie:
 *   R1 ── SW1 ══ SW2 (EtherChannel, 2 Links)   SW1 ── SW3 ── SW2
 *   PC1 an SW2 (VLAN 10), PC2 an SW3 (VLAN 20). SW1 wird Primary Root, SW2 Secondary.
 */
function demoTopology(): Topology {
    const protocols = (): Device["protocols"] => [
        { id: "v", type: ProtocolType.Vlan, enabled: true, settings: { vlans: [{ id: 10, name: "Clients" }, { id: 20, name: "Server" }], nativeVlan: 99 } },
        { id: "r", type: ProtocolType.Rstp, enabled: true, settings: { rootRole: "auto" } },
        { id: "e", type: ProtocolType.EtherChannel, enabled: true, settings: { lacpMode: "active" } }
    ];
    const sw = (id: string, access: Record<number, number> = {}): Device => ({
        id, topologyId: "t", label: id.toUpperCase(), hostname: id.toUpperCase(), type: "switch", protocols: protocols(),
        interfaces: Array.from({ length: 8 }, (_, i) => ({
            id: `${id}-fa${i + 1}`, deviceId: id, name: `FastEthernet0/${i + 1}`, status: "up" as const, accessVlan: access[i + 1]
        }))
    });
    const host = (id: string, type: Device["type"], name: string): Device => ({
        id, topologyId: "t", label: id.toUpperCase(), hostname: id.toUpperCase(), type, protocols: [],
        interfaces: [{ id: `${id}-if0`, deviceId: id, name, status: "up" as const }]
    });
    const links: [string, string][] = [
        ["r1-if0", "sw1-fa1"], ["sw1-fa2", "sw2-fa2"], ["sw1-fa3", "sw2-fa3"], ["sw1-fa4", "sw3-fa4"],
        ["sw2-fa4", "sw3-fa5"], ["sw2-fa5", "pc1-if0"], ["sw3-fa6", "pc2-if0"]
    ];
    return {
        id: "t", name: "Demo", schemaVersion: 3, createdAt: "", updatedAt: "", layout: { devices: {} },
        devices: [host("r1", "router", "GigabitEthernet0/0"), sw("sw1", { 1: 10 }), sw("sw2", { 5: 10 }), sw("sw3", { 6: 20 }),
        host("pc1", "pc", "eth0"), host("pc2", "pc", "eth0")],
        connections: links.map(([a, b], i) => ({ id: `c${i}`, topologyId: "t", interfaceAId: a, interfaceBId: b }))
    };
}

const topology = demoTopology();
const reference = new Map(generateSwitchingConfigurations(switchingInputFromTopology(topology).input)
    .configs.map((config) => [config.hostname, config]));

function parse(text: string, deviceId = "x"): NetworkDevice {
    const { device } = parseCiscoConfig(text, { deviceId, deviceType: DeviceType.Switch });
    assert.ok(device, "Konfiguration muss parsebar sein");
    return device;
}

/** Ersetzt genau einen Ausschnitt im Interface-Block – so wie ein Schüler eine Zeile falsch tippt. */
function edit(text: string, iface: string | undefined, from: string, to: string): string {
    const start = iface ? text.indexOf(`interface ${iface}\n`) : 0;
    assert.ok(start >= 0, `${iface} nicht gefunden`);
    const at = text.indexOf(from, start);
    assert.ok(at >= 0, `"${from}" nicht gefunden`);
    return text.slice(0, at) + to + text.slice(at + from.length);
}

/** Prüft einen Switch der Demo-Topologie; overrides ersetzt die Konfiguration einzelner Switches. */
function validate(hostname: string, overrides: Record<string, string> = {}): SwitchingFinding[] {
    const texts = new Map([...reference].map(([name, config]) => [name, overrides[name] ?? config.config]));
    const peers = new Map([...texts].map(([name, text]) => [name, parse(text, reference.get(name)!.deviceId)]));
    return validateSwitchConfiguration({
        actual: peers.get(hostname)!,
        expected: expectedSwitchFromTopology(topology, reference.get(hostname)!.deviceId),
        peers
    });
}

const config = (hostname: string) => reference.get(hostname)!.config;
const codes = (findings: SwitchingFinding[]) => findings.map((finding) => finding.code);
const find = (findings: SwitchingFinding[], code: string) => {
    const finding = findings.find((item) => item.code === code);
    assert.ok(finding, `${code} erwartet, gefunden: ${codes(findings).join(", ") || "nichts"}`);
    return finding;
};

suite("H4b Switching-Validierung – Musterlösung", () => {
    test("generierte H3b-Konfigurationen sind fehlerfrei (Generator und Prüfung passen zusammen)", () => {
        for (const hostname of reference.keys()) {
            assert.deepStrictEqual(codes(validate(hostname)), [], hostname);
        }
    });
});

suite("H4b VLAN-Prüfung", () => {
    test("fehlendes VLAN wird erkannt", () => {
        const finding = find(validate("SW3", { SW3: edit(config("SW3"), undefined, "vlan 20\n name Server\n exit\n", "") }), "VLAN_MISSING");
        assert.strictEqual(finding.severity, "error");
        assert.deepStrictEqual(finding.location, { kind: "vlan", vlanId: 20 });
        assert.ok(finding.suggestion?.includes("vlan 20"));
    });

    test("falscher VLAN-Name ist nur ein Hinweis, kein Funktionsfehler", () => {
        const finding = find(validate("SW1", { SW1: edit(config("SW1"), undefined, "name Clients", "name Kunden") }), "VLAN_NAME_MISMATCH");
        assert.notStrictEqual(finding.severity, "error");
    });

    test("Access-Port in nicht angelegtem VLAN wird erkannt (auch ohne Topologie)", () => {
        const text = "hostname SW9\ninterface FastEthernet0/1\n switchport mode access\n switchport access vlan 30\n";
        assert.ok(codes(validateSwitchConfiguration({ actual: parse(text) })).includes("VLAN_NOT_DEFINED"));
    });
});

suite("H4b Port-Prüfung", () => {
    test("falscher Port-Modus wird erkannt, Folgefehler werden unterdrückt", () => {
        const findings = validate("SW2", { SW2: edit(config("SW2"), "FastEthernet0/5", "switchport mode access", "switchport mode trunk") });
        find(findings, "PORT_MODE_MISMATCH");
        assert.ok(!codes(findings).includes("ACCESS_VLAN_MISMATCH"), "kein Folgefehler auf demselben Port");
    });

    test("fehlender Port-Modus (DTP dynamic auto) wird erkannt", () => {
        find(validate("SW2", { SW2: edit(config("SW2"), "FastEthernet0/5", " switchport mode access\n", "") }), "PORT_MODE_NOT_SET");
    });

    test("falsches Access-VLAN wird erkannt", () => {
        const finding = find(validate("SW2", { SW2: edit(config("SW2"), "FastEthernet0/5", "access vlan 10", "access vlan 20") }), "ACCESS_VLAN_MISMATCH");
        assert.strictEqual(finding.severity, "error");
    });

    test("Native-VLAN-Mismatch wird lokal und auf der Verbindung erkannt", () => {
        const findings = validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/4", "native vlan 99", "native vlan 1") });
        find(findings, "NATIVE_VLAN_MISMATCH");
        assert.deepStrictEqual(find(findings, "LINK_NATIVE_MISMATCH").peer, { hostname: "SW3", interfaceName: "FastEthernet0/4" });
    });

    test("fehlendes VLAN in der Allowed-Liste wird erkannt", () => {
        find(validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/4", "allowed vlan 10,20,99", "allowed vlan 10,99") }), "ALLOWED_VLANS_MISSING");
    });

    test("aktives DTP auf Trunk wird gemeldet", () => {
        find(validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/4", " switchport nonegotiate\n", "") }), "DTP_ACTIVE");
    });

    test("PortFast und BPDU Guard zum Endgerät fehlen", () => {
        const text = edit(config("SW2"), "FastEthernet0/5", " spanning-tree portfast\n spanning-tree bpduguard enable\n", "");
        const findings = validate("SW2", { SW2: text });
        find(findings, "PORTFAST_MISSING");
        find(findings, "BPDUGUARD_MISSING");
    });

    test("PortFast Richtung Switch wird gemeldet", () => {
        const text = edit(config("SW1"), "FastEthernet0/4", " no shutdown", " spanning-tree portfast\n no shutdown");
        assert.ok(codes(validate("SW1", { SW1: text })).some((code) => code === "PORTFAST_TOWARDS_SWITCH" || code === "PORTFAST_ON_TRUNK"));
    });

    test("ungenutzter Port mit no shutdown wird an seinem Interface markiert", () => {
        const findings = validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/5", " shutdown", " no shutdown") });
        assert.deepStrictEqual(find(findings, "UNUSED_PORT_ACTIVE").location, { kind: "interface", name: "FastEthernet0/5", command: "shutdown" });
    });

    test("fehlende ungenutzte Ports werden zu einem Befund mit interface range zusammengefasst", () => {
        const text = config("SW1").replace(/interface FastEthernet0\/[78]\n(?: .*\n)*/g, "");
        const findings = validate("SW1", { SW1: text });
        assert.strictEqual(codes(findings).filter((code) => code === "UNUSED_PORT_ACTIVE").length, 1);
        assert.ok(find(findings, "UNUSED_PORT_ACTIVE").suggestion?.startsWith("interface range Fa0/7 , Fa0/8"));
    });
});

suite("H4b STP/RSTP-Prüfung", () => {
    test("fehlender STP-Modus wird erkannt (Default wäre PVST+)", () => {
        find(validate("SW1", { SW1: edit(config("SW1"), undefined, "spanning-tree mode rapid-pvst\n", "") }), "STP_MODE_MISSING");
    });

    test("fehlende Root-Priorität am Primary Root wird erkannt", () => {
        const text = config("SW1").replace(/spanning-tree vlan .* priority 4096\n/, "");
        find(validate("SW1", { SW1: text }), "STP_ROOT_PRIORITY_MISSING");
    });

    test("fehlende Secondary-Root-Priorität wird erkannt", () => {
        const text = config("SW2").replace(/spanning-tree vlan .* priority 8192\n/, "");
        find(validate("SW2", { SW2: text }), "STP_SECONDARY_MISSING");
    });

    test("Access-Switch, der sich zum Root macht, wird erkannt", () => {
        const text = edit(config("SW3"), undefined, "spanning-tree mode rapid-pvst\n", "spanning-tree mode rapid-pvst\nspanning-tree vlan 10 priority 0\n");
        find(validate("SW3", { SW3: text }), "STP_UNEXPECTED_ROOT");
    });

    test("ungültige Priorität meldet bereits der Parser", () => {
        const result = parseCiscoConfig("hostname SW1\nspanning-tree vlan 10 priority 1000\n", { deviceId: "x", deviceType: DeviceType.Switch });
        assert.ok(result.diagnostics.some((diagnostic) => /4096/.test(diagnostic.message)));
    });
});

suite("H4b EtherChannel-Prüfung", () => {
    test("fehlendes channel-group auf einem Mitglied wird erkannt", () => {
        const findings = validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/3", " channel-group 1 mode active\n", "") });
        find(findings, "CHANNEL_PARTIAL");
        // Die Gegenstelle sieht den Fehler als einseitiges Bündel.
        const peerSide = validate("SW2", { SW1: edit(config("SW1"), "FastEthernet0/3", " channel-group 1 mode active\n", "") });
        assert.deepStrictEqual(find(peerSide, "LINK_CHANNEL_ONE_SIDED").peer, { hostname: "SW1", interfaceName: "FastEthernet0/3" });
    });

    test("LACP und PAgP im selben Bündel werden markiert", () => {
        find(validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/3", "mode active", "mode desirable") }), "CHANNEL_MODE_MIXED");
    });

    test("uneinheitliche Mitglieder werden markiert (würden suspended)", () => {
        find(validate("SW1", { SW1: edit(config("SW1"), "FastEthernet0/3", "native vlan 99", "native vlan 1") }), "CHANNEL_MEMBER_INCONSISTENT");
    });

    test("beidseitig passive LACP-Ports bilden kein Bündel", () => {
        const passive = (text: string) => text.replace(/channel-group 1 mode active/g, "channel-group 1 mode passive");
        find(validate("SW1", { SW1: passive(config("SW1")), SW2: passive(config("SW2")) }), "LINK_LACP_BOTH_PASSIVE");
    });

    test("mode on wird als Risiko gemeldet", () => {
        const on = (text: string) => text.replace(/channel-group 1 mode active/g, "channel-group 1 mode on");
        find(validate("SW1", { SW1: on(config("SW1")), SW2: on(config("SW2")) }), "CHANNEL_MODE_ON");
    });

    test("fehlendes Port-channel-Interface wird gemeldet", () => {
        const text = config("SW1").replace(/interface Port-channel1\n(?: .*\n)*/, "");
        find(validate("SW1", { SW1: text }), "CHANNEL_INTERFACE_MISSING");
    });
});

suite("H4b Plausibilität ohne Topologie", () => {
    test("Best-Practice-Hinweise erscheinen nur ohne Planung", () => {
        const text = "hostname SW9\nvlan 10\ninterface FastEthernet0/1\n switchport mode trunk\n";
        const found = codes(validateSwitchConfiguration({ actual: parse(text) }));
        assert.ok(found.includes("NATIVE_VLAN_DEFAULT"));
        assert.ok(found.includes("DTP_ACTIVE"));
        assert.ok(found.includes("STP_MODE_DEFAULT"));
    });
});

suite("H4b Hervorhebung (Zeilenzuordnung)", () => {
    test("Befund zeigt auf die fehlerhafte Zeile, auch mit Abkürzungen", () => {
        const text = "hostname SW1\nint fa0/2\n desc Uplink\n sw mo tr\n ch 1 mo act\n!\nspanning-tree mode rapid-pvst\n";
        const index = indexConfigLines(text);
        assert.strictEqual(lineOf({ kind: "interface", name: "FastEthernet0/2", command: "switchport mode" }, index), 3);
        assert.strictEqual(lineOf({ kind: "interface", name: "FastEthernet0/2", command: "channel-group" }, index), 4);
        assert.strictEqual(lineOf({ kind: "global", command: "spanning-tree mode" }, index), 6);
    });

    test("fehlender Befehl markiert den Interface-Kopf", () => {
        const index = indexConfigLines("hostname SW1\ninterface FastEthernet0/5\n description PC\n");
        assert.strictEqual(lineOf({ kind: "interface", name: "FastEthernet0/5", command: "spanning-tree portfast" }, index), 1);
    });

    test("Befund aus der Validierung landet auf der richtigen Zeile", () => {
        const text = edit(config("SW2"), "FastEthernet0/5", "access vlan 10", "access vlan 20");
        const finding = find(validate("SW2", { SW2: text }), "ACCESS_VLAN_MISMATCH");
        const line = text.split("\n")[lineOf(finding.location, indexConfigLines(text))];
        assert.strictEqual(line.trim(), "switchport access vlan 20");
    });
});

suite("H4b Parser – neue Switching-Befehle", () => {
    test("liest STP, EtherChannel und Port-Schutz auch abgekürzt", () => {
        const text = "hostname SW1\nsp mo rap\nspanning-tree vlan 10,20 root primary\nint fa0/1\n sw mo tr\n sw nonego\n ch 1 mo act\n" +
            "int fa0/5\n sw mo acc\n spanning-tree portfast\n span bpdu en\nint po1\n sw mo tr\n";
        const result = parseCiscoConfig(text, { deviceId: "x", deviceType: DeviceType.Switch });
        assert.deepStrictEqual(result.diagnostics, []);
        const fa1 = result.device!.interfaces.find((item) => item.name === "FastEthernet0/1")!;
        const fa5 = result.device!.interfaces.find((item) => item.name === "FastEthernet0/5")!;
        assert.deepStrictEqual(fa1.channelGroup, { group: 1, mode: "active" });
        assert.strictEqual(fa1.switchport?.nonegotiate, true);
        assert.deepStrictEqual(fa5.spanningTree, { portfast: true, bpduGuard: true });
        assert.ok(result.device!.interfaces.some((item) => item.name === "Port-channel1"));
    });

    test("Switching-Befehle auf einem Router werden abgelehnt", () => {
        const result = parseCiscoConfig("hostname R1\nspanning-tree mode rapid-pvst\n", { deviceId: "x", deviceType: DeviceType.Router });
        assert.ok(result.diagnostics.length > 0);
    });
});
