import * as assert from "assert";
import * as vscode from "vscode";
import { DeviceType, NatProtocol } from "../../models";
import { parseCiscoConfig } from "../../parser";
import { compareNatConfiguration } from "../../validation/natConfigComparator";
import { comparePatConfiguration } from "../../validation/patConfigComparator";
import { validateConfiguration } from "../../validation/configValidator";

suite("PAT comparison", () => {
  const options = { deviceId: "r1", deviceType: DeviceType.Router };
  const acl = "ip access-list extended LAN\n permit ip any any\n exit";
  const rule = "ip nat inside source list LAN interface Gi0/1 overload";
  const config = ["hostname R1", acl, rule, "interface Gi0/0", " ip nat inside",
    "interface Gi0/1", " ip nat outside"].join("\n");

  async function check(content: string, shared = false) {
    const expected = parseCiscoConfig(config, { ...options, deviceId: "saved" }).device;
    assert.ok(expected);
    if (shared) {
      expected.addProtocol(new NatProtocol("static", true, {
        insideInterfaceId: "saved:GigabitEthernet0/0", outsideInterfaceId: "saved:GigabitEthernet0/1",
        mappings: [{ localAddress: "10.0.0.1", globalAddress: "203.0.113.1" }]
      }));
      content += "\nip nat inside source static 10.0.0.1 203.0.113.1";
    }
    const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
    const parsed = parseCiscoConfig(content, options);
    assert.ok(parsed.device);
    return [
      ...validateConfiguration(document, options),
      ...compareNatConfiguration(document, expected, parsed.device, parsed.natSource),
      ...comparePatConfiguration(document, expected, parsed.device, parsed.natSource)
    ].map(d => {
      assert.strictEqual(d.severity, vscode.DiagnosticSeverity.Error);
      return { source: d.source, message: d.message, marked: document.getText(d.range).trim() };
    });
  }

  test("accepts a matching PAT command with or without static NAT", async () => {
    assert.deepStrictEqual(await check(config), []);
    assert.deepStrictEqual(await check(config, true), []);
  });

  test("distinguishes a missing rule from missing overload", async () => {
    const missing = await check(config.replace(rule, ""));
    assert.strictEqual(missing.length, 1);
    assert.match(missing[0].message, /PAT-Regel fehlt.*LAN.*GigabitEthernet0\/1 overload/);
    const incomplete = await check(config.replace(" overload", ""));
    assert.strictEqual(incomplete.length, 1);
    assert.strictEqual(incomplete[0].source, "TopoCheck Parser");
    assert.match(incomplete[0].message, /overload/);
  });

  test("checks ACL existence and highlights a wrong but defined name", async () => {
    const missing = await check(config.replace(acl, ""));
    assert.strictEqual(missing.length, 1);
    assert.match(missing[0].message, /LAN.*nicht definiert/);
    const wrong = await check(config.replace(rule, acl.replace("LAN", "WAN") + "\n" + rule.replace("LAN", "WAN")));
    assert.strictEqual(wrong.length, 1);
    assert.strictEqual(wrong[0].marked, "WAN");
    assert.match(wrong[0].message, /Falsche PAT-ACL.*LAN/);
  });

  test("marks the PAT interface even if the configured roles are correct", async () => {
    const errors = await check(config.replace("Gi0/1 overload", "Gi0/0 overload"));
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].source, "TopoCheck PAT");
    assert.strictEqual(errors[0].marked, "Gi0/0");
    assert.match(errors[0].message, /GigabitEthernet0\/1/);
  });

  test("reports each missing or swapped role only once, including shared NAT roles", async () => {
    for (const shared of [false, true]) {
      const missing = await check(config.replace(" ip nat inside\n", "\n"), shared);
      assert.strictEqual(missing.length, 1);
      assert.match(missing[0].message, /fehlt.*inside/);
      const swapped = await check(config.replace(" ip nat inside\n", " ip nat outside\n")
        .replace(/outside$/, "inside"), shared);
      assert.strictEqual(swapped.length, 2);
      assert.ok(swapped.every(error => error.message.includes("Falsche NAT-Rolle")));
    }
  });

  test("marks an extra rule without rejecting the correct one", async () => {
    const extra = rule.replace("LAN", "OTHER");
    const errors = await check(config.replace(rule, extra + "\n" + rule));
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].marked, extra);
  });
});
