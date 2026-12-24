import * as assert from "assert";
import * as vscode from "vscode";
import { AclProtocol, DeviceType, InterfaceType, NetworkDevice, NetworkInterface } from "../../models";
import { parseCiscoConfig } from "../../parser";
import { compareAclConfiguration } from "../../validation/aclConfigComparator";

suite("ACL comparison", () => {
  const options = { deviceId: "r1", deviceType: DeviceType.Router };
  const expected = new NetworkDevice({ id: "r1", hostname: "R1", type: DeviceType.Router });
  expected.addInterface(new NetworkInterface({
    id: "saved-port", name: "GigabitEthernet0/0", type: InterfaceType.GigabitEthernet
  }));
  expected.addProtocol(new AclProtocol("acl", true, [{
    name: "LAN", binding: { interfaceId: "saved-port", direction: "in" },
    rules: [
      { action: "permit", source: "192.0.2.1", sourceWildcard: "", destination: "any", destinationWildcard: "" },
      { action: "deny", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }
    ]
  }]));
  const permit = " permit ip host 192.0.2.1 any";
  const deny = " deny ip any any";
  const config = ["hostname R1", "ip access-list extended LAN", permit, deny,
    " exit", "interface Gi0/0", " ip access-group LAN in"].join("\n");

  async function check(content: string) {
    const document = await vscode.workspace.openTextDocument({ language: "topocheck", content });
    const parsed = parseCiscoConfig(content, options);
    assert.deepStrictEqual(parsed.diagnostics, []);
    assert.ok(parsed.device);
    return compareAclConfiguration(document, expected, parsed.device, parsed.aclSources);
  }

  test("matches equivalent host syntax and interfaces with different IDs", async () => {
    assert.deepStrictEqual(await check(config.replace("host 192.0.2.1", "192.0.2.1 0.0.0.0")), []);
  });

  test("anchors a missing first rule at the header without cascading errors", async () => {
    const errors = await check(config.replace(permit, ""));
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].range.start.line, 1);
    assert.match(errors[0].message, /Regel 1 fehlt.*permit ip host/);
  });

  test("distinguishes edits, duplicates and reordered rules", async () => {
    const changed = await check(config.replace("permit", "deny"));
    assert.strictEqual(changed[0].range.start.line, 2);
    assert.match(changed[0].message, /Erwartet.*permit/);
    const duplicate = await check(config.replace(deny, deny + "\n" + deny));
    assert.match(duplicate[0].message, /Zusätzliche Regel/);
    const swapped = await check(config.replace(permit + "\n" + deny, deny + "\n" + permit));
    assert.match(swapped[0].message, /Reihenfolge/);
  });

  test("reports missing, renamed and undefined lists", async () => {
    assert.match((await check("hostname R1"))[0].message, /LAN.*fehlt/);
    const renamed = await check(config.replaceAll("LAN", "WAN"));
    assert.strictEqual(renamed.length, 2);
    assert.match(renamed[1].message, /WAN.*nicht vorgesehen/);
    const unknown = await check(config.replace("group LAN", "group WAN"));
    assert.match(unknown[1].message, /WAN.*nicht definiert/);
  });

  test("checks direction, port, missing and additional assignments", async () => {
    for (const text of [config.replace("LAN in", "LAN out"), config.replace("Gi0/0", "Gi0/1")]) {
      const errors = await check(text);
      assert.strictEqual(errors[0].range.start.line, 6);
      assert.match(errors[0].message, /GigabitEthernet0\/0 \(in\)/);
    }
    assert.match((await check(config.replace("ip access-group LAN in", "")))[0].message, /fehlt.*access-group/);
    const extra = await check(config + "\ninterface Gi0/1\n ip access-group LAN out");
    assert.match(extra[0].message, /Zusätzliche Zuordnung/);
  });
});
