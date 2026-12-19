import * as assert from "assert";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { PatConfiguration, StaticNatConfiguration } from "../../models/ciscoProtocols";
import { ProtocolType } from "../../models/protocolType";
import { DeviceType, NatProtocol, PatProtocol } from "../../models";
import { parseCiscoConfig } from "../../parser";
import { compareNatConfiguration } from "../../validation/natConfigComparator";
import { comparePatConfiguration } from "../../validation/patConfigComparator";
import { compareAclConfiguration } from "../../validation/aclConfigComparator";
import { validateConfiguration } from "../../validation/configValidator";
import { ConfigModule } from "../../modules/config/ConfigModule";
import type { Device } from "../../modules/topology/models";
import { TopologyStore } from "../../modules/topology/TopologyStore";
import { configurationOf } from "../../shared/deviceConfiguration";
import { DeviceConfigurationValidationError } from "../../shared/validateDeviceConfiguration";

suite("NAT and PAT configuration generation", () => {
    let storage: vscode.Uri;
    let store: TopologyStore;
    let topologyId: string;
    let router: Device;
    let nat: StaticNatConfiguration;

    setup(async () => {
        storage = vscode.Uri.file(path.join(os.tmpdir(), `topocheck-nat-${randomUUID()}`));
        store = new TopologyStore(storage);
        topologyId = (await store.createTopology("NAT test")).id;
        router = await store.addDevice(topologyId, { type: "router" });
        nat = {
            insideInterfaceId: router.interfaces[0].id,
            outsideInterfaceId: router.interfaces[1].id,
            mappings: [
                { localAddress: "192.168.1.5", globalAddress: "203.0.113.5" },
                { localAddress: "192.168.1.6", globalAddress: "203.0.113.6" }
            ]
        };
    });

    teardown(async () => {
        store.dispose();
        await vscode.workspace.fs.delete(storage, { recursive: true, useTrash: false });
    });

    async function readConfig(): Promise<string> {
        const directory = await store.getTopologyConfigDirectory(topologyId, "generate");
        const file = vscode.Uri.joinPath(directory, `${router.hostname}.cfg`);
        return Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8");
    }

    suite("H3.d to H4.d static NAT validation", () => {
        let generated: string;
        const first = "ip nat inside source static 192.168.1.5 203.0.113.5";
        const second = "ip nat inside source static 192.168.1.6 203.0.113.6";

        setup(async () => {
            const draft = configurationOf(router);
            draft.protocols = [{ type: ProtocolType.Nat, enabled: true, nat }];
            await store.configureDevice(topologyId, router.id, draft);
            assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
            generated = await readConfig();
        });

        async function compare(content: string) {
            const expected = await store.loadNetworkDevice(topologyId, router.id);
            const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
            const parsed = parseCiscoConfig(document.getText(), { deviceId: expected.id, deviceType: expected.type });
            assert.deepStrictEqual(parsed.diagnostics, []);
            assert.ok(parsed.device);
            const errors = compareNatConfiguration(document, expected, parsed.device, parsed.natSource);
            return errors.map(error => {
                assert.strictEqual(error.source, "TopoCheck NAT");
                assert.strictEqual(error.severity, vscode.DiagnosticSeverity.Error);
                return { message: error.message, marked: document.getText(error.range).trim() };
            });
        }

        test("accepts the generated file with both static mappings", async () => {
            assert.ok(generated.includes(first) && generated.includes(second));
            assert.deepStrictEqual(await compare(generated), []);
        });

        test("accepts reordered mappings with Windows line endings", async () => {
            const edited = generated.replace(first + "\n" + second, second + "\n" + first);
            assert.notStrictEqual(edited, generated);
            assert.deepStrictEqual(await compare(edited.replaceAll("\n", "\r\n")), []);
        });

        test("reports only the missing rule and clears it after restoration", async () => {
            const errors = await compare(generated.replace(second, ""));
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].message.includes(second));
            assert.strictEqual(errors[0].marked, first);
            assert.deepStrictEqual(await compare(generated), []);
        });

        test("reports both missing mappings without losing the interface roles", async () => {
            const errors = await compare(generated.replace(first, "").replace(second, ""));
            assert.strictEqual(errors.length, 2);
            for (const rule of [first, second]) {
                assert.ok(errors.some(error => error.message.includes(rule)));
            }
        });

        test("marks the incorrect local and global IP on different mappings", async () => {
            const errors = await compare(generated.replace("192.168.1.5", "192.168.1.50")
                .replace("203.0.113.6", "203.0.113.60"));
            assert.strictEqual(errors.length, 2);
            for (const ip of ["192.168.1.5", "203.0.113.6"]) {
                assert.ok(errors.some(error => error.marked === ip + "0" && error.message.endsWith(ip + ".")));
            }
        });

        test("marks both swapped roles on the corresponding interfaces", async () => {
            const edited = generated.replace(/ip nat (inside|outside)$/gm,
                (_, role) => role === "inside" ? "ip nat outside" : "ip nat inside");
            const errors = await compare(edited);
            assert.strictEqual(errors.length, 2);
            for (const [index, role] of ["inside", "outside"].entries()) {
                const error = errors.find(item => item.message.includes(router.interfaces[index].name));
                assert.ok(error);
                assert.ok(error.message.includes("ip nat " + role));
                assert.strictEqual(error.marked, index === 0 ? "ip nat outside" : "ip nat inside");
            }
        });

        test("reports missing roles even with all mappings intact", async () => {
            const errors = await compare(generated.replace(/^ +ip nat (inside|outside)$/gm, ""));
            assert.strictEqual(errors.length, 2);
            for (const [index, role] of ["inside", "outside"].entries()) {
                assert.ok(errors.some(error => error.message.includes(router.interfaces[index].name)
                    && error.message.includes("fehlt") && error.message.includes("ip nat " + role)));
            }
        });
    });

    test("persists mappings and generates both roles on a NAT-only router", async () => {
        const draft = configurationOf(router);
        draft.protocols = [{ type: ProtocolType.Nat, enabled: true, nat }];
        await store.configureDevice(topologyId, router.id, draft);
        const [savedRouter] = (await store.loadTopology(topologyId)).devices;
        assert.deepStrictEqual(configurationOf(savedRouter).protocols, draft.protocols);

        const generator = new ConfigModule(store);
        assert.strictEqual(await generator.generateForTopology(topologyId), 1);
        const generated = await readConfig();
        const parsed = parseCiscoConfig(generated, { deviceId: router.id, deviceType: DeviceType.Router });
        assert.deepStrictEqual(parsed.diagnostics, []);
        const protocol = parsed.device?.protocols.find(p => p instanceof NatProtocol);
        assert.ok(protocol instanceof NatProtocol);
        assert.deepStrictEqual(protocol.configuration.mappings, nat.mappings);
        assert.strictEqual(parsed.device?.findInterface(protocol.configuration.insideInterfaceId)?.name, router.interfaces[0].name);
        assert.strictEqual(parsed.device?.findInterface(protocol.configuration.outsideInterfaceId)?.name, router.interfaces[1].name);
        assert.strictEqual(generated, [
            "! --- Grundkonfiguration ---",
            `hostname ${router.hostname}`, "no ip domain-lookup", "",
            "! --- NAT und PAT ---",
            "ip nat inside source static 192.168.1.5 203.0.113.5",
            "ip nat inside source static 192.168.1.6 203.0.113.6", "",
            "! --- Interfaces ---",
            `interface ${router.interfaces[0].name}`, " shutdown", " ip nat inside", " exit", "",
            `interface ${router.interfaces[1].name}`, " shutdown", " ip nat outside", " exit", "", "end", ""
        ].join("\n"));

        draft.protocols[0].enabled = false;
        await store.configureDevice(topologyId, router.id, draft);
        assert.strictEqual(await generator.generateForTopology(topologyId), 1);
        assert.ok(!(await readConfig()).includes("ip nat"));
    });

    test("writes the NAT role and ACL binding in one interface block", async () => {
        const draft = configurationOf(router);
        draft.protocols = [
            { type: ProtocolType.Nat, enabled: true, nat },
            {
                type: ProtocolType.Acl, enabled: true, acls: [{
                    name: "INSIDE_FILTER",
                    rules: [{ action: "permit", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }],
                    binding: { interfaceId: nat.insideInterfaceId, direction: "in" }
                }]
            }
        ];
        await store.configureDevice(topologyId, router.id, draft);
        assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
        const lines = (await readConfig()).split("\n");
        const interfaceLine = `interface ${router.interfaces[0].name}`;
        assert.strictEqual(lines.filter((line) => line === interfaceLine).length, 1);
        const start = lines.indexOf(interfaceLine);
        assert.deepStrictEqual(lines.slice(start, start + 5),
            [interfaceLine, " shutdown", " ip nat inside", " ip access-group INSIDE_FILTER in", " exit"]);
        assert.ok(lines.indexOf("ip access-list extended INSIDE_FILTER") < start);
    });

    test("rejects conflicting interface roles and invalid or duplicate addresses", async () => {
        nat.outsideInterfaceId = nat.insideInterfaceId;
        nat.mappings[1].localAddress = nat.mappings[0].localAddress;
        nat.mappings[1].globalAddress = "224.0.0.1";
        const draft = configurationOf(router);
        draft.protocols = [{ type: ProtocolType.Nat, enabled: true, nat }];
        await assert.rejects(store.configureDevice(topologyId, router.id, draft),
            (error: unknown) => error instanceof DeviceConfigurationValidationError &&
                error.errors.some(({ code }) => code === "nat-interface-duplicate") &&
                error.errors.some(({ code }) => code === "nat-address-invalid") &&
                error.errors.some(({ code }) => code === "nat-address-duplicate"));
    });

    function patDraft() {
        const pat: PatConfiguration = {
            insideInterfaceId: nat.insideInterfaceId,
            outsideInterfaceId: nat.outsideInterfaceId,
            aclName: "PAT_SOURCES"
        };
        const draft = configurationOf(router);
        draft.protocols = [
            { type: ProtocolType.Pat, enabled: true, pat },
            {
                type: ProtocolType.Acl, enabled: true, acls: [{
                    name: pat.aclName,
                    rules: [{ action: "permit", source: "192.168.1.0", sourceWildcard: "0.0.0.255", destination: "any", destinationWildcard: "" }]
                }]
            }
        ];
        return { draft, pat };
    }

    suite("H3.d to H4.d PAT validation", () => {
        async function generate(withNat = false) {
            const { draft, pat } = patDraft();
            if (withNat) {
                draft.protocols.push({ type: ProtocolType.Nat, enabled: true, nat });
            }
            await store.configureDevice(topologyId, router.id, draft);
            assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
            const text = await readConfig();
            const outside = router.interfaces[1].name;
            const rule = `ip nat inside source list ${pat.aclName} interface ${outside} overload`;
            assert.ok(text.includes(rule));
            return { text, rule, outside };
        }

        async function validate(content: string) {
            const expected = await store.loadNetworkDevice(topologyId, router.id);
            const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
            const options = { deviceId: expected.id, deviceType: expected.type };
            const parsed = parseCiscoConfig(document.getText(), options);
            assert.ok(parsed.device);
            return [
                ...validateConfiguration(document, options),
                ...compareAclConfiguration(document, expected, parsed.device, parsed.aclSources),
                ...compareNatConfiguration(document, expected, parsed.device, parsed.natSource),
                ...comparePatConfiguration(document, expected, parsed.device, parsed.natSource)
            ].map(error => {
                assert.strictEqual(error.severity, vscode.DiagnosticSeverity.Error);
                return { source: error.source, message: error.message, marked: document.getText(error.range).trim() };
            });
        }

        test("accepts generated PAT with its ACL and both interface roles", async () => {
            const { text } = await generate();
            assert.deepStrictEqual(await validate(text), []);
        });

        test("reports missing overload once and clears the error after correction", async () => {
            const { text, outside } = await generate();
            const errors = await validate(text.replace(" overload", ""));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].source, "TopoCheck Parser");
            assert.match(errors[0].message, /overload/);
            assert.strictEqual(errors[0].marked, outside);
            assert.deepStrictEqual(await validate(text), []);
        });

        test("identifies the missing ACL definition and its dangling PAT reference", async () => {
            const { text } = await generate();
            const errors = await validate(text.replace(/ip access-list extended PAT_SOURCES\n[^]*?\n exit/, ""));
            assert.deepStrictEqual(errors.map(e => e.source).sort(), ["TopoCheck ACL", "TopoCheck PAT"]);
            const reference = errors.find(e => e.source === "TopoCheck PAT");
            assert.ok(reference);
            assert.strictEqual(reference.marked, "PAT_SOURCES");
            assert.match(reference.message, /nicht definiert/);
        });

        test("marks a wrong ACL name and suggests the saved name", async () => {
            const { text } = await generate();
            const errors = await validate(text.replace("list PAT_SOURCES", "list OTHER"));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].marked, "OTHER");
            assert.match(errors[0].message, /Erwartet.*PAT_SOURCES/);
        });

        test("marks the incorrect interface in the PAT command only", async () => {
            const { text, rule, outside } = await generate();
            const inside = router.interfaces[0].name;
            const errors = await validate(text.replace(rule, rule.replace(outside, inside)));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].marked, inside);
            assert.ok(errors[0].message.includes(outside));
        });

        test("suggests the entire missing PAT rule", async () => {
            const { text, rule } = await generate();
            const errors = await validate(text.replace(rule, ""));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].source, "TopoCheck PAT");
            assert.ok(errors[0].message.includes(rule));
        });

        test("validates static NAT and PAT together and reports a shared role once", async () => {
            const { text, outside } = await generate(true);
            assert.ok(text.includes("ip nat inside source static"));
            assert.deepStrictEqual(await validate(text), []);
            const errors = await validate(text.replace("ip nat outside", ""));
            assert.strictEqual(errors.length, 1);
            assert.ok(errors[0].message.includes(outside));
            assert.match(errors[0].message, /fehlt.*ip nat outside/);
        });
    });

    test("persists PAT and generates overload without static NAT or routing", async () => {
        const { draft } = patDraft();
        await store.configureDevice(topologyId, router.id, draft);
        const [savedRouter] = (await store.loadTopology(topologyId)).devices;
        assert.deepStrictEqual(configurationOf(savedRouter).protocols, draft.protocols);

        assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
        const generated = await readConfig();
        const parsed = parseCiscoConfig(generated, { deviceId: router.id, deviceType: DeviceType.Router });
        assert.deepStrictEqual(parsed.diagnostics, []);
        const pat = parsed.device?.protocols.find(p => p instanceof PatProtocol);
        assert.ok(pat instanceof PatProtocol);
        assert.strictEqual(pat.configuration.aclName, "PAT_SOURCES");
        assert.strictEqual(parsed.device?.findInterface(pat.configuration.insideInterfaceId)?.name, router.interfaces[0].name);
        assert.strictEqual(parsed.device?.findInterface(pat.configuration.outsideInterfaceId)?.name, router.interfaces[1].name);
        assert.strictEqual(generated, [
            "! --- Grundkonfiguration ---",
            `hostname ${router.hostname}`, "no ip domain-lookup", "",
            "! --- IPv4-ACLs ---",
            "ip access-list extended PAT_SOURCES", " permit ip 192.168.1.0 0.0.0.255 any", " exit", "",
            "! --- NAT und PAT ---",
            `ip nat inside source list PAT_SOURCES interface ${router.interfaces[1].name} overload`, "",
            "! --- Interfaces ---",
            `interface ${router.interfaces[0].name}`, " shutdown", " ip nat inside", " exit", "",
            `interface ${router.interfaces[1].name}`, " shutdown", " ip nat outside", " exit", "", "end", ""
        ].join("\n"));
    });

    test("groups routing, DHCP, ACL and translations without repeating interface roles", async () => {
        const { draft, pat } = patDraft();
        draft.interfaces[0].enabled = true;
        draft.interfaces[0].ipAddress = "192.168.1.1";
        draft.interfaces[0].subnetMask = "255.255.255.0";
        draft.consolePassword = "test-console";
        draft.protocols.push(
            { type: ProtocolType.Nat, enabled: true, nat },
            { type: ProtocolType.Dhcp, enabled: true, dhcp: { pools: [
            {
                name: "LAN",
                interfaceName: router.interfaces[0].name,
                network: "192.168.1.0",
                subnetMask: "255.255.255.0",
                defaultRouter: "192.168.1.1",
                excludedAddresses: ["192.168.1.1"]
            }            ] } },
            { type: ProtocolType.StaticRoute, enabled: true, staticRoutes: { routes: [
                { destination: "0.0.0.0", subnetMask: "0.0.0.0", nextHop: "203.0.113.2" }
            ] } },
            { type: ProtocolType.Ospf, enabled: true, ospf: { processes: [{
                processId: 1,
                networks: [{ address: "192.168.1.0", wildcardMask: "0.0.0.255", area: "0" }],
                passiveInterfaceDefault: false, passiveInterfaces: {}
            }, {
                processId: 2,
                networks: [{ address: "192.168.2.0", wildcardMask: "0.0.0.255", area: "0" }],
                passiveInterfaceDefault: false, passiveInterfaces: {}
            }] } }
        );
        await store.configureDevice(topologyId, router.id, draft);
        const generator = new ConfigModule(store);
        assert.strictEqual(await generator.generateForTopology(topologyId), 1);
        const config = await readConfig();
        assert.deepStrictEqual(config.match(/^! --- .+ ---$/gm), [
            "! --- Grundkonfiguration ---", "! --- Konsolen- und VTY-Zugang ---", "! --- Routing ---",
            "! --- DHCP ---", "! --- IPv4-ACLs ---", "! --- NAT und PAT ---", "! --- Interfaces ---"
        ]);
        assert.ok(config.includes("! --- Routing ---\nip route 0.0.0.0 0.0.0.0 203.0.113.2\n\nrouter ospf 1"));
        assert.ok(config.includes("router ospf 1\n network 192.168.1.0 0.0.0.255 area 0\n exit\n\nrouter ospf 2"));
        assert.ok(config.includes(" network 192.168.2.0 0.0.0.255 area 0\n exit\n\n! --- DHCP ---"));
        assert.ok(config.includes("ip dhcp excluded-address 192.168.1.1\nip dhcp pool LAN"));
        assert.ok(config.includes("ip nat inside source static 192.168.1.5 203.0.113.5"));
        const overload = `ip nat inside source list ${pat.aclName} interface ${router.interfaces[1].name} overload`;
        assert.ok(config.includes(overload));
        assert.strictEqual(config.split("\n").filter((line) => line === " ip nat inside").length, 1);
        assert.strictEqual(config.split("\n").filter((line) => line === " ip nat outside").length, 1);
    });

    test("rejects unavailable ACLs and interfaces assigned opposite static NAT roles", async () => {
        const { draft, pat } = patDraft();
        draft.protocols[1].enabled = false;
        draft.protocols.push({ type: ProtocolType.Nat, enabled: true, nat });
        pat.insideInterfaceId = nat.outsideInterfaceId;
        pat.outsideInterfaceId = nat.insideInterfaceId;

        await assert.rejects(store.configureDevice(topologyId, router.id, draft),
            (error: unknown) => error instanceof DeviceConfigurationValidationError &&
                error.errors.some(({ code }) => code === "pat-acl-invalid") &&
                error.errors.filter(({ code }) => code === "nat-role-conflict").length === 2);
    });
});
