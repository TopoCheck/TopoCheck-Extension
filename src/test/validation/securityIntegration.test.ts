import * as assert from "assert";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ProtocolType } from "../../models";
import { ConfigModule } from "../../modules/config/ConfigModule";
import { TopologyStore } from "../../modules/topology/TopologyStore";
import { parseCiscoConfig } from "../../parser";
import { configurationOf } from "../../shared/deviceConfiguration";
import { compareAclConfiguration } from "../../validation/aclConfigComparator";
import { compareBasicConfiguration } from "../../validation/basicConfigComparator";
import { validateConfiguration } from "../../validation/configValidator";
import { compareDhcpConfiguration } from "../../validation/dhcpConfigComparator";
import { compareNatConfiguration } from "../../validation/natConfigComparator";
import { comparePatConfiguration } from "../../validation/patConfigComparator";
import { compareRoutingConfiguration } from "../../validation/routingConfigComparator";
import { compareStaticRouteConfiguration } from "../../validation/staticRouteComparator";

async function generate(store: TopologyStore, secure: boolean) {
    const { id } = await store.createTopology("H4d");
    const router = await store.addDevice(id, { type: "router" });
    const draft = configurationOf(router);
    const roles = { insideInterfaceId: router.interfaces[0].id, outsideInterfaceId: router.interfaces[1].id };
    if (secure) {
        draft.protocols = [
            { type: ProtocolType.Acl, enabled: true, acls: [{
                name: "LAN", rules: [
                    { action: "permit", source: "192.168.1.0", sourceWildcard: "0.0.0.255", destination: "any", destinationWildcard: "" },
                    { action: "deny", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }
                ],
                binding: { interfaceId: roles.insideInterfaceId, direction: "in" }
            }] },
            { type: ProtocolType.Nat, enabled: true, nat: { ...roles,
                mappings: [{ localAddress: "192.168.1.5", globalAddress: "203.0.113.5" }] } },
            { type: ProtocolType.Pat, enabled: true, pat: { ...roles, aclName: "LAN" } }
        ];
    }
    await store.configureDevice(id, router.id, draft);
    assert.strictEqual(await new ConfigModule(store).generateForTopology(id), 1);
    const file = vscode.Uri.joinPath(await store.getTopologyConfigDirectory(id, "generate"), router.hostname + ".cfg");
    await store.setDeviceConfig(id, router.id, file.fsPath);
    return { id, deviceId: router.id, file };
}

suite("H4.d security integration", function () {
    this.timeout(10000);
    let storage: vscode.Uri;
    let store: TopologyStore;

    setup(() => {
        storage = vscode.Uri.file(path.join(os.tmpdir(), "topocheck-integration-" + randomUUID()));
        store = new TopologyStore(storage);
    });

    teardown(async () => {
        store.dispose();
        await vscode.workspace.fs.delete(storage, { recursive: true, useTrash: false });
    });

    async function roundTrip(secure: boolean) {
        const { id, deviceId, file } = await generate(store, secure);
        store.dispose();
        store = new TopologyStore(storage);
        const saved = (await store.loadTopology(id)).devices.find(device => device.id === deviceId);
        assert.strictEqual(saved?.config?.filePath, file.fsPath);
        const expected = await store.loadNetworkDevice(id, deviceId);
        const text = Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8");
        async function validate(content: string) {
            const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
            const options = { deviceId, deviceType: expected.type };
            const parsed = parseCiscoConfig(document.getText(), options);
            assert.ok(parsed.device);
            const actual = parsed.device;
            return [
                ...validateConfiguration(document, options),
                ...compareRoutingConfiguration(document, expected, actual),
                ...compareBasicConfiguration(document, expected, actual),
                ...compareDhcpConfiguration(document, expected, actual),
                ...compareStaticRouteConfiguration(document, expected, actual),
                ...compareAclConfiguration(document, expected, actual, parsed.aclSources),
                ...compareNatConfiguration(document, expected, actual, parsed.natSource),
                ...comparePatConfiguration(document, expected, actual, parsed.natSource)
            ];
        }
        assert.deepStrictEqual(await validate(text), []);
        return { text, validate };
    }

    test("validates both folders after switching submission modes, including abbreviated interfaces", async () => {
        const { id, deviceId, file } = await generate(store, true);
        const own = vscode.Uri.joinPath(await store.getTopologyConfigDirectory(id, "write"), "R1.cfg");
        const content = [
            "! R1 - eigene Konfiguration", "hostname R1", "ip nat inside source static 192.168.1.5 203.0.113.5", "",
            "int gig0/0", "no shut", "ip nat inside", "exit", "",
            "int gig0/1", "no shut", "ip nat inside", "exit"
        ].join("\n");
        await vscode.workspace.fs.writeFile(own, Buffer.from(content));
        const match = await store.resolveConfigFile(own.fsPath);
        assert.ok(match);
        assert.strictEqual(match.topologyId, id);
        assert.strictEqual(match.deviceId, deviceId);
        assert.strictEqual(match.configDirectory, path.dirname(own.fsPath));
        const expected = await store.loadNetworkDevice(match.topologyId, match.deviceId);
        const document = await vscode.workspace.openTextDocument(own);
        const parsed = parseCiscoConfig(document.getText(), { deviceId, deviceType: expected.type });
        assert.ok(parsed.device);
        const errors = compareNatConfiguration(document, expected, parsed.device, parsed.natSource);
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].range.start.line, 11);
        assert.match(errors[0].message, /GigabitEthernet0\/1.*ip nat outside/);

        await store.setDeviceConfig(id, deviceId, own.fsPath);
        assert.deepStrictEqual(await store.resolveConfigFile(file.fsPath), {
            topologyId: id, deviceId, configDirectory: path.dirname(file.fsPath)
        });
        assert.strictEqual((await store.loadTopology(id)).devices[0].config?.filePath, own.fsPath);
    });

    test("isolates same-named devices and supports unlinked templates and custom paths", async () => {
        const first = await generate(store, true);
        const other = await store.createTopology("Other");
        const router = await store.addDevice(other.id, { type: "router" });
        const folder = await store.getTopologyConfigDirectory(other.id, "write");
        const own = vscode.Uri.joinPath(folder, "R1.cfg");
        assert.strictEqual((await store.resolveConfigFile(own.fsPath))?.deviceId, router.id);
        assert.strictEqual((await store.resolveConfigFile(first.file.fsPath))?.deviceId, first.deviceId);
        const custom = vscode.Uri.joinPath(storage, "R1.cfg");
        assert.strictEqual(await store.resolveConfigFile(custom.fsPath), undefined);
        await store.setDeviceConfig(other.id, router.id, custom.fsPath);
        assert.deepStrictEqual(await store.resolveConfigFile(custom.fsPath), { topologyId: other.id, deviceId: router.id });
    });

    test("accepts a router without ACL, NAT or PAT", async () => {
        const { text } = await roundTrip(false);
        assert.doesNotMatch(text, /ip (access-list|access-group|nat) /);
    });

    test("detects independent ACL, NAT and PAT changes and accepts the restored export", async () => {
        const { text, validate } = await roundTrip(true);
        const changed = text.replace("deny ip any any", "")
            .replace("ip nat inside source static 192.168.1.5 203.0.113.5", "")
            .replace("list LAN interface", "list UNKNOWN interface");
        const errors = await validate(changed);
        assert.deepStrictEqual(errors.map(d => d.source).sort(), ["TopoCheck ACL", "TopoCheck NAT", "TopoCheck PAT"]);
        assert.ok(errors.every(d => d.severity === vscode.DiagnosticSeverity.Error && !d.range.isEmpty));
        assert.deepStrictEqual(await validate(text), []);
    });
});
