import * as assert from "assert";
import * as vscode from "vscode";
import { DeviceType, InterfaceType, NatProtocol, NetworkDevice, NetworkInterface, PatProtocol } from "../../models";
import { parseCiscoConfig } from "../../parser";
import { compareNatConfiguration } from "../../validation/natConfigComparator";

suite("Static NAT comparison", () => {
  const first = "ip nat inside source static 192.168.1.5 203.0.113.5";
  const second = "ip nat inside source static 192.168.1.6 203.0.113.6";
  const roles = "interface Gi0/0\n ip nat inside\ninterface Gi0/1\n ip nat outside";
  const config = [first, second, roles].join("\n");

  function router() {
    const device = new NetworkDevice({ id: "r1", type: DeviceType.Router, hostname: "R1" });
    for (const i of [0, 1, 2]) {
      device.addInterface(new NetworkInterface({
        id: "port" + i, name: "GigabitEthernet0/" + i, type: InterfaceType.GigabitEthernet
      }));
    }
    device.addProtocol(new NatProtocol("static", true, {
      insideInterfaceId: "port0", outsideInterfaceId: "port1", mappings: [
        { localAddress: "192.168.1.5", globalAddress: "203.0.113.5" },
        { localAddress: "192.168.1.6", globalAddress: "203.0.113.6" }
      ]
    }));
    return device;
  }

  async function check(text: string, expected = router()) {
    const document = await vscode.workspace.openTextDocument({ language: "topocheck", content: "hostname R1\n" + text });
    const parsed = parseCiscoConfig(document.getText(), { deviceId: expected.id, deviceType: expected.type });
    assert.deepStrictEqual(parsed.diagnostics, []);
    assert.ok(parsed.device);
    return compareNatConfiguration(document, expected, parsed.device, parsed.natSource).map(d => {
      assert.strictEqual(d.source, "TopoCheck NAT");
      assert.strictEqual(d.severity, vscode.DiagnosticSeverity.Error);
      return { message: d.message, marked: document.getText(d.range) };
    });
  }

  test("matches reordered rules and resolves saved interface IDs by name", async () => {
    assert.deepStrictEqual(await check([second, first, roles].join("\n")), []);
  });

  test("reports missing mappings even when only interface roles remain", async () => {
    const one = await check(config.replace(first, ""));
    assert.strictEqual(one.length, 1);
    assert.ok(one[0].message.includes(first));
    const both = await check(roles);
    assert.strictEqual(both.length, 2);
    assert.ok(both.every(d => d.message.includes("NAT-Regel fehlt")));
  });

  test("marks only the changed local or global address", async () => {
    for (const original of ["192.168.1.5", "203.0.113.5"]) {
      const errors = await check(config.replace(original, "192.0.2.9"));
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].marked, "192.0.2.9");
      assert.ok(errors[0].message.includes(original));
    }
  });

  test("identifies swapped, missing and contradictory roles", async () => {
    const swapped = await check([first, second, "interface Gi0/0", " ip nat outside",
      "interface Gi0/1", " ip nat inside"].join("\n"));
    assert.strictEqual(swapped.length, 2);
    assert.ok(swapped.every(d => d.message.includes("Falsche NAT-Rolle")));
    const missing = await check(config.replace("ip nat outside", ""));
    assert.match(missing[0].message, /GigabitEthernet0\/1.*fehlt.*outside/);
    const conflict = await check(config + "\n ip nat inside");
    assert.match(conflict[0].message, /Widersprüchliche NAT-Rollen/);
  });

  test("detects duplicate and conflicting assignments regardless of order", async () => {
    const duplicate = await check(first + "\n" + config);
    assert.strictEqual(duplicate.length, 1);
    assert.match(duplicate[0].message, /Doppelte NAT-Regel/);
    for (const ip of ["192.168.1.5", "203.0.113.5"]) {
      const conflicting = first.replace(ip, "192.0.2.8");
      const errors = await check(conflicting + "\n" + config);
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].marked, conflicting);
      assert.match(errors[0].message, /Widersprüchliche Zuordnung/);
    }
  });

  test("allows a separate outside interface configured for PAT", async () => {
    const expected = router();
    expected.addProtocol(new PatProtocol("pat", true, {
      aclName: "LAN", insideInterfaceId: "port0", outsideInterfaceId: "port2"
    }));
    assert.deepStrictEqual(await check(config + "\ninterface Gi0/2\n ip nat outside", expected), []);
  });
});
