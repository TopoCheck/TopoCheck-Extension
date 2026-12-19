import * as assert from "assert";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { Ipv4AclConfiguration } from "../../models/ciscoProtocols";
import { ProtocolType } from "../../models/protocolType";
import { ConfigModule } from "../../modules/config/ConfigModule";
import type { Device } from "../../modules/topology/models";
import { TopologyStore } from "../../modules/topology/TopologyStore";
import { configurationOf } from "../../shared/deviceConfiguration";
import { DeviceConfigurationValidationError } from "../../shared/validateDeviceConfiguration";
import { parseCiscoConfig } from "../../parser";
import { compareAclConfiguration } from "../../validation/aclConfigComparator";
import { validateConfiguration } from "../../validation/configValidator";

suite("IPv4 ACL configuration generation", () => {
    let storage: vscode.Uri;
    let store: TopologyStore;
    let topologyId: string;
    let router: Device;
    let acl: Ipv4AclConfiguration;

    setup(async () => {
        storage = vscode.Uri.file(path.join(os.tmpdir(), `topocheck-acl-${randomUUID()}`));
        store = new TopologyStore(storage);
        topologyId = (await store.createTopology("ACL test")).id;
        router = await store.addDevice(topologyId, { type: "router" });
        acl = {
            name: "LAB_FILTER",
            rules: [
                { action: "deny", source: "192.0.2.4", sourceWildcard: "", destination: "any", destinationWildcard: "" },
                { action: "permit", source: "192.0.2.0", sourceWildcard: "0.0.0.255", destination: "any", destinationWildcard: "" },
                { action: "deny", source: "any", sourceWildcard: "", destination: "198.51.100.1", destinationWildcard: "" }
            ],
            binding: { interfaceId: router.interfaces[0].id, direction: "in" }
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

    suite("H3.d to H4.d ACL validation", () => {
        let generated: string;
        const first = " deny ip host 192.0.2.4 any";
        const second = " permit ip 192.0.2.0 0.0.0.255 any";
        const binding = " ip access-group LAB_FILTER in";

        setup(async () => {
            const draft = configurationOf(router);
            draft.protocols = [{ type: ProtocolType.Acl, enabled: true, acls: [acl, {
                name: "OUTBOUND",
                rules: [{ action: "permit", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }],
                binding: { interfaceId: router.interfaces[0].id, direction: "out" }
            }] }];
            await store.configureDevice(topologyId, router.id, draft);
            assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
            generated = await readConfig();
        });

        async function compare(content: string) {
            const expected = await store.loadNetworkDevice(topologyId, router.id);
            const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
            const options = { deviceId: expected.id, deviceType: expected.type };
            const parsed = parseCiscoConfig(document.getText(), options);
            assert.deepStrictEqual(parsed.diagnostics, []);
            assert.ok(parsed.device);
            const diagnostics = compareAclConfiguration(document, expected, parsed.device, parsed.aclSources);
            return diagnostics.map(error => {
                assert.strictEqual(error.source, "TopoCheck ACL");
                assert.strictEqual(error.severity, vscode.DiagnosticSeverity.Error);
                return { message: error.message, line: document.getText(error.range) };
            });
        }

        test("accepts both generated ACLs on the same interface", async () => {
            assert.ok(generated.includes("ip access-list extended LAB_FILTER"));
            assert.ok(generated.includes("ip access-list extended OUTBOUND"));
            assert.deepStrictEqual(await compare(generated), []);
        });

        test("marks only the invalid syntax token in a generated rule", async () => {
            const document = await vscode.workspace.openTextDocument({
                language: "topocheck", content: generated.replace("0.0.0.255", "0.0.0.999")
            });
            const errors = validateConfiguration(document);
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].severity, vscode.DiagnosticSeverity.Error);
            assert.strictEqual(document.getText(errors[0].range), "0.0.0.999");
        });

        test("reports a missing middle rule only on its own ACL header", async () => {
            const errors = await compare(generated.replace(second, ""));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].line, "ip access-list extended LAB_FILTER");
            assert.match(errors[0].message, /Regel 2 fehlt/);
            assert.ok(errors[0].message.includes(second.trim()));
        });

        test("detects swapped permit and deny rules without reporting missing rules", async () => {
            const errors = await compare(generated.replace(first + "\n" + second, second + "\n" + first));
            assert.strictEqual(errors.length, 1);
            assert.match(errors[0].message, /Reihenfolge/);
            assert.strictEqual(errors[0].line, first);
        });

        test("detects an ACL moved to the second router interface", async () => {
            const target = `interface ${router.interfaces[1].name}`;
            const errors = await compare(generated.replace(binding, "").replace(target, target + "\n" + binding));
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].line, binding);
            assert.ok(errors[0].message.includes(router.interfaces[0].name));
            assert.ok(errors[0].message.includes(router.interfaces[1].name));
        });

        test("identifies the wrong direction and clears the error after correction", async () => {
            const wrong = " ip access-group LAB_FILTER out";
            const edited = generated.replace(binding, wrong);
            const errors = await compare(edited);
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].line, wrong);
            assert.match(errors[0].message, /LAB_FILTER.*\(out\).*\(in\)/);
            assert.deepStrictEqual(await compare(edited.replace(wrong, binding)), []);
        });
    });

    test("persists ACL rules and generates a router config without RIP or OSPF", async () => {
        const draft = configurationOf(router);
        draft.protocols = [{ type: ProtocolType.Acl, enabled: true, acls: [acl] }];
        await store.configureDevice(topologyId, router.id, draft);

        const [savedRouter] = (await store.loadTopology(topologyId)).devices;
        assert.deepStrictEqual(configurationOf(savedRouter).protocols, draft.protocols);
        assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);
        assert.strictEqual(await readConfig(), [
            "! --- Grundkonfiguration ---",
            `hostname ${router.hostname}`,
            "no ip domain-lookup",
            "",
            "! --- IPv4-ACLs ---",
            "ip access-list extended LAB_FILTER",
            " deny ip host 192.0.2.4 any",
            " permit ip 192.0.2.0 0.0.0.255 any",
            " deny ip any host 198.51.100.1",
            " exit", "",
            "! --- Interfaces ---",
            `interface ${router.interfaces[0].name}`,
            " shutdown",
            " ip access-group LAB_FILTER in",
            " exit", "",
            `interface ${router.interfaces[1].name}`,
            " shutdown", " exit", "",
            "end", ""
        ].join("\n"));
    });

    test("generates an unbound ACL alongside RIP and skips disabled ACLs", async () => {
        delete acl.binding;
        const draft = configurationOf(router);
        draft.protocols = [
            { type: ProtocolType.Acl, enabled: true, acls: [acl] },
            { type: ProtocolType.Rip, enabled: true, rip: { version: 2, noAutoSummary: true, networks: [{ address: "10.0.0.0" }] } }
        ];
        await store.configureDevice(topologyId, router.id, draft);
        const generator = new ConfigModule(store);
        assert.strictEqual(await generator.generateForTopology(topologyId), 1);
        const config = await readConfig();
        assert.ok(config.includes(" network 10.0.0.0\n exit\n\n! --- IPv4-ACLs ---\nip access-list extended LAB_FILTER"));
        assert.ok(!config.includes("ip access-group"));

        draft.protocols = [{ type: ProtocolType.Acl, enabled: false, acls: [acl] }];
        await store.configureDevice(topologyId, router.id, draft);
        assert.strictEqual(await generator.generateForTopology(topologyId), 1);
        assert.ok(!(await readConfig()).includes("ip access-list"));
    });

    test("rejects an invalid wildcard and a binding to an unknown interface", async () => {
        acl.rules[0].sourceWildcard = "0.0.0.256";
        acl.binding = { interfaceId: "unknown", direction: "out" };
        const draft = configurationOf(router);
        draft.protocols = [{ type: ProtocolType.Acl, enabled: true, acls: [acl] }];
        await assert.rejects(store.configureDevice(topologyId, router.id, draft),
            (error: unknown) => error instanceof DeviceConfigurationValidationError &&
                error.errors.some(({ code }) => code === "acl-wildcard-invalid") &&
                error.errors.some(({ code }) => code === "acl-interface-invalid"));
    });

    test("loads an older single ACL and generates it alongside a new ACL on the same interface", async () => {
        const file = vscode.Uri.joinPath(storage, "ACL test", "topology.json");
        const topology = await store.loadTopology(topologyId);
        topology.devices[0].protocols = [{ id: "legacy-acl", type: ProtocolType.Acl, enabled: true, acl }];
        await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(topology)));
        const [savedRouter] = (await store.loadTopology(topologyId)).devices;
        const draft = configurationOf(savedRouter);
        assert.deepStrictEqual(draft.protocols[0].acls, [acl]);
        assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);

        draft.protocols[0].acls!.push({
            name: "OUTBOUND",
            rules: [{ action: "permit", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }],
            binding: { interfaceId: router.interfaces[0].id, direction: "out" }
        });
        await store.configureDevice(topologyId, router.id, draft);
        const [updatedRouter] = (await store.loadTopology(topologyId)).devices;
        assert.deepStrictEqual(configurationOf(updatedRouter).protocols, draft.protocols);
        assert.strictEqual(await new ConfigModule(store).generateForTopology(topologyId), 1);

        const config = await readConfig();
        assert.ok(config.includes(" deny ip any host 198.51.100.1\n exit\n\nip access-list extended OUTBOUND"));
        assert.ok(config.endsWith([
            "ip access-list extended OUTBOUND", " permit ip any any", " exit", "",
            "! --- Interfaces ---",
            `interface ${router.interfaces[0].name}`, " shutdown", " ip access-group LAB_FILTER in",
            " ip access-group OUTBOUND out", " exit", "",
            `interface ${router.interfaces[1].name}`, " shutdown", " exit", "", "end", ""
        ].join("\n")));
    });

    test("rejects duplicate ACL names and duplicate interface directions", async () => {
        const draft = configurationOf(router);
        draft.protocols = [{
            type: ProtocolType.Acl, enabled: true,
            acls: [acl, { ...acl, name: acl.name.toLowerCase() }]
        }];
        await assert.rejects(store.configureDevice(topologyId, router.id, draft),
            (error: unknown) => error instanceof DeviceConfigurationValidationError &&
                error.errors.some(({ code }) => code === "acl-name-duplicate") &&
                error.errors.some(({ code }) => code === "acl-binding-duplicate"));
    });
});
